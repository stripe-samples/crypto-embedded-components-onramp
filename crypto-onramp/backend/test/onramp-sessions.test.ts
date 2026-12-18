import request from 'supertest';
import Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/create-app.js';
import { createJwtService } from '../src/jwt.js';
import {
  createMockFetch,
  createMockStripeFactory,
  createStripeApiError,
  createStripeRateLimitError,
  testConfig,
} from './fixtures.js';

describe('onramp session routes', () => {
  const jwt = createJwtService(testConfig.jwtSigningSecret);
  const fetchImplementation = createMockFetch();
  const stripe = createMockStripeFactory();
  const app = createApp(testConfig, {
    fetch: fetchImplementation,
    stripeFactory: stripe.stripeFactory,
  });

  async function sessionToken(cryptoCustomerId = 'crc_example') {
    return jwt.issueSessionToken({
      authIntentId: 'lai_example',
      cryptoCustomerId,
      mode: 'test',
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a headless session with signed identity and server context', async () => {
    const response = await request(app)
      .post('/onramp/sessions')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .set('X-Forwarded-For', '203.0.113.10')
      .send({
        crypto_customer_id: 'crc_example',
        destination_currency: 'eth',
        destination_network: 'ethereum',
        fee_responsibility: 'merchant',
        payment_token: 'cpt_example',
        settlement_speed: 'instant',
        source_amount: 100,
        source_currency: 'usd',
        wallet_address: '0x1234',
      });

    expect(response.status).toBe(200);
    expect(response.body.id).toBe('cos_example');
    expect(stripe.createOnrampSession).toHaveBeenCalledWith(
      {
        crypto_customer_id: 'crc_example',
        customer_ip_address: '203.0.113.10',
        destination_currencies: ['eth'],
        destination_currency: 'eth',
        destination_network: 'ethereum',
        destination_networks: ['ethereum'],
        fee_responsibility: 'merchant',
        payment_token: 'cpt_example',
        settlement_speed: 'instant',
        source_amount: '100',
        source_currency: 'usd',
        ui_mode: 'headless',
        wallet_address: '0x1234',
      },
      { headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } },
    );
  });

  const networkTokenDetails = {
    number: '4242424242424242', token_expiry: '2032-06',
    last4: '1234', card_expiry: '2030-12',
    name: 'Test Buyer', line1: '1 Test Street', city: 'Test City',
    state: 'CA', postal_code: '94105', country: 'US',
  };

  it('returns and logs only allowlisted Stripe diagnostics', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stripeFailure = createStripeApiError();
    stripe.createPaymentMethod.mockRejectedValueOnce(stripeFailure);

    const response = await request(app)
      .post('/onramp/network-token-payment-methods')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send(networkTokenDetails);

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: {
        code: 'upstream_error',
        message: 'The upstream service could not complete the request.',
        stripe: {
          code: 'api_error',
          raw_type: 'api_error',
          request_id: 'req_example',
          sdk_type: 'StripeAPIError',
          status_code: 500,
        },
      },
    });
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('Request failed', expect.any(String));
    const logged = log.mock.calls[0]![1];
    expect(JSON.parse(logged)).toEqual({
      code: 'api_error',
      message: stripeFailure.message,
      raw_type: 'api_error',
      request_id: 'req_example',
      sdk_type: 'StripeAPIError',
      stack: stripeFailure.stack,
      status_code: 500,
    });

    for (const output of [JSON.stringify(response.body), logged]) {
      expect(output).not.toContain('stripe-header-sentinel');
      expect(output).not.toContain('stripe-raw-sentinel');
      expect(output).not.toContain('pi_resource_sentinel');
      expect(output).not.toContain('stripe-detail-sentinel');
    }
    expect(JSON.stringify(response.body)).not.toContain(stripeFailure.message);
    expect(JSON.stringify(response.body)).not.toContain(String(stripeFailure.stack));
    log.mockRestore();
  });

  const purchase = {
    crypto_customer_id: 'crc_example', destination_currency: 'eth',
    destination_network: 'ethereum', source_amount: '10', source_currency: 'usd',
    wallet_address: '0x1234', payment_method: 'pm_example',
  };

  it('creates a test PM with the merchant key, returning only its ID', async () => {
    const result = await request(app).post('/onramp/network-token-payment-methods')
      .set('Authorization', `Bearer ${await sessionToken()}`).send(networkTokenDetails);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ id: 'pm_example' });
    expect(stripe.stripeFactory).toHaveBeenCalledWith(testConfig.testMode.secretKey);
    expect(stripe.createPaymentMethod).toHaveBeenCalledWith({
      type: 'card', metadata: { demo_crypto_customer: 'crc_example' },
      card: { last4: '1234', exp_month: 12, exp_year: 2030,
        network_token: { number: networkTokenDetails.number, exp_month: 6, exp_year: 2032 } },
      billing_details: { name: 'Test Buyer', address: {
        line1: '1 Test Street', city: 'Test City', state: 'CA', postal_code: '94105', country: 'US',
      } },
    });
  });

  it('returns network-token rate limits as backend 429 errors', async () => {
    stripe.createPaymentMethod.mockRejectedValueOnce(
      createStripeRateLimitError(),
    );

    const response = await request(app)
      .post('/onramp/network-token-payment-methods')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send(networkTokenDetails);

    expect(response.status).toBe(429);
    expect(response.body.error).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Please try again later.',
    });
  });

  it('rejects live-mode token creation before sending the card data to Stripe', async () => {
    const liveApp = createApp({ ...testConfig, liveMode: { secretKey: 'sk_live_example', publishableKey: 'pk_live_example' } },
      { fetch: fetchImplementation, stripeFactory: stripe.stripeFactory });
    const token = await jwt.issueSessionToken({ authIntentId: 'lai_example', cryptoCustomerId: 'crc_example', mode: 'live' });
    const result = await request(liveApp).post('/onramp/network-token-payment-methods')
      .set('Authorization', `Bearer ${token}`).send(networkTokenDetails);
    expect(result.status).toBe(400);
    expect(stripe.createPaymentMethod).not.toHaveBeenCalled();
  });

  it.each(['visa', 'mastercard'])('checks out a %s merchant network token', async (brand) => {
    const auth = `Bearer ${await sessionToken()}`;
    const pm = await stripe.retrievePaymentMethod();
    stripe.retrievePaymentMethod.mockResolvedValueOnce({ ...pm, card: { ...pm.card, brand } });
    const created = await request(app).post('/onramp/sessions').set('Authorization', auth).send(purchase);
    expect(created.status).toBe(200);
    const [createParams] = vi.mocked(stripe.stripeFactory().crypto.onrampSessions.create).mock.calls[0]!;
    expect(createParams).toMatchObject({ payment_method: pm.id, metadata: { demo_network_token_brand: brand } });
    expect(createParams).not.toHaveProperty('payment_token');

    stripe.retrieveOnrampSession.mockResolvedValueOnce({
      ...await stripe.retrieveOnrampSession(), metadata: { demo_network_token_brand: brand },
    });
    const result = await request(app).post('/onramp/sessions/cos_example/checkout').set('Authorization', auth).send({});
    expect(result.status).toBe(200);
    const [, checkoutParams] = vi.mocked(stripe.stripeFactory().crypto.onrampSessions.checkout).mock.calls[0]!;
    expect(checkoutParams).toHaveProperty('payment_method_options.card.network_token', {
      cryptogram: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      ...(brand === 'visa' ? { electronic_commerce_indicator: '05' } : {}),
    });
  });

  it.each(['ordinary card', 'another customer'])('rejects a PM for %s', async (reason) => {
    const pm = await stripe.retrievePaymentMethod();
    stripe.retrievePaymentMethod.mockResolvedValueOnce(reason === 'ordinary card'
      ? { ...pm, card: { ...pm.card, network_token: null } }
      : { ...pm, metadata: { demo_crypto_customer: 'crc_other' } });
    const result = await request(app).post('/onramp/sessions')
      .set('Authorization', `Bearer ${await sessionToken()}`).send(purchase);
    expect(result.status).toBe(400);
    expect(stripe.createOnrampSession).not.toHaveBeenCalled();
  });

  it('rejects customer and server-context overrides', async () => {
    const response = await request(app)
      .post('/onramp/sessions')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send({
        crypto_customer_id: 'crc_foreign',
        customer_ip_address: '203.0.113.50',
        destination_currency: 'eth',
        destination_network: 'ethereum',
        livemode: true,
        payment_token: 'cpt_example',
        source_amount: '100',
        source_currency: 'usd',
        ui_mode: 'hosted',
        wallet_address: '0x1234',
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('invalid_request');
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(stripe.createOnrampSession).not.toHaveBeenCalled();
  });

  it('preserves actionable Stripe error codes with a safe message', async () => {
    stripe.createOnrampSession.mockRejectedValueOnce(
      Object.assign(new Error('private upstream details'), {
        code: 'crypto_onramp_missing_document_verification',
        statusCode: 400,
      }),
    );
    const response = await request(app)
      .post('/onramp/sessions')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send({
        crypto_customer_id: 'crc_example',
        destination_currency: 'eth',
        destination_network: 'ethereum',
        payment_token: 'cpt_example',
        source_amount: '100',
        source_currency: 'usd',
        wallet_address: '0x1234',
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toEqual({
      code: 'crypto_onramp_missing_document_verification',
      message: 'The request parameters were rejected.',
    });
    expect(JSON.stringify(response.body)).not.toContain('private upstream details');
  });

  it('retrieves only sessions owned by the signed customer', async () => {
    const response = await request(app)
      .get('/onramp/sessions/cos_example')
      .set('Authorization', `Bearer ${await sessionToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.id).toBe('cos_example');
    expect(stripe.retrieveOnrampSession).toHaveBeenCalledWith(
      'cos_example',
      {},
      { headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } },
    );
  });

  it('does not expose diagnostics for known unauthorized sessions', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stripe.retrieveOnrampSession.mockRejectedValueOnce(
      createStripeApiError({
        code: 'resource_missing',
        requestId: 'req_session_masked',
        statusCode: 404,
      }),
    );

    const response = await request(app)
      .get('/onramp/sessions/cos_example')
      .set('Authorization', `Bearer ${await sessionToken()}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('session_not_authorized');
    expect(response.body.error).not.toHaveProperty('stripe');
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it.each(['quote', 'checkout'])(
    'blocks %s before mutation when the session belongs to another customer',
    async (operation) => {
      stripe.retrieveOnrampSession.mockResolvedValueOnce({
        ...await stripe.retrieveOnrampSession(),
        crypto_customer_id: 'crc_foreign',
      });
      stripe.retrieveOnrampSession.mockClear();
      const response = await request(app)
        .post(`/onramp/sessions/cos_example/${operation}`)
        .set('Authorization', `Bearer ${await sessionToken()}`)
        .send({});

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('session_not_authorized');
      expect(response.body.error).not.toHaveProperty('stripe');
      expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
      expect(stripe.checkoutOnrampSession).not.toHaveBeenCalled();
    },
  );

  it('preflights ownership before refreshing a quote', async () => {
    const response = await request(app)
      .post('/onramp/sessions/cos_example/quote')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send({});

    expect(response.status).toBe(200);
    expect(stripe.retrieveOnrampSession.mock.invocationCallOrder[0]).toBeLessThan(
      stripe.quoteOnrampSession.mock.invocationCallOrder[0] ?? 0,
    );
    expect(stripe.quoteOnrampSession).toHaveBeenCalledWith(
      'cos_example',
      {},
      { headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } },
    );
  });

  it('preflights ownership and returns the checkout session', async () => {
    const response = await request(app)
      .post('/onramp/sessions/cos_example/checkout')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .set('X-Forwarded-For', '198.51.100.10')
      .set('User-Agent', 'example-client/1.0')
      .send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual(await stripe.checkoutOnrampSession());
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledWith(
      'cos_example',
      {
        mandate_data: {
          customer_acceptance: {
            accepted_at: expect.any(Number),
            online: {
              ip_address: '198.51.100.10',
              user_agent: 'example-client/1.0',
            },
            type: 'online',
          },
        },
      },
      { headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } },
    );
  });

  it('stops after a second authentication soft decline without exposing the upstream error', async () => {
    stripe.retrieveOnrampSession.mockResolvedValueOnce({
      ...await stripe.retrieveOnrampSession(), metadata: { demo_network_token_brand: 'visa' },
    });
    stripe.checkoutOnrampSession.mockRejectedValueOnce(Object.assign(
      new Error('Provider detail must not be returned'),
      { statusCode: 402, code: 'authentication_required', decline_code: 'authentication_not_handled' },
    )).mockRejectedValueOnce({
      statusCode: 402, code: 'authentication_required', decline_code: 'authentication_not_handled',
    });
    const response = await request(app)
      .post('/onramp/sessions/cos_example/checkout')
      .set('Authorization', `Bearer ${await sessionToken()}`)
      .send({});

    expect(response.status).toBe(402);
    expect(response.body).toEqual({
      error: { code: 'authentication_required', message: 'This payment requires authentication.' },
    });
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledTimes(2);
    expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
  });

  it.each(['authentication_not_handled', 'authentication_required'])(
    'retries checkout once for an authentication_required soft decline: %s', async (decline_code) => {
      stripe.retrieveOnrampSession.mockResolvedValueOnce({
        ...await stripe.retrieveOnrampSession(), metadata: { demo_network_token_brand: 'visa' },
      });
      stripe.checkoutOnrampSession.mockRejectedValueOnce({
        statusCode: 402, code: 'authentication_required', decline_code,
      });
      const response = await checkout();
      expect(response.status).toBe(200);
      expect(response.body.client_secret).toBe('cos_example_secret_example');
      expect(stripe.checkoutOnrampSession).toHaveBeenCalledTimes(2);
      const calls = vi.mocked(stripe.stripeFactory().crypto.onrampSessions.checkout).mock.calls;
      for (const call of calls) {
        expect(call[0]).toBe('cos_example');
        expect(call[1]).toHaveProperty('payment_method_options.card.network_token.cryptogram', 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=');
        expect(call[2]).toEqual({ headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } });
      }
      expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
      expect(stripe.createOnrampSession).not.toHaveBeenCalled();
    },
  );

  it.each(['authentication_not_handled', 'authentication_required'])(
    'does not retry authentication soft declines for other payment methods: %s', async (decline_code) => {
      stripe.checkoutOnrampSession.mockRejectedValueOnce({
        statusCode: 402, code: 'authentication_required', decline_code,
      });
      expect((await checkout()).status).toBe(402);
      expect(stripe.checkoutOnrampSession).toHaveBeenCalledOnce();
      expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    { statusCode: 400, code: 'authentication_required', decline_code: 'authentication_required' },
    { statusCode: 402, code: 'card_declined', decline_code: 'authentication_required' },
    { statusCode: 402, code: 'authentication_required', decline_code: 'insufficient_funds' },
    { statusCode: 402, code: 'authentication_required' },
  ])('does not retry other authentication/decline combinations: %j', async (error) => {
    stripe.retrieveOnrampSession.mockResolvedValueOnce({
      ...await stripe.retrieveOnrampSession(), metadata: { demo_network_token_brand: 'visa' },
    });
    stripe.checkoutOnrampSession.mockRejectedValueOnce(error);
    expect((await checkout()).status).toBeGreaterThanOrEqual(400);
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledOnce();
    expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
  });

  const expiredQuote = { statusCode: 400, code: 'crypto_onramp_quote_expired' };
  async function checkout() {
    return request(app).post('/onramp/sessions/cos_example/checkout')
      .set('Authorization', `Bearer ${await sessionToken()}`).send({});
  }

  it('refreshes the same session and retries once using the refreshed quote', async () => {
    const refreshed = await stripe.retrieveOnrampSession();
    stripe.quoteOnrampSession.mockResolvedValueOnce({ ...refreshed,
      transaction_details: { ...refreshed.transaction_details, destination_amount: '0.9' },
    });
    stripe.checkoutOnrampSession.mockRejectedValueOnce(expiredQuote);
    const response = await checkout();
    expect(response.status).toBe(200);
    expect(response.body.client_secret).toBe('cos_example_secret_example');
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledTimes(2);
    expect(stripe.quoteOnrampSession).toHaveBeenCalledExactlyOnceWith(
      'cos_example', {}, { headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } },
    );
    const calls = vi.mocked(stripe.stripeFactory().crypto.onrampSessions.checkout).mock.calls;
    for (const call of calls) {
      expect(call[0]).toBe('cos_example');
      expect(call[2]).toEqual({ headers: { 'Stripe-OAuth-Token': 'liwltoken_example' } });
    }
    expect(stripe.checkoutOnrampSession.mock.invocationCallOrder[0]).toBeLessThan(stripe.quoteOnrampSession.mock.invocationCallOrder[0]!);
    expect(stripe.quoteOnrampSession.mock.invocationCallOrder[0]).toBeLessThan(stripe.checkoutOnrampSession.mock.invocationCallOrder[1]!);
    expect(stripe.createOnrampSession).not.toHaveBeenCalled();
  });

  it('reports diagnostics from the final failed checkout retry', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const firstFailure = new Stripe.errors.StripeInvalidRequestError({
      code: 'crypto_onramp_quote_expired',
      message: 'first-attempt-message',
      requestId: 'req_first_attempt',
      statusCode: 400,
    });
    const finalFailure = createStripeApiError({ requestId: 'req_final_attempt' });
    stripe.checkoutOnrampSession
      .mockRejectedValueOnce(firstFailure)
      .mockRejectedValueOnce(finalFailure);

    const response = await checkout();

    expect(response.status).toBe(502);
    expect(response.body.error.stripe.request_id).toBe('req_final_attempt');
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledTimes(2);
    expect(stripe.quoteOnrampSession).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0]![1]).request_id).toBe(
      'req_final_attempt',
    );
    log.mockRestore();
  });

  it('returns checkout rate limits without retrying', async () => {
    stripe.checkoutOnrampSession.mockRejectedValueOnce(
      createStripeRateLimitError(),
    );

    const response = await checkout();

    expect(response.status).toBe(429);
    expect(response.body.error).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Please try again later.',
    });
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledOnce();
    expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
  });

  it.each(['locked quote', 'refresh failure', 'second expiry'])(
    'stops recovery on %s', async (reason) => {
      stripe.checkoutOnrampSession.mockRejectedValueOnce(expiredQuote);
      if (reason === 'locked quote' || reason === 'refresh failure') {
        stripe.quoteOnrampSession.mockRejectedValueOnce({ statusCode: reason === 'locked quote' ? 400 : 500 });
      } else {
        stripe.checkoutOnrampSession.mockRejectedValueOnce(expiredQuote);
      }
      expect((await checkout()).status).toBeGreaterThanOrEqual(400);
      expect(stripe.quoteOnrampSession).toHaveBeenCalledOnce();
      expect(stripe.checkoutOnrampSession).toHaveBeenCalledTimes(reason === 'second expiry' ? 2 : 1);
      expect(stripe.createOnrampSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    { statusCode: 500, code: 'crypto_onramp_quote_expired' },
    { statusCode: 400, message: 'crypto_onramp_quote_expired' },
    { code: 'ETIMEDOUT' },
  ])('does not refresh or retry other errors: %j', async (error) => {
    stripe.checkoutOnrampSession.mockRejectedValueOnce(error);
    expect((await checkout()).status).toBeGreaterThanOrEqual(400);
    expect(stripe.checkoutOnrampSession).toHaveBeenCalledOnce();
    expect(stripe.quoteOnrampSession).not.toHaveBeenCalled();
  });

  it.each([
    'cos_example/other',
    'cos_example\\other',
    'cos_example?admin=true',
    'cos_example#fragment',
    'cos_example%2Fother',
    '../cos_example',
  ])('rejects hostile session ID %j before outbound requests', async (sessionId) => {
    const response = await request(app)
      .get(`/onramp/sessions/${encodeURIComponent(sessionId)}`)
      .set('Authorization', `Bearer ${await sessionToken()}`);

    expect(response.status).toBe(400);
    expect(stripe.retrieveOnrampSession).not.toHaveBeenCalled();
    expect(fetchImplementation).not.toHaveBeenCalled();
  });
});
