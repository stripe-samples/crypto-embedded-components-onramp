# Crypto Onramp Backend

This stateless, Link-only backend is shared by the Expo and web Crypto Onramp examples.

## Setup

From the repository root:

```sh
cd crypto-onramp/backend
cp .env.example .env
npm ci
npm run dev
```

The backend listens on `http://localhost:3001` by default. `GET /health` returns a synthetic readiness response and does not call Stripe or Link.

Available commands:

```sh
npm run dev
npm run build
npm run typecheck
npm test
npm start
```

## Deployment

For Vercel, create a project rooted at `crypto-onramp/backend` and configure the variables from `.env.example`. Vercel automatically detects the `src/server.ts` Express entrypoint.

Vercel deployments automatically trust one proxy hop so transaction-limit requests send Stripe the client IP rather than the proxy IP. Other environments trust no forwarded client IP headers by default; set `TRUSTED_PROXY_HOPS` to the exact trusted hop count when deploying behind another hosting provider.

## Authentication model

The backend issues two signed credentials with separate purposes:

- A 15-minute flow token will bind a backend-created Link auth intent to its completion request.
- A 24-hour session token will authorize returning-user and protected API requests after Link consent and customer ownership have been verified.

The session lifetime is intentionally bounded to one day. It preserves useful returning-user SSO while limiting exposure for a stateless credential that cannot be centrally invalidated. Native clients that persist the session token should use platform-protected storage and remove it on logout or “not me”; every protected request still re-checks current Link authority. OAuth access and refresh tokens remain backend-only and request-local.

When OAuth access has expired, the backend makes one best-effort refresh attempt. It does not retry or coordinate refreshes across instances, so clients must recover from `link_reauthorization_required` by starting a new Link authorization flow.

The public API contract uses these routes:

```text
GET  /config
POST /link/auth_intent
POST /link/auth_intent/complete
POST /link/auth_token
GET  /customers/:customer_id
GET  /customers/:customer_id/wallets
GET  /customers/:customer_id/payment_tokens
GET  /onramp/limits
POST /onramp/sessions
GET  /onramp/sessions/:session_id
POST /onramp/sessions/:session_id/quote
POST /onramp/sessions/:session_id/checkout
```

No real credentials, network calls, or transactions are used by the automated tests.

## Link authorization

Create a backend-bound Link authorization flow with an email lookup and an optional boolean `livemode` value:

```http
POST /link/auth_intent
Content-Type: application/json

{"email":"person@example.com","livemode":false}
```

The response contains `auth_intent_id` and `flow_token`. Pass the raw `auth_intent_id` to the Stripe SDK. After the SDK returns a CryptoCustomer ID, complete the flow with the signed credential:

```http
POST /link/auth_intent/complete
Authorization: Bearer <flow_token>
Content-Type: application/json

{"crypto_customer_id":"crc_example"}
```

The backend retrieves current Link OAuth credentials, verifies CryptoCustomer ownership, and returns only `session_token`. OAuth credentials never enter client responses or backend JWTs. Errors use this envelope:

```json
{"error":{"code":"invalid_flow_token","message":"The flow token is invalid or expired."}}
```

For explicit returning-user SSO, exchange the session credential for the short-lived SDK token:

```http
POST /link/auth_token
Authorization: Bearer <session_token>
Content-Type: application/json

{}
```

The response contains only `link_auth_token_client_secret` and Stripe's `expires_in` value. Pass the client secret to the SDK token-authentication API, not its Link authorization API.

Stripe enables seamless sign-in only for approved integrations. Add `auth.persist_login:read` to `OAUTH_SCOPES` only after Stripe enables it for your account. `/config` reports `link_sso_enabled`; clients should hide explicit SSO actions when it is false. `/link/auth_token` returns `link_sso_unavailable` when the scope is absent or Stripe refuses token creation, and clients should use the regular Link authorization flow.

## Protected customer data

Pass the session token as a bearer credential when reading customer resources:

```http
GET /customers/crc_example
Authorization: Bearer <session_token>
```

