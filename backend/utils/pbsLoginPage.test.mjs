import { describe, it, expect } from 'vitest';
import pageModule from './pbsLoginPage.js';

const { PBS_LOGIN_ACTION, PBS_LOGIN_GOTO, renderPbsLoginPage, renderPbsLoginErrorPage, pbsLoginHeaders } = pageModule;
const html = renderPbsLoginPage({ loginId: 'DEMO1234', password: `a"b<c>&'^`, businessName: '<b>Shop & Co</b>', nonce: 'n1' });

describe('PBS one-time login page', () => {
  it('posts the myNJ fields to the PBS login address', () => {
    expect(html).toContain('method="post"');
    expect(html).toContain(`action="${PBS_LOGIN_ACTION}"`);
    expect(html).toContain('name="IDToken1" value="DEMO1234"');
    expect(html).toContain(`name="goto" value="${PBS_LOGIN_GOTO}"`);
  });

  it('escapes the business name and password, and shows the password only in its field', () => {
    expect(html).toContain('&lt;b&gt;Shop &amp; Co&lt;/b&gt;');
    expect(html).toContain('name="IDToken2" value="a&quot;b&lt;c&gt;&amp;&#039;^"');
    expect(html.match(/a&quot;b/g)).toHaveLength(1);
  });

  it('gives nothing away on the error page', () => {
    expect(renderPbsLoginErrorPage('n1')).not.toMatch(/IDToken|DEMO|<form/);
  });

  it('forbids caching and referrers', () => {
    const headers = pbsLoginHeaders('n1');
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
  });
});
