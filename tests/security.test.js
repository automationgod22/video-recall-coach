// Access rules: loopback by default, a token for other devices, no cross-site writes,
// no secrets in logs, safe static files.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { boot, removeDir } from './helpers.js';

const TOKEN = 'test-access-token-0123456789abcdef';

async function withApp(options, fn) {
  const t = await boot(options);
  try {
    await fn(t);
  } finally {
    await t.close();
    removeDir(t.dir);
  }
}

describe('access without a token (the default)', () => {
  it('answers requests addressed to this computer and refuses other host names', async () => {
    await withApp({ env: { VRC_ALLOWED_HOSTS: 'pc.example-tailnet.ts.net' } }, async (t) => {
      const local = await t.raw({ path: '/api/health', headers: { host: `127.0.0.1:${t.port}` } });
      assert.equal(local.status, 200);
      const named = await t.raw({ path: '/api/health', headers: { host: `localhost:${t.port}` } });
      assert.equal(named.status, 200);
      const rebinding = await t.raw({ path: '/api/notes', headers: { host: `attacker.example:${t.port}` } });
      assert.equal(rebinding.status, 403, 'DNS rebinding is refused');
      const proxy = await t.raw({ path: '/api/health', headers: { host: 'pc.example-tailnet.ts.net' } });
      assert.equal(proxy.status, 200, 'a host listed in VRC_ALLOWED_HOSTS is accepted (tailscale serve)');
    });
  });

  it('refuses writes from other websites and non-JSON writes', async () => {
    await withApp({ env: { VRC_ALLOWED_HOSTS: 'pc.example-tailnet.ts.net' } }, async (t) => {
      const body = JSON.stringify({ url: 'https://youtu.be/VRCdemo0001?t=1', text: 'x y z' });
      const host = `127.0.0.1:${t.port}`;
      const crossOrigin = await t.raw({ method: 'POST', path: '/api/notes', headers: { host, origin: 'https://evil.example', 'content-type': 'application/json' }, body });
      assert.equal(crossOrigin.status, 403);
      const crossSite = await t.raw({ method: 'POST', path: '/api/notes', headers: { host, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body });
      assert.equal(crossSite.status, 403);
      const form = await t.raw({ method: 'POST', path: '/api/notes', headers: { host, 'content-type': 'application/x-www-form-urlencoded' }, body: 'text=x' });
      assert.equal(form.status, 415);
      const sameOrigin = await t.raw({ method: 'POST', path: '/api/notes', headers: { host, origin: `http://${host}`, 'content-type': 'application/json' }, body });
      assert.equal(sameOrigin.status, 200);
      const viaProxy = await t.raw({ method: 'POST', path: '/api/notes', headers: { host, origin: 'https://pc.example-tailnet.ts.net', 'content-type': 'application/json' }, body });
      assert.equal(viaProxy.status, 200, 'pages served through the allowed proxy name can write');
    });
  });

  it('sends a strict content security policy and serves only public files', async () => {
    await withApp({}, async (t) => {
      const page = await t.raw({ path: '/', headers: { host: `127.0.0.1:${t.port}` } });
      assert.equal(page.status, 200);
      assert.match(page.headers['content-security-policy'], /default-src 'self'; script-src 'self'/);
      assert.equal(page.headers['x-frame-options'], 'DENY');
      for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/shared/../server.js']) {
        const r = await t.raw({ path: p, headers: { host: `127.0.0.1:${t.port}` } });
        assert.notEqual(r.status, 200, p);
      }
      const shared = await t.raw({ path: '/shared/youtube.js', headers: { host: `127.0.0.1:${t.port}` } });
      assert.equal(shared.status, 200);
    });
  });
});

describe('access with VRC_AUTH_TOKEN', () => {
  it('requires the token, as a Bearer header or the sign-in cookie', async () => {
    await withApp({ env: { VRC_AUTH_TOKEN: TOKEN } }, async (t) => {
      assert.equal((await t.call('GET', '/api/today')).status, 401);
      assert.equal((await t.call('GET', '/api/health')).status, 200, 'the health check stays open and shows no data');
      assert.equal((await t.call('GET', '/api/today', undefined, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
      assert.equal((await t.call('GET', '/api/today', undefined, { headers: { authorization: 'Bearer wrong-token-wrong-token' } })).status, 401);

      const page = await t.raw({ path: '/', headers: { host: `127.0.0.1:${t.port}`, accept: 'text/html' } });
      assert.equal(page.status, 302);
      assert.equal(page.headers.location, '/login');

      const login = await t.call('POST', '/api/login', { token: TOKEN });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie');
      assert.match(cookie, /vrc_s=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax/);
      assert.ok(!cookie.includes(TOKEN), 'the cookie is not the token itself');
      const withCookie = await t.call('GET', '/api/today', undefined, { headers: { cookie: cookie.split(';')[0] } });
      assert.equal(withCookie.status, 200);
    });
  });

  it('slows down guessing: 8 wrong tokens, then a pause', async () => {
    await withApp({ env: { VRC_AUTH_TOKEN: TOKEN } }, async (t) => {
      for (let i = 0; i < 8; i++) assert.equal((await t.call('POST', '/api/login', { token: `wrong-${i}` })).status, 401);
      assert.equal((await t.call('POST', '/api/login', { token: TOKEN })).status, 429);
    });
  });

  it('never writes the token into the log', async () => {
    await withApp({ env: { VRC_AUTH_TOKEN: TOKEN } }, async (t) => {
      await t.call('POST', '/api/login', { token: TOKEN });
      await t.call('POST', '/api/login', { token: 'nope-nope-nope' });
      await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001?t=1', text: `my token is ${TOKEN}` }, { headers: { authorization: `Bearer ${TOKEN}` } });
      const log = t.logText();
      assert.ok(log.includes('auth.login'));
      assert.ok(!log.includes(TOKEN));
    });
  });
});
