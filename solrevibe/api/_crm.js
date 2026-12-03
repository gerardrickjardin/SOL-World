/**
 * Shared Vision Control CRM order synchronization helper.
 * Prefixed with '_' so Vercel does not expose it as a standalone API route.
 */

const { stripeRequest } = require('./_stripe');

const syncedPaymentIntents = new Set();
const inFlightSyncs = new Map();

function buildOrderCRMPayload(intent) {
  const meta = (intent && intent.metadata) || {};
  const ship = (intent && intent.shipping) || {};
  const shipAddr = ship.address || {};

  const fullName = String(meta.full_name || ship.name || '').trim();
  const nameParts = fullName ? fullName.split(/\s+/) : [];
  const firstName = nameParts[0] || '';
  const lastName = nameParts.slice(1).join(' ') || '';

  const amountFormatted =
    meta.amount_formatted ||
    (typeof intent.amount === 'number'
      ? '$' + Math.round(intent.amount / 100).toLocaleString('en-US')
      : '');

  const packageTag = String(meta.package_tag || '').trim();
  const tags = packageTag ? [packageTag, 'solrevibe-customer'] : ['solrevibe-customer'];

  const streetAddress =
    meta.street_address ||
    [shipAddr.line1, shipAddr.line2].filter(Boolean).join(', ');

  return {
    event: 'order_completed',
    formType: 'stripe_order',
    payment_intent_id: intent.id,
    payment_status: intent.status,
    amount_cents: intent.amount,
    currency: String(intent.currency || 'usd').toUpperCase(),
    source: meta.source || 'solrevibe.com',
    package_name: meta.package_name || '',
    amount_formatted: amountFormatted,
    package_tag: packageTag,
    tags,
    full_name: fullName,
    name: fullName,
    firstName,
    lastName,
    first_name: firstName,
    last_name: lastName,
    email: meta.email || intent.receipt_email || '',
    phone: meta.phone || ship.phone || '',
    phone_number: meta.phone || ship.phone || '',
    street_address: streetAddress,
    city: meta.city || shipAddr.city || '',
    state: meta.state || shipAddr.state || '',
    postal_code: meta.postal_code || shipAddr.postal_code || '',
    country: meta.country || shipAddr.country || '',
    warranty_id_status: meta.warranty_id_status || '',
    submittedAt: new Date().toISOString(),
  };
}

function getOrderWebhookUrl() {
  return String(
    process.env.VC_ORDER_WEBHOOK_URL ||
      process.env.VC_WEBHOOK_URL ||
      ''
  ).trim();
}

async function performOrderSync(intent) {
  if (!intent || !intent.id || intent.status !== 'succeeded') {
    return {
      ok: true,
      forwarded: false,
      alreadySynced: false,
      reason: 'payment_not_succeeded',
    };
  }

  if (process.env.VC_PAUSED === 'true') {
    return {
      ok: true,
      forwarded: false,
      alreadySynced: false,
      reason: 'vc_paused',
    };
  }

  const webhookUrl = getOrderWebhookUrl();
  if (!webhookUrl) {
    return {
      ok: true,
      forwarded: false,
      alreadySynced: false,
      reason: 'webhook_unconfigured',
    };
  }

  const meta = intent.metadata || {};
  if (syncedPaymentIntents.has(intent.id) || meta.vc_crm_synced) {
    syncedPaymentIntents.add(intent.id);
    return {
      ok: true,
      forwarded: false,
      alreadySynced: true,
      reason: 'already_synced',
    };
  }

  const payload = buildOrderCRMPayload(intent);
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = new Error(`Vision Control webhook returned HTTP ${res.status}`);
    err.statusCode = 502;
    throw err;
  }

  syncedPaymentIntents.add(intent.id);
  if (syncedPaymentIntents.size > 5000) {
    syncedPaymentIntents.clear();
    syncedPaymentIntents.add(intent.id);
  }

  // Stamp Stripe PaymentIntent metadata cleanly so Option 1 & Option 2 deduplicate across cold starts
  try {
    await stripeRequest('POST', `/payment_intents/${intent.id}`, {
      'metadata[vc_crm_synced]': new Date().toISOString(),
    });
  } catch (stampErr) {
    console.warn('[crm] Unable to stamp vc_crm_synced metadata on Stripe:', stampErr.message);
  }

  return {
    ok: true,
    forwarded: true,
    alreadySynced: false,
    reason: 'synced',
  };
}

async function syncPaidOrderToVisionControl(intent) {
  if (!intent || !intent.id) {
    return { ok: true, forwarded: false, alreadySynced: false, reason: 'missing_intent' };
  }
  if (inFlightSyncs.has(intent.id)) {
    return inFlightSyncs.get(intent.id);
  }
  const job = performOrderSync(intent).finally(() => {
    inFlightSyncs.delete(intent.id);
  });
  inFlightSyncs.set(intent.id, job);
  return job;
}

module.exports = {
  buildOrderCRMPayload,
  getOrderWebhookUrl,
  syncPaidOrderToVisionControl,
};
