import { ApiError } from './errors.js';
import { parseStrictObject } from './validation.js';

// Normalize decimal strings without converting them to floating point numbers.
function decimal(value: unknown): string {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value) || value.length > 256) {
    throw new ApiError(400, 'invalid_request', 'Amounts must be nonnegative decimal strings.');
  }
  const [integer, fraction = ''] = value.split('.');
  return `${integer!.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`;
}

export function parseApprovedTerms(value: unknown): string {
  const fields = ['source_total_amount', 'source_currency', 'destination_amount',
    'destination_currency', 'destination_network', 'wallet_address', 'fees'];
  const terms = parseStrictObject(value, fields);
  const text = (key: string) => {
    const value = terms[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
      throw new ApiError(400, 'invalid_request', `${key} must be a nonempty string.`);
    }
    return value;
  };
  const fees = parseStrictObject(terms.fees, ['network_fee_amount', 'transaction_fee_amount', 'subsidy']);
  const subsidy = fees.subsidy === undefined ? undefined
    : parseStrictObject(fees.subsidy, ['original_fee', 'total_fee_after_subsidization']);
  return JSON.stringify([
    decimal(terms.source_total_amount), text('source_currency'),
    decimal(terms.destination_amount), text('destination_currency'),
    text('destination_network'), text('wallet_address'),
    decimal(fees.network_fee_amount), decimal(fees.transaction_fee_amount),
    subsidy && [decimal(subsidy.original_fee), decimal(subsidy.total_fee_after_subsidization)],
  ]);
}

export function assertApprovedTerms(approved: string, session: unknown): void {
  let current: string | undefined;
  try {
    const s = session as { source_total_amount: unknown; transaction_details: Record<string, unknown> };
    const td = s.transaction_details;
    current = parseApprovedTerms({
      source_total_amount: s.source_total_amount,
      source_currency: td.source_currency,
      destination_amount: td.destination_amount,
      destination_currency: td.destination_currency,
      destination_network: td.destination_network,
      wallet_address: td.wallet_address,
      fees: td.fees,
    });
  } catch {
    // Missing or unsupported Stripe terms cannot establish customer approval.
  }
  if (current !== approved) {
    throw new ApiError(409, 'quote_changed', 'Your quote changed. Review the new amounts before checking out.');
  }
}
