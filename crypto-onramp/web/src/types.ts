export type AccountStatus = "idle" | "exists" | "not_found";

export type KycLevel = "REQUIRES_KYC" | "L0" | "L1" | "L2" | "REJECTED" | "PENDING";

export type KycRegion = "us" | "eu" | null;

export type KycTier = {
  tier: string;
  verification_status: string;
  verification_errors?: string[];
};

export type Verification = {
  name: string;
  status: "verified" | "pending" | "not_started" | "rejected";
};

export type CustomerKycData = {
  kyc_level: KycLevel;
  kyc_region: KycRegion;
  kyc_tiers: KycTier[];
  verifications: Verification[];
  provided_fields: string[];
};

export type Wallet = {
  id: string;
  network: string;
  wallet_address: string;
};

export type FeeResponsibility = "consumer" | "merchant";

export type OnrampSession = {
  id: string;
  livemode: boolean;
  client_secret?: string;
  status: string;
  transaction_id: string | null;
  source_total_amount: string;
  // Echoed from session creation — who bears the transaction fees.
  fee_responsibility?: FeeResponsibility;
  transaction_details: {
    destination_amount: string;
    destination_currency: string;
    destination_network: string;
    wallet_address: string;
    quote_expiration?: string;
    last_error?: string;
    source_currency?: string;
    fees: {
      network_fee_amount: string;
      transaction_fee_amount: string;
      // Present only when fee_responsibility != "consumer".
      subsidy?: {
        original_fee: string;
        total_fee_after_subsidization: string;
      };
    };
  };
};

export type ApprovedTerms = Pick<OnrampSession, "source_total_amount"> &
  Pick<OnrampSession["transaction_details"], "destination_amount" | "destination_currency" |
    "destination_network" | "wallet_address" | "fees"> & { source_currency: string };

export type CheckoutErrorCode = 'wallet_ownership_required';

export type CheckoutError = {
  code: CheckoutErrorCode;
} | { code: 'quote_changed'; session: OnrampSession };

export type MissingIdentifier = {
  type: string;
  regulation: string;
};

export type IdentifierAlternative = {
  original_missing_identifiers: string[];
  alternative_missing_identifiers: string[];
};

export type MissingIdentifiersResult = {
  carf_tin_required: boolean;
  identifiers: MissingIdentifier[];
  alternatives: IdentifierAlternative[];
};

export type UpdateKycInfoResult = {
  completed: boolean;
  carf_tin_required: boolean;
  identifiers: MissingIdentifier[];
  alternatives: IdentifierAlternative[];
  invalid_identifiers: string[];
};
