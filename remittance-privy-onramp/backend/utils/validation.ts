const MAX_ID_LENGTH = 255;
const CRYPTO_CUSTOMER_ID = /^crc_[A-Za-z0-9]+$/;
const REMITTANCE_ID = /^remit_[A-Za-z0-9]+$/;

function isIdentifier(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && pattern.test(value);
}

export function isCryptoCustomerId(value: unknown): value is string {
  return isIdentifier(value, CRYPTO_CUSTOMER_ID);
}

export function isRemittanceId(value: unknown): value is string {
  return isIdentifier(value, REMITTANCE_ID);
}
