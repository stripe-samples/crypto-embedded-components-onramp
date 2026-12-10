import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { approvedTerms, performSessionCheckout } from "./checkout";
import type { OnrampSession } from "./types";

const session: OnrampSession = {
  id: "cos_example", livemode: false, status: "requires_payment", transaction_id: null,
  source_total_amount: "103", client_secret: "cos_secret",
  transaction_details: {
    source_currency: "usd", destination_amount: "1", destination_currency: "eth",
    destination_network: "ethereum", wallet_address: "0x1234",
    quote_expiration: "2030-01-01T00:00:00Z",
    fees: { network_fee_amount: "1", transaction_fee_amount: "2" },
  },
};

describe("merchant checkout callback", () => {
  it("freezes the displayed terms without the expiration and returns the recovered client secret to the SDK", async () => {
    const terms = approvedTerms(session);
    const checkoutSession = vi.fn().mockResolvedValue(session);
    const retrieveSession = vi.fn();
    const performCheckout = vi.fn(async (id, callback) => {
      expect(await callback(id)).toBe("cos_secret");
      return { successful: true };
    });
    await expect(performSessionCheckout({ performCheckout }, { checkoutSession, retrieveSession }, session.id, terms)).resolves.toBeUndefined();
    expect(checkoutSession).toHaveBeenCalledExactlyOnceWith(session.id, terms);
    expect(terms).not.toHaveProperty("quote_expiration");
    expect(terms.fees).not.toBe(session.transaction_details.fees);
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it.each(["wrapped error", "unsuccessful result"])("retrieves changed terms only after the SDK exits with %s", async (outcome) => {
    const updated = { ...session, transaction_details: { ...session.transaction_details, destination_amount: "0.9" } };
    const checkoutSession = vi.fn().mockRejectedValue(new ApiError(409, "quote_changed", "changed"));
    let sdkExited = false;
    const retrieveSession = vi.fn(async (id) => {
      expect(sdkExited).toBe(true);
      expect(id).toBe(session.id);
      return updated;
    });
    const performCheckout = vi.fn(async (id, callback) => {
      try { await callback(id); } catch { /* SDK may wrap the merchant error. */ }
      sdkExited = true;
      if (outcome === "wrapped error") throw new Error("SDK wrapper");
      return { successful: false };
    });
    await expect(performSessionCheckout({ performCheckout }, { checkoutSession, retrieveSession }, session.id, approvedTerms(session))).resolves.toEqual(updated);
    expect(checkoutSession).toHaveBeenCalledOnce();
    expect(performCheckout).toHaveBeenCalledOnce();
    expect(retrieveSession).toHaveBeenCalledOnce();
  });

  it("does not treat other errors as changed quotes", async () => {
    const checkoutSession = vi.fn().mockRejectedValue(new ApiError(400, "crypto_onramp_quote_expired", "expired"));
    const retrieveSession = vi.fn();
    const performCheckout = vi.fn(async (id, callback) => { await callback(id); return { successful: true }; });
    await expect(performSessionCheckout({ performCheckout }, { checkoutSession, retrieveSession }, session.id)).rejects.toMatchObject({ code: "crypto_onramp_quote_expired" });
    expect(retrieveSession).not.toHaveBeenCalled();
  });
});
