import type { OnrampCoordinator } from "@stripe/crypto";
import { ApiError, type OnrampApi } from "./api";
import type { ApprovedTerms, OnrampSession } from "./types";

export function approvedTerms(session: OnrampSession): ApprovedTerms {
  const td = session.transaction_details;
  return {
    source_total_amount: session.source_total_amount,
    source_currency: td.source_currency!,
    destination_amount: td.destination_amount,
    destination_currency: td.destination_currency,
    destination_network: td.destination_network,
    wallet_address: td.wallet_address,
    fees: structuredClone(td.fees),
  };
}

// Catch the merchant error inside the callback, before the SDK can wrap it.
export async function performSessionCheckout(
  onramp: Pick<OnrampCoordinator, "performCheckout">,
  api: Pick<OnrampApi, "checkoutSession" | "retrieveSession">,
  sessionId: string,
  terms?: ApprovedTerms,
): Promise<OnrampSession | undefined> {
  let quoteChanged = false;
  try {
    const result = await onramp.performCheckout(sessionId, async (id: string) => {
      let data: OnrampSession;
      try {
        data = await api.checkoutSession(id, terms);
      } catch (error) {
        quoteChanged = error instanceof ApiError && error.status === 409 && error.code === "quote_changed";
        throw error;
      }
      if (data.transaction_details?.last_error === "wallet_ownership_verification_required") {
        throw new Error("wallet_ownership_verification_required");
      }
      return data.client_secret as string;
    });
    if (!quoteChanged && !result.successful) throw new Error("Checkout did not complete.");
  } catch (error) {
    if (!quoteChanged) throw error;
  }
  // Wait until performCheckout exits; retrieve the same quote without refreshing it.
  if (quoteChanged) return api.retrieveSession(sessionId);
}
