/**
 * Shared Vision Control CRM order synchronization helper.
 * Prefixed with '_' so Vercel does not expose it as a standalone API route.
 */

const crypto = require('crypto');
const { stripeRequest } = require('./_stripe');

const syncedPaymentIntents = new Set();
const inFlightSyncs = new Map();

function getWarrantyCipherKey() {
  const secret = String(
    process.env.FORM_SECURITY_SECRET ||
      process.env.STRIPE_WEBHOOK_SECRET ||
      process.env.STRIPE_SECRET_KEY ||
      ''
  ).trim();
  if (!secret) return null;
  return crypto.createHash('sha256').update(`solrevibe:warranty:${secret}`).digest();
}

function encryptWarrantyId(plainText) {
  const clean = String(plainText || '').trim().slice(0, 120);
  if (!clean) return '';
  const key = getWarrantyCipherKey();
  if (!key) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptWarrantyId(token) {
  const raw = String(token || '').trim();
  if (!raw || !raw.startsWith('v1.')) return '';
  const key = getWarrantyCipherKey();
  if (!key) return '';
  try {
    const parts = raw.split('.');
    if (parts.length !== 4) return '';
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const data = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8').trim();
  } catch (_) {
    return '';
  }
}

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

  const amountDollars =
    typeof intent.amount === 'number'
      ? Number((intent.amount / 100).toFixed(2))
      : 0;

  const packageTag = String(meta.package_tag || '').trim();
  const tags = packageTag ? [packageTag, 'solrevibe-customer'] : ['solrevibe-customer'];

  const streetAddress =
    meta.street_address ||
    [shipAddr.line1, shipAddr.line2].filter(Boolean).join(', ');

  const email = meta.email || intent.receipt_email || '';
  const phone = meta.phone || ship.phone || '';
  const city = meta.city || shipAddr.city || '';
  const state = meta.state || shipAddr.state || '';
  const postalCode = meta.postal_code || shipAddr.postal_code || '';
  const country = meta.country || shipAddr.country || '';

  const shippingAddressFull = [
    streetAddress,
    city,
    [state, postalCode].filter(Boolean).join(' '),
    country,
  ]
    .filter(Boolean)
    .join(', ');

  const charge = intent && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
  const chargeId = (charge && charge.id) || (typeof intent.latest_charge === 'string' ? intent.latest_charge : '');
  const receiptUrl = (charge && charge.receipt_url) || '';
  const pmDetails = charge && charge.payment_method_details ? charge.payment_method_details : null;
  const cardDetails = pmDetails && pmDetails.card ? pmDetails.card : null;
  const paymentMethodSummary = cardDetails
    ? `${String(cardDetails.brand || 'Card').replace(/^./, (c) => c.toUpperCase())} •••• ${cardDetails.last4 || ''}${cardDetails.exp_month && cardDetails.exp_year ? ` (Exp ${String(cardDetails.exp_month).padStart(2, '0')}/${cardDetails.exp_year})` : ''}`.trim()
    : (pmDetails && pmDetails.type ? String(pmDetails.type) : '');

  const chargeBillingAddr = (charge && charge.billing_details && charge.billing_details.address) || {};
  const billingAddressFromCharge = [
    chargeBillingAddr.line1,
    chargeBillingAddr.line2,
    chargeBillingAddr.city,
    [chargeBillingAddr.state, chargeBillingAddr.postal_code].filter(Boolean).join(' '),
    chargeBillingAddr.country,
  ]
    .filter(Boolean)
    .join(', ');
  const billingAddress = meta.billing_address || billingAddressFromCharge || shippingAddressFull;
  const billingSameAsShipping = String(meta.billing_same_as_shipping || (billingAddress === shippingAddressFull ? 'true' : 'false'));

  const warrantyIdFull =
    decryptWarrantyId(meta.vc_warranty_cipher) ||
    meta.warranty_id_full ||
    meta.warranty_id_status ||
    '';

  const normalizedMetadata = {
    ...meta,
    source: meta.source || 'solrevibe.com',
    package_name: meta.package_name || '',
    amount_formatted: amountFormatted,
    package_tag: packageTag,
    full_name: fullName,
    email,
    phone,
    street_address: streetAddress,
    city,
    state,
    postal_code: postalCode,
    country,
    warranty_id_status: meta.warranty_id_status || '',
    warranty_id_full: warrantyIdFull,
    billing_same_as_shipping: billingSameAsShipping,
    billing_address: billingAddress,
    payment_method_summary: paymentMethodSummary,
    charge_id: chargeId,
    receipt_url: receiptUrl,
  };
  delete normalizedMetadata.vc_warranty_cipher;

  return {
    event: 'order_completed',
    type: 'payment_intent.succeeded',
    formType: 'stripe_order',
    payment_intent_id: intent.id,
    charge_id: chargeId,
    payment_status: intent.status,
    amount_cents: intent.amount,
    amount_dollars: amountDollars,
    currency: String(intent.currency || 'usd').toUpperCase(),
    source: normalizedMetadata.source,
    package_name: normalizedMetadata.package_name,
    amount_formatted: amountFormatted,
    package_tag: packageTag,
    tags,
    full_name: fullName,
    name: fullName,
    firstName,
    lastName,
    first_name: firstName,
    last_name: lastName,
    email,
    phone,
    phone_number: phone,
    street_address: streetAddress,
    city,
    state,
    postal_code: postalCode,
    country,
    shipping_address_full: shippingAddressFull,
    billing_same_as_shipping: billingSameAsShipping,
    billing_address: billingAddress,
    warranty_id_status: normalizedMetadata.warranty_id_status,
    warranty_id_full: warrantyIdFull,
    payment_method_summary: paymentMethodSummary,
    receipt_url: receiptUrl,
    submittedAt: new Date().toISOString(),
    // Mirror Stripe event structure so GHL templates referencing data.object.metadata.* resolve cleanly
    data: {
      object: {
        id: intent.id,
        object: 'payment_intent',
        status: intent.status,
        amount: intent.amount,
        currency: String(intent.currency || 'usd').toLowerCase(),
        receipt_email: email,
        shipping: {
          name: ship.name || fullName,
          phone: ship.phone || phone,
          address: {
            line1: shipAddr.line1 || streetAddress,
            line2: shipAddr.line2 || '',
            city,
            state,
            postal_code: postalCode,
            country,
          },
        },
        metadata: normalizedMetadata,
      },
    },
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
  encryptWarrantyId,
  decryptWarrantyId,
  getOrderWebhookUrl,
  syncPaidOrderToVisionControl,
};
