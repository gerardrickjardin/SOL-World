const { resolvePlan, normalizeCountry, setCorsHeaders, stripeRequest } = require('./_stripe');
const { parseJsonBody, isVisualChallengeEnabled, guardSubmission } = require('./_security');
const { encryptWarrantyId } = require('./_crm');

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = parseJsonBody(req);

    // Run anti-bot, honeypot, rate-limit, and input validation checks before touching Stripe
    const guard = await guardSubmission(req, res, body, {
      formType: 'stripe_checkout',
      requireName: true,
      requireEmail: true,
      requirePhone: false,
      allowRepeat: true, // Allow legitimate customers to retry payment if a card declines
      requireHumanTiming: Boolean(body._security),
      requireVisualChallenge: isVisualChallengeEnabled(),
      maxPerTenMin: 12,
      maxPerHour: 35,
      captchaOptionalWhenUnconfigured: true,
    });

    if (!guard.ok) {
      return res.status(guard.status).json({
        error: guard.error || 'Unable to verify checkout submission.',
        code: guard.code,
        visualChallenge: guard.visualChallenge || undefined,
      });
    }

    const {
      plan,
      paymentIntentId = '',
      fullName = '',
      email = '',
      phone = '',
      govId = '',
      govIdLast4 = '',
      sameAsShipping = true,
      shipping = {},
      billing = {},
    } = body;

    const cleanName = guard.normalized.fullName || String(fullName).trim();
    const cleanEmail = guard.normalized.email || String(email).trim();
    const cleanPhone = String(phone).trim();
    const cleanLine1 = String(shipping.line1 || '').trim();
    const cleanLine2 = String(shipping.line2 || '').trim();
    const cleanCity = String(shipping.city || '').trim();
    const cleanState = String(shipping.state || '').trim();
    const cleanPostal = String(shipping.postalCode || '').trim();
    const cleanCountry = normalizeCountry(shipping.country || shipping.countryName);
    const cleanCountryLabel = String(shipping.countryName || shipping.country || cleanCountry).trim();

    if (!cleanLine1 || !cleanCity || !cleanState || !cleanPostal) {
      return res.status(400).json({ error: 'Please complete all required shipping address fields.' });
    }

    const planCfg = resolvePlan(plan);
    const streetAddressCombined = cleanLine2 ? `${cleanLine1}, ${cleanLine2}` : cleanLine1;
    const billingAddressCombined = sameAsShipping
      ? `${streetAddressCombined}, ${cleanCity}, ${cleanState} ${cleanPostal}, ${cleanCountryLabel}`
      : [
          String(billing.line1 || '').trim(),
          String(billing.city || '').trim(),
          [String(billing.state || '').trim(), String(billing.postalCode || '').trim()]
            .filter(Boolean)
            .join(' '),
        ]
          .filter(Boolean)
          .join(', ');
    const cleanGovId = String(govId || '').trim().slice(0, 120);
    const sanitizedIdLast4 = (cleanGovId || String(govIdLast4 || '')).replace(/[^a-zA-Z0-9]/g, '').slice(-4);
    const warrantyIdStatus = sanitizedIdLast4
      ? `Verified - Ending in ${sanitizedIdLast4}`
      : 'Not Provided';
    const warrantyCipher = cleanGovId ? encryptWarrantyId(cleanGovId) : '';

    const commonParams = {
      amount: planCfg.amountCents,
      description: `${planCfg.name} (${planCfg.priceFormatted})`,
      receipt_email: cleanEmail,
      'shipping[name]': cleanName,
      'shipping[phone]': cleanPhone,
      'shipping[address][line1]': cleanLine1,
      'shipping[address][line2]': cleanLine2,
      'shipping[address][city]': cleanCity,
      'shipping[address][state]': cleanState,
      'shipping[address][postal_code]': cleanPostal,
      'shipping[address][country]': cleanCountry,
      'metadata[source]': 'solrevibe.com',
      'metadata[package_name]': String(planCfg.name).slice(0, 500),
      'metadata[amount_formatted]': String(planCfg.priceFormatted).slice(0, 500),
      'metadata[package_tag]': String(planCfg.packageTag).slice(0, 500),
      'metadata[full_name]': String(cleanName).slice(0, 500),
      'metadata[email]': String(cleanEmail).slice(0, 500),
      'metadata[phone]': String(cleanPhone).slice(0, 500),
      'metadata[street_address]': String(streetAddressCombined).slice(0, 500),
      'metadata[city]': String(cleanCity).slice(0, 500),
      'metadata[state]': String(cleanState).slice(0, 500),
      'metadata[postal_code]': String(cleanPostal).slice(0, 500),
      'metadata[country]': String(cleanCountryLabel).slice(0, 500),
      'metadata[warranty_id_status]': warrantyIdStatus.slice(0, 500),
      'metadata[billing_same_as_shipping]': String(Boolean(sameAsShipping)),
      'metadata[billing_address]': String(billingAddressCombined).slice(0, 500),
      ...(warrantyCipher ? { 'metadata[vc_warranty_cipher]': warrantyCipher } : {}),
    };

    const cleanPiId = String(paymentIntentId || '').trim();
    let intent = null;

    if (/^pi_[a-zA-Z0-9]+$/.test(cleanPiId)) {
      try {
        const updated = await stripeRequest('POST', `/payment_intents/${cleanPiId}`, commonParams);
        if (updated && updated.status !== 'succeeded' && updated.status !== 'canceled') {
          intent = updated;
        }
      } catch (updateErr) {
        console.warn('[create-payment-intent] Update fallback to create:', updateErr.message);
      }
    }

    if (!intent) {
      intent = await stripeRequest('POST', '/payment_intents', {
        currency: 'usd',
        'automatic_payment_methods[enabled]': 'true',
        ...commonParams,
      });
    }

    return res.status(200).json({
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amountCents: planCfg.amountCents,
      planKey: planCfg.key,
      planName: planCfg.name,
      packageName: planCfg.name,
      amountFormatted: planCfg.priceFormatted,
      packageTag: planCfg.packageTag,
    });
  } catch (err) {
    console.error('[create-payment-intent] Error:', err.message);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Unable to initialize Stripe payment.',
    });
  }
};
