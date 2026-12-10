import { Router, type Request } from 'express';
import type Stripe from 'stripe';

import { assertApprovedTerms, parseApprovedTerms } from '../approved-terms.js';

import type { AppConfig } from '../config.js';
import { ApiError, upstreamApiError } from '../errors.js';
import { createJwtService, type Mode } from '../jwt.js';
import {
  authorizeSession,
  type OAuthCredentialsInput,
} from '../session-auth.js';
import {
  isInvalidLinkAccessTokenError,
  stripeClientForMode,
  stripeErrorCode,
  stripeStatusCode,
  type StripeFactory,
} from '../stripe.js';
import {
  parseCryptoCustomerId,
  parseOnrampSessionId,
  parseStrictObject,
} from '../validation.js';
import { retrieveOAuthCredentials } from './link.js';

type ResourceScope = 'customer' | 'session';

function stripeApiError(error: unknown, scope?: ResourceScope): ApiError {
  if (isInvalidLinkAccessTokenError(error)) {
    return new ApiError(
      401,
      'link_reauthorization_required',
      'Link authorization must be renewed.',
    );
  }

  switch (stripeStatusCode(error)) {
    case 400:
      return new ApiError(
        400,
        stripeErrorCode(error) ?? 'invalid_request',
        'The request parameters were rejected.',
      );
    case 402:
      if (stripeErrorCode(error) === 'authentication_required') {
        return new ApiError(402, 'authentication_required', 'This payment requires authentication.');
      }
      break;
    case 403:
    case 404:
      if (scope === 'customer') {
        return new ApiError(
          403,
          'customer_not_authorized',
          'The CryptoCustomer is not authorized for this session.',
        );
      }
      if (scope === 'session') {
        return new ApiError(
          403,
          'session_not_authorized',
          'The onramp session is not authorized for this customer.',
        );
      }
  }
  // Stripe errors can include submitted payment credentials.
  return upstreamApiError();
}

async function stripeRequest<T>(
  request: () => Promise<T>,
  scope?: ResourceScope,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    throw stripeApiError(error, scope);
  }
}

function requestOptions(accessToken: string): Stripe.RequestOptions {
  return { headers: { 'Stripe-OAuth-Token': accessToken } };
}

function transactionLimitFilters(query: Request['query']) {
  return {
    ...(typeof query.destination_network === 'string'
      ? { destination_network: query.destination_network }
      : {}),
    ...(typeof query.wallet_address === 'string'
      ? { wallet_address: query.wallet_address }
      : {}),
  };
}

function requiredString(
  body: Readonly<Record<string, unknown>>,
  name: string,
): string {
  const value = body[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError(400, 'invalid_request', `${name} is required.`);
  }
  return value;
}

function sourceAmount(body: Readonly<Record<string, unknown>>): string {
  const value = body.source_amount;
  if (
    (typeof value !== 'string' || value.length === 0) &&
    (typeof value !== 'number' || !Number.isFinite(value))
  ) {
    throw new ApiError(400, 'invalid_request', 'source_amount is required.');
  }
  return String(value);
}

function optionalString(
  body: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = body[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError(400, 'invalid_request', `${name} must be a string.`);
  }
  return value;
}

type HeadlessOnrampSessionParams = Stripe.Crypto.OnrampSessionCreateParams & {
  crypto_customer_id: string;
  fee_responsibility?: string;
  payment_method?: string;
  payment_token?: string;
  ui_mode: 'headless';
  wallet_address: string;
};

type CustomerOnrampSession = Stripe.Crypto.OnrampSession & {
  crypto_customer_id?: string;
};

function assertOwnedOnrampSession(
  onrampSession: CustomerOnrampSession,
  cryptoCustomerId: string,
  mode: Mode,
): void {
  if (
    onrampSession.crypto_customer_id !== cryptoCustomerId ||
    onrampSession.livemode !== (mode === 'live')
  ) {
    throw new ApiError(
      403,
      'session_not_authorized',
      'The onramp session is not authorized for this customer.',
    );
  }
}

