require('dotenv').config();
const express = require('express');
const cors = require('cors');
const uezRoutes = require('./routes/uez');
const uezAccountsRoutes = require('./routes/uezAccounts');
const uezAnalyticsRoutes = require('./routes/uezAnalytics');
const uezDavRoutes = require('./routes/uezDav');
const davBridgeRoutes = require('./routes/davBridge');
const uezJotformRoutes = require('./routes/uezJotform');
const uezJotformTestRoutes = require('./routes/uezJotformTest');
const apiV1Routes = require('./routes/apiV1');
const pbsLoginRoutes = require('./routes/pbsLogin');
const { syncLdcApprovals } = require('./services/ldcApprovals');
const { syncGmail } = require('./services/gmail');

const app = express();
const allowedOrigins = [
  process.env.UEZ_FRONTEND_URL,
  'https://uez.corsolutions.io',
  'http://localhost:5173',
  'http://127.0.0.1:5173'
].filter(Boolean);

// Proven CardDAV shape used by the working DSC contacts setup.
// The Cloudflare Worker sends OPTIONS/PROPFIND/REPORT here as signed POSTs,
// because Render's edge blocks those DAV verbs before Express sees them.
app.use('/internal/dav-bridge', davBridgeRoutes);

// JotForm can't send a user JWT, so this is verified by a shared-secret
// token in the URL instead (see uezJotform.js) - mounted here, before the
// global JSON body parser below, so its own multer parser owns the request
// (JotForm webhooks POST multipart/form-data), same reasoning as dav-bridge.
app.use('/api/uez/jotform-webhook', uezJotformRoutes);

// Direct CardDAV discovery/collection routes. No redirects: authenticated
// CardDAV clients can handle redirects poorly. Keep /dav as a legacy browser
// health alias, but the iPhone/Worker uses /carddav.
app.use('/.well-known/carddav', uezDavRoutes);
app.use('/carddav', uezDavRoutes);
app.use('/dav', uezDavRoutes);
app.options('/', uezDavRoutes);
app.propfind('/', uezDavRoutes);

// One-time PBS sign-in page, opened directly in a browser.
app.use('/pbs-login', pbsLoginRoutes);

app.use(cors({
  origin(origin, callback) {
    if (
      !origin ||
      allowedOrigins.includes(origin) ||
      /\.vercel\.app$/.test(origin) ||
      /^chrome-extension:\/\//.test(origin)
    ) {
      return callback(null, true);
    }
    return callback(new Error('Origin not allowed by CORS'));
  }
}));

app.use(express.json({ limit: '5mb' }));

app.get('/health', (_req, res) => res.json({
  ok: true,
  service: 'cor-uez-api',
  build: 'chrome-extension-v2'
}));
// Key-based API for Muse (UEZ_API_KEY): read cases, upload documents.
app.use('/api/v1', apiV1Routes);
app.use('/api/uez/analytics', uezAnalyticsRoutes);
app.use('/api/uez', uezAccountsRoutes);
app.use('/api/uez', uezJotformTestRoutes);
app.use('/api/uez', uezRoutes);

const port = process.env.PORT || 4000;
app.listen(port, () => console.log(`COR UEZ API listening on ${port}`));

// Record LDC board approvals (fee becomes non-refundable) from the LDC's
// Airtable: once shortly after boot, then every 30 minutes.
setTimeout(() => syncLdcApprovals({ force: true }), 15 * 1000);
setInterval(() => syncLdcApprovals(), 30 * 60 * 1000);
// Gmail: pull new client email every 2 minutes (first run also backfills history).
setTimeout(() => syncGmail({ force: true }), 20 * 1000);
setInterval(() => syncGmail(), 2 * 60 * 1000);
