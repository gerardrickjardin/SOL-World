/**
 * POST /api/stripe-webhook
 * Verifies Stripe webhook signatures (STRIPE_WEBHOOK_SECRET) and forwards
 * succeeded checkout PaymentIntents to Vision Control CRM (deduplicated).
 */

const crypto = require('crypto');
const { setCorsHeaders, stripeRequest } = require('./_stripe');
const { syncPaidOrderToVisionControl } = require('./_crm');

const WEBHOOK_TOLERANCE_SECONDS = 300;

async function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === 'string') return Buffer.from(req.rawBody, 'utf8');
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');

  if (typeof req.on === 'function' && !req.readableEnded) {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length > 0) return Buffer.concat(chunks);
  }

  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return Buffer.alloc(0);
}

function parseStripeSignatureHeader(headerVal) {
  const out = { timestamp: null, signatures: [] };
  const parts = String(headerVal || '').split(',');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') out.timestamp = Number(v);
    else if (k === 'v1' && v) out.signatures.push(v);
  }
  return out;
}

function verifyStripeSignature(rawBodyBuf, sigHeader, secret) {
  const { timestamp, signatures } = parseStripeSignatureHeader(sigHeader);
  if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) {
    return { valid: false, reason: 'Missing or malformed Stripe-Signature header.' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > WEBHOOK_TOLERANCE_SECONDS) {
    return { valid: false, reason: 'Stripe webhook timestamp outside tolerance window.' };
  }

  const signedPayload = `${timestamp}.${rawBodyBuf.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const match = signatures.some((sigHex) => {
    try {
      const sigBuf = Buffer.from(sigHex, 'hex');
      return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    } catch (_) {
      return false;
    }
  });

  return match ? { valid: true } : { valid: false, reason: 'Stripe signature verification failed.' };
}

async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    return res.status(503).json({ error: 'STRIPE_WEBHOOK_SECRET is not configured on the server.' });
  }

  try {
    const rawBodyBuf = await readRawBody(req);
    const sigHeader = req.headers && (req.headers['stripe-signature'] || req.headers['Stripe-Signature']);
    const sigCheck = verifyStripeSignature(rawBodyBuf, sigHeader, webhookSecret);
    if (!sigCheck.valid) {
      return res.status(400).json({ error: sigCheck.reason });
    }

    const event = JSON.parse(rawBodyBuf.toString('utf8') || '{}');
    if (event.type !== 'payment_intent.succeeded') {
      return res.status(200).json({ received: true, ignored: true, type: event.type || '' });
    }

    const eventIntent = event.data && event.data.object;
    if (!eventIntent || !/^pi_[a-zA-Z0-9]+$/.test(String(eventIntent.id || ''))) {
      return res.status(400).json({ error: 'Invalid PaymentIntent payload in Stripe webhook.' });
    }

    // Fetch authoritative PaymentIntent from Stripe so Option 1 & Option 2 share vc_crm_synced state & charge details
    let freshIntent = eventIntent;
    if (process.env.STRIPE_SECRET_KEY) {
      freshIntent = await stripeRequest('GET', `/payment_intents/${eventIntent.id}?expand[]=latest_charge`);
    }

    const crmSync = await syncPaidOrderToVisionControl(freshIntent);
    return res.status(200).json({
      received: true,
      paymentIntentId: freshIntent.id,
      crmSync,
    });
  } catch (err) {
    console.error('[stripe-webhook] Error:', err.message);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Stripe webhook processing failed.',
    });
  }
}

handler.config = {
  api: {
    bodyParser: false,
  },
};

module.exports = handler;