The signed customer must match the URL. The response preserves Stripe's authoritative `kyc_region`, `kyc_tiers`, per-tier verification errors, `provided_fields`, and `verifications`. Wallet and payment-token lists support `limit` and `starting_after` pagination:

```http
GET /customers/crc_example/wallets?limit=25&starting_after=ccw_previous
GET /customers/crc_example/payment_tokens?limit=25&starting_after=cpt_previous
Authorization: Bearer <session_token>
```

Current transaction limits can be filtered by destination. The backend derives customer, mode, and client network context rather than accepting them from query parameters:

```http
GET /onramp/limits?wallet_address=0x1234&destination_network=ethereum
Authorization: Bearer <session_token>
```

Use the returned Stripe limits as authoritative. Numeric limit values are passed through without unit conversion; the backend does not infer limits from KYC tier or add transaction ceilings.

## Purchase flow

Create a headless onramp session using the signed customer and mode. The backend derives `ui_mode` and client IP; callers provide only purchase inputs:

```http
POST /onramp/sessions
Authorization: Bearer <session_token>
Content-Type: application/json

{"crypto_customer_id":"crc_example","payment_token":"cpt_example","wallet_address":"0x1234","source_amount":"100","source_currency":"usd","destination_currency":"eth","destination_network":"ethereum"}
```

`settlement_speed` and `fee_responsibility` are optional. The create, retrieve, quote, and checkout routes preserve Stripe's onramp-session response. Clients pass the checkout response's `client_secret` to the Stripe SDK and can inspect `transaction_details` for recoverable requirements such as wallet ownership verification:

```http
GET  /onramp/sessions/cos_example
POST /onramp/sessions/cos_example/quote
POST /onramp/sessions/cos_example/checkout
Authorization: Bearer <session_token>
```

The checkout body may optionally include `approved_terms`, a snapshot of the confirmation screen:

```json
{
  "approved_terms": {
    "source_total_amount": "103.00",
    "source_currency": "usd",
    "destination_amount": "0.03",
    "destination_currency": "eth",
    "destination_network": "ethereum",
    "wallet_address": "0x1234",
    "fees": {
      "network_fee_amount": "1.00",
      "transaction_fee_amount": "2.00",
      "subsidy": { "original_fee": "3.00", "total_fee_after_subsidization": "0.00" }
    }
  }
}
```

All amounts must be nonnegative decimal strings; omit `subsidy` when it is not shown.
These fields are compared with Stripe's session and never used as execution parameters.
Expiration is excluded. With this snapshot, only HTTP 400 `crypto_onramp_quote_expired`
triggers recovery: check the same session's payment status, refresh its quote once with
its OAuth context, verify ownership and `requires_payment`, and retry checkout once
if all terms still match. Locked quotes, refresh failures, declines, timeouts, uncertain
payment outcomes, and retry failures stop the automatic attempt; no new session is created.
A merchant using single-use payment credentials must obtain fresh credentials when
another authorization requires them (the sample's network-token cryptogram is test-only).

If the initial or refreshed terms differ, the merchant returns HTTP 409 in the existing
error envelope:

```json
{"error":{"code":"quote_changed","message":"Your quote changed. Review the new amounts before checking out."}}
```

Handle this inside the `performCheckout` callback before the SDK wraps errors. Once
that attempt exits, retrieve the same session without refreshing again, replace the
confirmation quote, and request a new click. Do not poll fulfillment or restart checkout
on this path. Successful checkout still returns the session's `client_secret` for SDK
authentication (including 3DS) and completion. An empty `{}` body retains the previous
checkout behavior without automatic refresh or retry, including for mobile clients.

Retrieve, quote, and checkout verify that the session belongs to the customer and mode in the signed session credential. Quote and checkout perform an ownership preflight before the mutation.

## Testing Link reauthorization

Link refresh tokens last one year, so the reauthorization flow is otherwise difficult to test. Send `X-Test-Link-Reauthorization-Required: true` on any request authorized by a session token to make the backend return `401` with code `link_reauthorization_required`. Clients recover by starting a new Link authorization flow with `POST /link/auth_intent`.

The header works in both test mode and live mode. It only fails the request that sends it: it does not invalidate the credentials at Link and is not forwarded to Stripe.
