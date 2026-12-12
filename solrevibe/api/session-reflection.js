const { setSecurityCorsHeaders, parseJsonBody, isVisualChallengeEnabled, guardSubmission } = require('./_security');

module.exports = async function handler(req, res) {
  setSecurityCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Please use POST.' });
  }

  try {
    const body = parseJsonBody(req);

    const guard = await guardSubmission(req, res, body, {
      formType: 'session_reflection',
      requireName: false,
      requireEmail: false,
      requirePhone: false,
      allowRepeat: true,
      requireHumanTiming: Boolean(body._security),
      requireVisualChallenge: false,
      skipProviderCaptcha: true,
      maxPerTenMin: 12,
      maxPerHour: 40,
      captchaOptionalWhenUnconfigured: true,
    });

    if (!guard.ok) {
      return res.status(guard.status).json({
        ok: false,
        code: guard.code,
        error: guard.error || 'Submission blocked by security check.',
        visualChallenge: guard.visualChallenge || undefined,
      });
    }

    const stage = String(body.stage || 'final').trim().toLowerCase();
    const openingNumber = Number(body.openingNumber);
    const hasEndingNumber = body.endingNumber !== undefined && body.endingNumber !== null && body.endingNumber !== '';
    const endingNumber = hasEndingNumber ? Number(body.endingNumber) : null;

    if (!Number.isInteger(openingNumber) || openingNumber < 1 || openingNumber > 10) {
      return res.status(400).json({ error: 'Opening number must be an integer from 1 to 10.' });
    }
    if (stage !== 'opening') {
      if (!Number.isInteger(endingNumber) || endingNumber < 1 || endingNumber > 10) {
        return res.status(400).json({ error: 'Opening and ending numbers must be integers from 1 to 10.' });
      }
    } else if (hasEndingNumber && (!Number.isInteger(endingNumber) || endingNumber < 1 || endingNumber > 10)) {
      return res.status(400).json({ error: 'Ending number must be an integer from 1 to 10 when provided.' });
    }

    const rawNps = body.npsScore;
    let npsScore = null;
    if (rawNps !== undefined && rawNps !== null && rawNps !== '') {
      const parsedNps = Number(rawNps);
      if (!Number.isInteger(parsedNps) || parsedNps < 0 || parsedNps > 10) {
        return res.status(400).json({ error: 'NPS score must be an integer from 0 to 10.' });
      }
      npsScore = parsedNps;
    }
    const npsBucket =
      npsScore === null
        ? ''
        : npsScore <= 6
          ? 'detractor'
          : npsScore <= 8
            ? 'passive'
            : 'promoter';

    const effectiveEnding = endingNumber !== null ? endingNumber : openingNumber;
    const payload = {
      formType: String(body.formType || 'thought_loop_clearing_reflection'),
      stage,
      series: String(body.series || '').slice(0, 60),
      polarity: String(body.polarity || '').slice(0, 40),
      submittedAt: String(body.submittedAt || new Date().toISOString()),
      videoId: body.videoId ?? 2,
      vimeoId: String(body.vimeoId || '1239524014'),
      videoTitle: String(body.videoTitle || 'TAG 1 - Thought Loop Clearing'),
      stationLocation: String(body.stationLocation || '').slice(0, 200),
      openingNumber,
      endingNumber: endingNumber !== null ? endingNumber : '',
      scaleMax: Number(body.scaleMax) === 4 ? 4 : 10,
      pointDrop: endingNumber !== null ? openingNumber - effectiveEnding : 0,
      pointShift:
        body.pointShift !== undefined && body.pointShift !== null
          ? Number(body.pointShift)
          : endingNumber !== null
            ? effectiveEnding - openingNumber
            : 0,
      distance: endingNumber !== null ? Math.abs(effectiveEnding - openingNumber) : 0,
      encouragerTitle: String(body.encouragerTitle || '').slice(0, 240),
      npsScore: npsScore !== null ? npsScore : '',
      npsBucket: String(body.npsBucket || npsBucket).slice(0, 40),
      experienceDescription: String(body.experienceDescription || body.reflectionText || body.loopAppearance || '').slice(0, 4000),
      loopAppearance: String(body.loopAppearance || body.experienceDescription || body.reflectionText || '').slice(0, 4000),
      bodyLocation: String(body.bodyLocation || '').slice(0, 2000),
      userAgent: (req.headers && req.headers['user-agent']) || '',
    };

    if (stage === 'opening') {
      return res.status(200).json({
        ok: true,
        stage: 'opening',
        forwardedToSheets: false,
        forwardedToWebhook: false,
      });
    }

    const sheetsUrl = process.env.TLC_GOOGLE_SHEETS_WEBAPP_URL || '';
    const webhookUrl = process.env.TLC_WEBHOOK_URL || '';

    let forwardedToSheets = false;
    let forwardedToWebhook = false;

    const tasks = [];
    if (sheetsUrl) {
      tasks.push(
        fetch(sheetsUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(payload),
          redirect: 'follow',
        }).then(async (r) => {
          const ct = String((r.headers && r.headers.get('content-type')) || '');
          const text = await r.text().catch(() => '');
          forwardedToSheets = r.ok && ct.includes('application/json') && !text.includes('"ok":false');
        }).catch(() => {})
      );
    }
    if (webhookUrl) {
      tasks.push(
        fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => {
          forwardedToWebhook = Boolean(r && r.ok);
        }).catch(() => {})
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }

    return res.status(200).json({
      ok: true,
      forwardedToSheets,
      forwardedToWebhook,
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Failed to process reflection submission.',
    });
  }
};
