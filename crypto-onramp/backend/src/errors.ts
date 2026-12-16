import type { ErrorRequestHandler } from 'express';
import Stripe from 'stripe';

interface StripeDiagnostics {
  request_id?: string;
  type?: string;
  code?: string;
  status_code?: number;
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    stripe?: StripeDiagnostics;
  };
}

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ApiError';
  }
}

export function upstreamApiError(cause: unknown): ApiError {
  return new ApiError(
    502,
    'upstream_error',
    'The upstream service could not complete the request.',
    { cause },
  );
}

function bodyParserApiError(error: unknown): ApiError | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('type' in error) ||
    typeof error.type !== 'string' ||
    !('status' in error) ||
    typeof error.status !== 'number' ||
    error.status < 400 ||
    error.status >= 500
  ) {
    return undefined;
  }

  if (error.status === 400 && error instanceof SyntaxError) {
    return new ApiError(400, 'invalid_request', 'The JSON request body is invalid.');
  }
  return new ApiError(
    error.status,
    'invalid_request',
    'The request body could not be processed.',
  );
}

function stripeDiagnostics(
  error: Stripe.errors.StripeError,
): StripeDiagnostics | undefined {
  const diagnostics: StripeDiagnostics = {
    ...(typeof error.requestId === 'string'
      ? { request_id: error.requestId }
      : {}),
    ...(typeof error.type === 'string' ? { type: error.type } : {}),
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.statusCode === 'number'
      ? { status_code: error.statusCode }
      : {}),
  };
  return Object.keys(diagnostics).length > 0 ? diagnostics : undefined;
}

function stripeLog(error: Stripe.errors.StripeError): string {
  return JSON.stringify({
    ...(typeof error.requestId === 'string'
      ? { request_id: error.requestId }
      : {}),
    ...(typeof error.type === 'string' ? { type: error.type } : {}),
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.statusCode === 'number'
      ? { status_code: error.statusCode }
      : {}),
    ...(typeof error.message === 'string' ? { message: error.message } : {}),
    ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
  });
}

export const errorHandler: ErrorRequestHandler = (
  error,
  _request,
  response,
  _next,
) => {
  const apiError =
    error instanceof ApiError
      ? error
      : (bodyParserApiError(error) ??
        new ApiError(500, 'internal_error', 'The request could not be completed.'));
  const cause = apiError.cause ?? error;
  const stripeError =
    cause instanceof Stripe.errors.StripeError ? cause : undefined;

  if (apiError.statusCode >= 500) {
    console.error(
      'Request failed',
      stripeError === undefined ? cause : stripeLog(stripeError),
    );
  }

  const stripe =
    stripeError === undefined ? undefined : stripeDiagnostics(stripeError);
  const envelope: ErrorEnvelope = {
    error: {
      code: apiError.code,
      message: apiError.message,
      ...(stripe === undefined ? {} : { stripe }),
    },
  };

  response.status(apiError.statusCode).json(envelope);
};
