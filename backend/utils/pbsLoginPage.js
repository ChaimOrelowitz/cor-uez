// HTML for the one-time PBS sign-in page (routes/pbsLogin.js). Pure functions,
// no database or network, so they can be tested on their own.

// The same request myNJ's own login form sends when it's opened from the COR
// extension's "Open PBS" address: IDToken1, IDToken2 and goto, posted to
// /aui/Login (checked against the live page, Dec 2026).
const PBS_LOGIN_ACTION = 'https://my.nj.gov/aui/Login';
const PBS_LOGIN_GOTO = 'https://www-njlib.nj.gov/NJ_PREMIER_EBIZ/OEGController?actionToPerform=login';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const STYLE = 'body{font:16px/1.5 system-ui,-apple-system,sans-serif;color:#17203a;max-width:480px;margin:15vh auto;padding:0 20px}'
  + 'button{font:inherit;padding:10px 18px;border:0;border-radius:8px;background:#17203a;color:#fff;cursor:pointer}';

function page(title, body, nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title>
<style nonce="${nonce}">${STYLE}</style></head><body>
${body}
</body></html>`;
}

function renderPbsLoginPage({ loginId, password, businessName, nonce }) {
  // The password field is removed right after submit() has read it, so it
  // doesn't sit in the page while myNJ is loading.
  return page('Signing in to PBS', `<p>Signing in to PBS as <strong>${escapeHtml(loginId)}</strong> for <strong>${escapeHtml(businessName)}</strong>…</p>
<form id="login" method="post" action="${escapeHtml(PBS_LOGIN_ACTION)}" autocomplete="off">
<input type="hidden" name="IDToken1" value="${escapeHtml(loginId)}">
<input type="hidden" name="IDToken2" value="${escapeHtml(password)}">
<input type="hidden" name="goto" value="${escapeHtml(PBS_LOGIN_GOTO)}">
<button type="submit">Continue to PBS</button>
</form>
<script nonce="${nonce}">
var form = document.getElementById('login');
form.submit();
form.elements.IDToken2.remove();
form.querySelector('button').remove();
document.currentScript.remove();
</script>`, nonce);
}

function renderPbsLoginErrorPage(nonce) {
  return page('Link not valid', '<h1>This link is not valid</h1><p>It may have expired or already been used. Request a new one and try again.</p>', nonce);
}

function pbsLoginHeaders(nonce) {
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    // Browsers also apply form-action to the redirects after the POST, so it
    // has to cover PBS (www-njlib.nj.gov), not just my.nj.gov.
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action https://*.nj.gov https://*.state.nj.us; base-uri 'none'; frame-ancestors 'none'`,
  };
}

module.exports = { PBS_LOGIN_ACTION, PBS_LOGIN_GOTO, renderPbsLoginPage, renderPbsLoginErrorPage, pbsLoginHeaders };
