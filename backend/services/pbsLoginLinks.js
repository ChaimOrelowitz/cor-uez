// One-time PBS sign-in links. Muse asks for one through /api/v1 and opens it
// in its browser; the page it opens (routes/pbsLogin.js) posts the stored
// MyNJ login straight to my.nj.gov. A link works once, for 5 minutes.
const crypto = require('crypto');
const supabase = require('../db/supabase');
const { decryptText } = require('../utils/uezCrypto');

const TTL_MS = 5 * 60 * 1000;
const HOURLY_LIMIT = 10;
const BASE_URL = (process.env.UEZ_ACCOUNT_URL || 'https://uez.corsolutions.io').replace(/\/+$/, '');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function credentialRow(applicationId, columns) {
  const { data, error } = await supabase.from('uez_credentials')
    .select(columns).eq('application_id', applicationId).eq('provider', 'mynj').maybeSingle();
  if (error) throw error;
  return data || null;
}

// The MyNJ login ID only; the password isn't even read from the database.
async function getMyNjLoginId(applicationId) {
  const row = await credentialRow(applicationId, 'username_enc');
  return row ? decryptText(row.username_enc) : null;
}

async function getMyNjLogin(applicationId) {
  const row = await credentialRow(applicationId, 'username_enc, password_enc');
  const loginId = row && decryptText(row.username_enc);
  const password = row && decryptText(row.password_enc);
  return loginId && password ? { loginId, password } : null;
}

// Activity entries are for the admin only, never the client.
async function logActivity(applicationId, status, label, message) {
  const { error } = await supabase.from('uez_status_events').insert({
    application_id: applicationId, status, label, message, visible_to_applicant: false, created_by: null
  });
  if (error) throw error;
}

// Returns { link } or { error: 'no_mynj_credentials' | 'rate_limited' }.
async function issuePbsLoginLink(applicationId) {
  const login = await getMyNjLogin(applicationId);
  if (!login) return { error: 'no_mynj_credentials' };

  const { count, error: countError } = await supabase.from('uez_pbs_login_tokens')
    .select('id', { count: 'exact', head: true })
    .eq('application_id', applicationId)
    .gte('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  // A HEAD count can fail without an error object; never treat that as zero.
  if (countError || typeof count !== 'number') throw new Error(countError?.message || 'Could not check the PBS login link limit.');
  if (count >= HOURLY_LIMIT) return { error: 'rate_limited' };

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + TTL_MS).toISOString();
  const { error } = await supabase.from('uez_pbs_login_tokens').insert({
    application_id: applicationId, token_hash: hashToken(token), expires_at: expiresAt
  });
  if (error) throw error;
  await logActivity(applicationId, 'pbs_login_link_issued', 'PBS auto-login link issued', `For MyNJ login ${login.loginId}.`);

  return { link: { login_id: login.loginId, url: `${BASE_URL}/pbs-login/${token}`, expires_at: expiresAt } };
}

// Uses up the token and returns { loginId, password, businessName }, or null
// if it's unknown, expired or already used.
async function redeemPbsLoginToken(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const now = new Date().toISOString();
  // One conditional update, so two simultaneous opens can't both succeed.
  const { data: claimed, error } = await supabase.from('uez_pbs_login_tokens')
    .update({ used_at: now })
    .eq('token_hash', hashToken(token))
    .is('used_at', null)
    .gt('expires_at', now)
    .select('application_id')
    .maybeSingle();
  if (error) throw error;
  if (!claimed) return null;

  const { data: application, error: appError } = await supabase.from('uez_applications')
    .select('business_name_input, registered_business_name, brc_registered_name')
    .eq('id', claimed.application_id).single();
  if (appError) throw appError;
  const login = await getMyNjLogin(claimed.application_id);
  if (!login) return null;
  await logActivity(claimed.application_id, 'pbs_login_link_used', 'PBS auto-login link used', `Signing in as ${login.loginId}.`);

  return {
    ...login,
    businessName: application.registered_business_name || application.brc_registered_name || application.business_name_input || 'this business'
  };
}

module.exports = { issuePbsLoginLink, redeemPbsLoginToken, getMyNjLoginId, HOURLY_LIMIT };
