const { setCorsHeaders, stripeRequest } = require('./_stripe');
const { syncPaidOrderToVisionControl } = require('./_crm');

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const paymentIntentId = String(
      (req.query && (req.query.payment_intent || req.query.paymentIntentId)) ||
        body.paymentIntentId ||
        body.payment_intent ||
        ''
    ).trim();

    if (!/^pi_[a-zA-Z0-9]+$/.test(paymentIntentId)) {
      return res.status(400).json({ error: 'Invalid PaymentIntent identifier.' });
    }

    let intent = await stripeRequest('GET', `/payment_intents/${paymentIntentId}?expand[]=latest_charge`);

    let crmSync = { forwarded: false, alreadySynced: false, reason: 'payment_not_succeeded' };
    if (intent.status === 'succeeded') {
      try {
        // Give Option 1 (/api/stripe-webhook) a brief head start across cold containers so both paths don't race simultaneously
        if (process.env.STRIPE_WEBHOOK_SECRET && !(intent.metadata && intent.metadata.vc_crm_synced)) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          intent = await stripeRequest('GET', `/payment_intents/${paymentIntentId}?expand[]=latest_charge`);
        }
        crmSync = await syncPaidOrderToVisionControl(intent);
      } catch (crmErr) {
        console.warn('[verify-payment-intent] CRM sync warning:', crmErr.message);
        crmSync = { forwarded: false, alreadySynced: false, reason: 'crm_error' };
      }
    }

    const safeMetadata = { ...(intent.metadata || {}) };
    delete safeMetadata.vc_warranty_cipher;

    return res.status(200).json({
      id: intent.id,
      status: intent.status,
      amount: intent.amount,
      currency: intent.currency,
      receipt_email: intent.receipt_email,
      metadata: safeMetadata,
      shipping: intent.shipping || null,
      crmSync,
    });
  } catch (err) {
    console.error('[verify-payment-intent] Error:', err.message);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Unable to verify payment status.',
    });
  }
};
