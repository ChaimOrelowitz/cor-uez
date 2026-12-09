const crypto = require('crypto');

// Key-based access for /api/v1 (used by Muse). Separate from the admin's
// Supabase login: the key lives only in the UEZ_API_KEY env var on Render.
// No key configured = the whole API is off (every request gets 401).

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function apiError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function requireApiKey(req, res, next) {
  const configured = process.env.UEZ_API_KEY;
  const header = req.headers.authorization || '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  // Compare fixed-length hashes so the check takes the same time whatever
  // the presented key is.
  if (!configured || configured.length < 32 || !presented
    || !crypto.timingSafeEqual(digest(presented), digest(configured))) {
    return apiError(res, 401, 'unauthorized', 'Missing or invalid API key.');
  }
  req.apiClient = 'muse';
  next();
}

// 60 requests per rolling minute for the key. In memory is enough: the
// service runs as a single instance.
const WINDOW_MS = 60 * 1000;
const LIMIT = 60;
let hits = [];

function rateLimit(_req, res, next) {
  const now = Date.now();
  hits = hits.filter((t) => now - t < WINDOW_MS);
  if (hits.length >= LIMIT) {
    res.setHeader('Retry-After', String(Math.ceil((WINDOW_MS - (now - hits[0])) / 1000)));
    return apiError(res, 429, 'rate_limited', `Limit is ${LIMIT} requests per minute.`);
  }
  hits.push(now);
  next();
}

// One log line per API call, tagged so it's separate from web traffic.
// Never logs headers (the key) or bodies.
function accessLog(req, res, next) {
  const started = Date.now();
  res.on('finish', () => {
    console.log(`[api-v1] ${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - started}ms`);
  });
  next();
}

module.exports = { requireApiKey, rateLimit, accessLog, apiError };
