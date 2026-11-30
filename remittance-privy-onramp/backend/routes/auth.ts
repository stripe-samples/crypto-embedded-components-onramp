import express, { Request, Response } from 'express';
import fetch from 'node-fetch';
import * as db from '../db/store.js';
import { LINK_API, STRIPE_SECRET_KEY, linkPost, type StripeApiData } from '../utils/stripeApiHelper.js';
import { errorMessage } from '../utils/errors.js';
import { isCryptoCustomerId } from '../utils/validation.js';

const router = express.Router();

type LinkAuthIntentResponse = StripeApiData & {
  id?: string;
};

type LinkTokenResponse = StripeApiData & {
  access_token?: string;
  refresh?: {
    refresh_token?: string;
  };
};

// Create a LinkAuthIntent for OAuth authorization
// Stripe API: POST https://login.link.com/v1/link_auth_intent
router.post('/create', async (req: Request, res: Response) => {
  try {
    const user = await db.getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { oauth_scopes } = req.body;
    const { response, data } = await linkPost<LinkAuthIntentResponse>('/link_auth_intent', {
      email: user.email,
      oauth_client_id: process.env.OAUTH_CLIENT_ID,
      oauth_scopes: oauth_scopes ?? 'kyc.status:read,crypto:ramp',
    });

    if (data.error) {
      console.error('[link] create auth intent failed:', JSON.stringify(data.error));
      return res.status(response.status).json({ error: data.error.message });
    }
    if (!data.id) {
      return res.status(502).json({ error: 'Link did not return an auth intent ID' });
    }

    await db.setLinkAuthIntent(user.privyUserId, data.id);

    console.log(`[auth] created auth intent: ${data.id}`);
    res.json({ authIntentId: data.id });
  } catch (err: unknown) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

// Save crypto customer ID and exchange auth intent for OAuth access tokens
// Stripe API: POST https://login.link.com/v1/link_auth_intent/{authIntentId}/tokens
router.post('/save_user', async (req: Request, res: Response) => {
  try {
    const user = await db.getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { crypto_customer_id } = req.body;
    if (!isCryptoCustomerId(crypto_customer_id)) {
      return res.status(400).json({ error: 'Invalid crypto customer ID' });
    }

    const record = await db.getRecord(user.privyUserId);
    if (!record) return res.status(404).json({ error: 'User not found' });

    if (!record.linkAuthIntentId) {
      return res.status(400).json({ error: 'Missing Link auth intent. Please authorize with Link again.' });
    }

    const secretKey = STRIPE_SECRET_KEY!;
    const tokenRes = await fetch(`${LINK_API}/link_auth_intent/${record.linkAuthIntentId}/tokens`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    const tokenData = await tokenRes.json() as LinkTokenResponse;
    if (tokenData.access_token) {
      await db.saveOnrampUser(user.privyUserId, {
        cryptoCustomerId: crypto_customer_id,
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh?.refresh_token ?? null,
      });
      console.log('[auth] stored OAuth tokens');
    } else {
      console.warn('[auth] token exchange failed:', JSON.stringify(tokenData));
      return res.status(tokenRes.ok ? 502 : tokenRes.status).json({
        error: tokenData.error?.message ?? 'Link token exchange failed',
      });
    }

    console.log(`[auth] saved customer ${crypto_customer_id}`);
    res.json({ success: true });
  } catch (err: unknown) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

export default router;