async function retrieveOwnedOnrampSession(
  stripe: Stripe,
  sessionId: string,
  cryptoCustomerId: string,
  mode: Mode,
  accessToken: string,
): Promise<CustomerOnrampSession> {
  const onrampSession = await stripeRequest(
    () =>
      stripe.crypto.onrampSessions.retrieve(
        sessionId,
        {},
        requestOptions(accessToken),
      ),
    'session',
  );
  assertOwnedOnrampSession(onrampSession, cryptoCustomerId, mode);
  return onrampSession;
}

export function createOnrampRouter(
  config: AppConfig,
  fetchImplementation: typeof globalThis.fetch,
  stripeFactory: StripeFactory,
): Router {
  const router = Router();
  const jwt = createJwtService(config.jwtSigningSecret);
  const getOAuthCredentials = (input: OAuthCredentialsInput) =>
    retrieveOAuthCredentials(config, input, fetchImplementation);
  const authorize = (
    request: Request,
    expectedCryptoCustomerId?: string,
  ) =>
    authorizeSession(
      config,
      jwt,
      getOAuthCredentials,
      request,
      expectedCryptoCustomerId,
    );

  router.get('/limits', async (request, response) => {
    const filters = transactionLimitFilters(request.query);
    const session = await authorize(request);
    const stripe = stripeClientForMode(config, session.mode, stripeFactory);
    const limits = await stripeRequest(() =>
      stripe.crypto.onrampTransactionLimits.retrieve(
        {
          ...(request.ip === undefined
            ? {}
            : { customer_ip_address: request.ip }),
          ...filters,
        },
        requestOptions(session.accessToken),
      ),
    );
    if (
      limits.crypto_customer_id !== session.cryptoCustomerId ||
      limits.livemode !== (session.mode === 'live')
    ) {
      throw upstreamApiError(
        new Error('Stripe returned transaction limits for an unexpected session.'),
      );
    }
    response.status(200).json(limits);
  });

  router.post('/network-token-payment-methods', async (request, response) => {
    const session = await authorize(request);
    // The tokenized card demo is sandbox only. We're working with the Cards Vault team to
    // provision live network tokens and obtain a fresh cryptogram for each authorization attempt.
    if (session.mode !== 'test' || !/^(sk|rk)_test_/.test(config.testMode.secretKey)) {
      throw new ApiError(400, 'invalid_request', 'Network Token is available in test mode only.');
    }
    const body = parseStrictObject(request.body, [
      'number', 'token_expiry', 'last4', 'card_expiry', 'name',
      'line1', 'city', 'state', 'postal_code', 'country',
    ]);
    const expiry = (field: string) => {
      const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(requiredString(body, field));
      if (!match) throw new ApiError(400, 'invalid_request', `${field} must be YYYY-MM.`);
      return { exp_year: Number(match[1]), exp_month: Number(match[2]) };
    };
    const number = requiredString(body, 'number');
    const last4 = requiredString(body, 'last4');
    if (!/^\d{12,19}$/.test(number) || !/^\d{4}$/.test(last4)) {
      throw new ApiError(400, 'invalid_request', 'Check the network token number and card last four.');
    }
    const card = {
      last4,
      ...expiry('card_expiry'),
      network_token: { number, ...expiry('token_expiry') },
    };
    const billing_details = {
      name: requiredString(body, 'name'),
      address: {
        line1: requiredString(body, 'line1'),
        city: requiredString(body, 'city'),
        state: requiredString(body, 'state'),
        postal_code: requiredString(body, 'postal_code'),
        country: requiredString(body, 'country'),
      },
    };
    const stripe = stripeClientForMode(config, session.mode, stripeFactory);
    try {
      const pm = await stripe.paymentMethods.create({
        type: 'card', card, billing_details,
        metadata: { demo_crypto_customer: session.cryptoCustomerId },
      });
      response.status(200).json({ id: pm.id });
    } catch (error) {
      // Card validation errors can contain submitted fields; don't log the upstream error.
      if (stripeStatusCode(error) === 400 || stripeStatusCode(error) === 402) {
        throw new ApiError(400, 'invalid_request', 'Stripe rejected the test network token details.');
      }
      throw upstreamApiError();
    }
  });

  router.post('/sessions', async (request, response) => {
    const body = parseStrictObject(request.body, [
      'crypto_customer_id',
      'destination_currency',
      'destination_network',
      'fee_responsibility',
      'payment_token',
      'payment_method',
      'settlement_speed',
      'source_amount',
      'source_currency',
      'wallet_address',
    ]);
    const cryptoCustomerId = parseCryptoCustomerId(body.crypto_customer_id);
    const session = await authorize(
      request,
      cryptoCustomerId,
    );
    const destinationCurrency = requiredString(body, 'destination_currency');
    const destinationNetwork = requiredString(body, 'destination_network');
    const settlementSpeed = optionalString(body, 'settlement_speed');
    const feeResponsibility = optionalString(body, 'fee_responsibility');
    const params: HeadlessOnrampSessionParams = {
      crypto_customer_id: cryptoCustomerId,
      ...(request.ip === undefined
        ? {}
        : { customer_ip_address: request.ip }),
      destination_currencies: [destinationCurrency],
      destination_currency: destinationCurrency,
      destination_network: destinationNetwork,
      destination_networks: [destinationNetwork],
      source_amount: sourceAmount(body),
      source_currency: requiredString(body, 'source_currency'),
      ui_mode: 'headless',
      wallet_address: requiredString(body, 'wallet_address'),
      ...(settlementSpeed === undefined
        ? {}
        : { settlement_speed: settlementSpeed }),
      ...(feeResponsibility === undefined
        ? {}
        : { fee_responsibility: feeResponsibility }),
    };
    const stripe = stripeClientForMode(config, session.mode, stripeFactory);
    if (body.payment_method === undefined) {
      params.payment_token = requiredString(body, 'payment_token');
    } else {
      const id = requiredString(body, 'payment_method');
      if (session.mode !== 'test' || body.payment_token !== undefined || !/^pm_[A-Za-z0-9]+$/.test(id)) {
        throw new ApiError(400, 'invalid_request', 'Provide one test network token PaymentMethod.');
      }
      const pm = await stripeRequest(() => stripe.paymentMethods.retrieve(id), 'customer');
      const card = pm.card;
      if (pm.livemode || pm.metadata?.demo_crypto_customer !== cryptoCustomerId ||
          pm.type !== 'card' || !card || !('network_token' in card) || !card.network_token ||
          (card.brand !== 'visa' && card.brand !== 'mastercard')) {
        throw new ApiError(400, 'invalid_request', 'A Visa or Mastercard network token for this customer is required.');
      }
      params.payment_method = pm.id;
      // Keep the verified brand on the session so checkout can resume after the single-use PM is consumed.
      params.metadata = { demo_network_token_brand: card.brand };
    }
    const onrampSession = await stripeRequest(
      () =>
        stripe.crypto.onrampSessions.create(
          params,
          requestOptions(session.accessToken),
        ),
      'customer',
    );
    assertOwnedOnrampSession(
      onrampSession,
      session.cryptoCustomerId,
      session.mode,
    );
    response.status(200).json(onrampSession);
  });

  router.get('/sessions/:session_id', async (request, response) => {
    const sessionId = parseOnrampSessionId(request.params.session_id);
    const session = await authorize(request);
    const stripe = stripeClientForMode(config, session.mode, stripeFactory);
    const onrampSession = await retrieveOwnedOnrampSession(
      stripe,
      sessionId,
      session.cryptoCustomerId,
      session.mode,
      session.accessToken,
    );
    response.status(200).json(onrampSession);
  });

  router.post(
    '/sessions/:session_id/quote',
    async (request, response) => {
      parseStrictObject(request.body ?? {}, []);
      const sessionId = parseOnrampSessionId(request.params.session_id);
      const session = await authorize(request);
      const stripe = stripeClientForMode(config, session.mode, stripeFactory);
      await retrieveOwnedOnrampSession(
        stripe,
        sessionId,
        session.cryptoCustomerId,
        session.mode,
        session.accessToken,
      );
      const onrampSession = await stripeRequest(
        () =>
          stripe.crypto.onrampSessions.quote(
            sessionId,
            {},
            requestOptions(session.accessToken),
          ),
        'session',
      );
      assertOwnedOnrampSession(
        onrampSession,
        session.cryptoCustomerId,
        session.mode,
      );
      response.status(200).json(onrampSession);
    },
  );

  router.post(
    '/sessions/:session_id/checkout',
    async (request, response) => {
      const body = parseStrictObject(request.body ?? {}, ['approved_terms']);
      const approved = body.approved_terms === undefined ? undefined : parseApprovedTerms(body.approved_terms);
      const sessionId = parseOnrampSessionId(request.params.session_id);
      const session = await authorize(request);
      const stripe = stripeClientForMode(config, session.mode, stripeFactory);
      const ownedSession = await retrieveOwnedOnrampSession(
        stripe,
        sessionId,
        session.cryptoCustomerId,
        session.mode,
        session.accessToken,
      );
      if (approved !== undefined) assertApprovedTerms(approved, ownedSession);
      const checkout = (currentSession: CustomerOnrampSession) => {
        const brand = currentSession.metadata?.demo_network_token_brand;
        const useNetworkToken = session.mode === 'test' && (brand === 'visa' || brand === 'mastercard');
        return stripe.crypto.onrampSessions.checkout(
          sessionId,
          {
            ...(useNetworkToken && {
              payment_method_options: {
                card: {
                  network_token: {
                    cryptogram: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=',
                    ...(brand === 'visa' && { electronic_commerce_indicator: '05' }),
                  },
                },
              },
            }),
            mandate_data: {
              customer_acceptance: {
                accepted_at: Math.trunc(Date.now() / 1000),
                online: {
                  ip_address:
                    request.ip ?? request.socket.remoteAddress ?? '',
                  user_agent: request.get('user-agent') ?? '',
                },
                type: 'online',
              },
            },
          },
          requestOptions(session.accessToken),
        );
      };
      let onrampSession: CustomerOnrampSession;
      try {
        onrampSession = await checkout(ownedSession);
      } catch (error) {
        if (approved === undefined || stripeStatusCode(error) !== 400 ||
            stripeErrorCode(error) !== 'crypto_onramp_quote_expired') {
          throw stripeApiError(error, 'session');
        }
        // Check payment state before mutating a quote. Never recover an uncertain payment.
        const current = await retrieveOwnedOnrampSession(
          stripe, sessionId, session.cryptoCustomerId, session.mode, session.accessToken,
        );
        if (current.status !== 'requires_payment') throw stripeApiError(error, 'session');
        const refreshed = await stripeRequest(() => stripe.crypto.onrampSessions.quote(
          sessionId, {}, requestOptions(session.accessToken),
        ), 'session');
        assertOwnedOnrampSession(refreshed, session.cryptoCustomerId, session.mode);
        if (refreshed.status !== 'requires_payment') throw stripeApiError(error, 'session');
        assertApprovedTerms(approved, refreshed);
        // A second expiry (or any other failure) exits through normal error handling.
        onrampSession = await stripeRequest(() => checkout(refreshed), 'session');
      }
      assertOwnedOnrampSession(
        onrampSession,
        session.cryptoCustomerId,
        session.mode,
      );
      response.status(200).json(onrampSession);
    },
  );

  return router;
}
