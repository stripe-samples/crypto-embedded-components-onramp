import { expect, test, type Page } from "@playwright/test";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const sessions = "/demo-api/onramp/sessions";
const session = {
  id: "cos_example", source_total_amount: "1.00",
  transaction_details: {
    destination_currency: "usdc", destination_network: "solana", destination_amount: "1",
    wallet_address: "test-wallet", fees: { network_fee_amount: "0", transaction_fee_amount: "0" },
  },
};

test.beforeEach(async ({ page }) => {
  // Stub the SDK boundary; the demo still makes its normal checkout callback and HTTP requests.
  await page.addInitScript(() => {
    Object.assign(window, {
      loadCryptoOnrampAndInitialize: async () => ({
        authenticate: async (_id: string, done: (r: object) => Promise<void>) =>
          done({ result: "success", crypto_customer_id: "crc_example" }),
        collectPaymentMethod: async (
          options: { payment_method_types: string[] },
          done: (r: { cryptoPaymentToken: string }) => void,
        ) => {
          const method = options.payment_method_types[0];
          const collect = () => done({ cryptoPaymentToken: "cpt_" + method });
          const el = document.createElement("button");
          el.textContent = "Collect " + method;
          el.onclick = collect;
          if (method === "card") window.addEventListener("late-card-result", collect, { once: true });
          return el;
        },
        performCheckout: async (id: string, checkout: (id: string) => Promise<string>) => {
          await checkout(id);
          return { successful: true };
        },
      }),
    });
  });
  const claims = {
    token_type: "session", auth_intent_id: "test_intent", crypto_customer_id: "crc_example",
    mode: "test", exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const fixtures: Record<string, unknown> = {
    "/config": { publishable_key: "pk_test_demo" },
    "/link/auth_intent": { auth_intent_id: claims.auth_intent_id, flow_token: "fixture" },
    "/link/auth_intent/complete": {
      session_token: "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture",
    },
    "/customers/crc_example": { kyc_region: "us", kyc_tiers: [{ tier: "l2", verification_status: "verified" }] },
    "/customers/crc_example/wallets": { data: [{ id: "wallet", network: "solana", wallet_address: "test-wallet" }] },
    "/onramp/limits": { limits: {} },
    "/onramp/sessions": session,
  };
  await page.route("**/demo-api/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/demo-api".length);
    if (!(path in fixtures)) throw new Error("Unexpected demo API call: " + path);
    return route.fulfill({ json: fixtures[path] });
  });
  await page.goto("/");
  await page.getByRole("textbox", { name: "Email address" }).fill("buyer@example.invalid");
  await button(page, "Login").click();
  await expect(page.getByText("Verify Your Identity", { exact: true })).toBeVisible();
  await button(page, "Next").click();
  await page.getByText("test-wallet", { exact: true }).click();
  await button(page, "Next").click();
  await button(page, "Card").click();
  await button(page, "Collect card").click();
});

async function review(page: Page) {
  await button(page, "Next").click();
  await button(page, "Review").click();
  await expect(button(page, "Checkout")).toBeVisible();
}

test("a 402 stops checkout without polling and lets the buyer select another method", async ({ page }) => {
  let polls = 0;
  await page.route(sessions + "/cos_example/checkout", route => route.fulfill({
    status: 402, json: { error: { code: "authentication_required", message: "This payment requires authentication." } },
  }));
  await page.route(sessions + "/cos_example", route => {
    polls++;
    return route.fulfill({ json: { status: "fulfillment_error" } });
  });
  await review(page);
  await button(page, "Checkout").click();
  await expect(page.getByRole("alert")).toContainText("This payment requires authentication.");
  await expect(button(page, "Checkout")).toBeVisible();
  await page.getByText("Payment", { exact: true }).click();
  await button(page, "Bank").click();
  await expect(button(page, "Collect us_bank_account")).toBeVisible();
  expect(polls).toBe(0);
});

test("switching Card → Network Token → Bank cannot reuse the old card", async ({ page }) => {
  await review(page);
  await page.getByText("Payment", { exact: true }).click();
  await button(page, "Settings").click();
  await page.getByRole("switch", { name: "Pay with Network Token" }).check();
  await button(page, "Network Token").click();
  await button(page, "Bank").click();
  await expect(button(page, "Next")).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("late-card-result")));
  await expect(button(page, "Next")).toBeDisabled();
  await button(page, "Collect us_bank_account").click();
  const created = page.waitForRequest(r => new URL(r.url()).pathname === sessions && r.method() === "POST");
  await review(page);
  expect((await created).postDataJSON().payment_token).toBe("cpt_us_bank_account");
});

test("a submitted checkout keeps the wizard on its purchase until polling finishes", async ({ page }) => {
  await page.route(sessions + "/cos_example/checkout", route => route.fulfill({ json: { client_secret: "fixture" } }));
  let polls = 0;
  let finish!: () => void;
  const terminal = new Promise<void>(resolve => { finish = resolve; });
  await page.route(sessions + "/cos_example", async route => {
    if (++polls === 1) return route.fulfill({ json: { status: "fulfillment_processing" } });
    await terminal;
    await route.fulfill({ json: { status: "fulfillment_complete", transaction_id: "tx_fixture" } });
  });
  await review(page);
  await button(page, "Checkout").click();
  await expect.poll(() => polls).toBe(1);
  await page.getByText("Payment", { exact: true }).click();
  try {
    await expect.poll(() => polls).toBe(2);
    await expect(page.getByText("Processing...", { exact: true })).toBeVisible();
    await expect(button(page, "Bank")).toBeHidden();
  } finally {
    finish();
  }
  await expect(page.getByText("Transaction Complete", { exact: true })).toBeVisible();
  await page.getByText("Payment", { exact: true }).click();
  await expect(button(page, "Bank")).toBeVisible();
});
