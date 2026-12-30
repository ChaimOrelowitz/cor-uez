// GET /pbs-login/<token> - the browser page behind a one-time PBS sign-in
// link. Reached through uez.corsolutions.io (rewrite in vercel.json). The
// token is the only credential; the Muse API key is neither needed nor read.
const crypto = require('crypto');
const express = require('express');
const { redeemPbsLoginToken } = require('../services/pbsLoginLinks');
const { renderPbsLoginPage, renderPbsLoginErrorPage, pbsLoginHeaders } = require('../utils/pbsLoginPage');

const router = express.Router();

// Express answers HEAD with the GET handler, which would let a link checker
// use up the token without anyone opening the page.
router.head('/:token', (_req, res) => res.set({ Allow: 'GET', 'Cache-Control': 'no-store' }).status(405).end());

router.get('/:token', async (req, res) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set(pbsLoginHeaders(nonce)).type('html');
  try {
    const login = await redeemPbsLoginToken(req.params.token);
    if (!login) return res.status(410).send(renderPbsLoginErrorPage(nonce));
    return res.send(renderPbsLoginPage({ ...login, nonce }));
  } catch (err) {
    console.error('[pbs-login] error:', err.message);
    return res.status(500).send(renderPbsLoginErrorPage(nonce));
  }
});

module.exports = router;
