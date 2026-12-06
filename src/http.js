// The web server: routing, JSON, static files, and the access rules.
//
// Access rules in one place:
//   - No VRC_AUTH_TOKEN (the default): the server only listens on this computer, and
//     only answers requests addressed to a local name (127.0.0.1, localhost,
//     host.docker.internal or a name listed in VRC_ALLOWED_HOSTS). That blocks other
//     websites from reaching the app through the browser (DNS rebinding).
//   - VRC_AUTH_TOKEN set: every request needs the token, either as
//     "Authorization: Bearer <token>" (n8n, scripts) or as the sign-in cookie (browser).
//   - Requests that change something must be JSON and must come from the app's own
//     pages, never from another website (CSRF).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { isLoopbackHost } from './config.js';
import { safeEqual } from './textnorm.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const COOKIE_NAME = 'vrc_s';
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 3600;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// What the sign-in page itself needs, plus the liveness check. Nothing here shows data.
const PUBLIC_PATHS = new Set(['/login', '/login.js', '/styles.css', '/favicon.svg', '/api/health', '/api/login']);

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

/** A handler may return this to set the status or extra headers. A plain object means "200 JSON". */
export class Reply {
  constructor(status, body, headers = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

function compileRoute([method, pattern, handler]) {
  const keys = [];
  const source = pattern
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { method, regex: new RegExp(`^${source}$`), keys, handler, pattern };
}

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  const colon = h.lastIndexOf(':');
  return colon > 0 ? h.slice(0, colon) : h;
}

function isLoopbackAddress(address) {
  const a = String(address || '').toLowerCase();
  return a === '::1' || /^127\./.test(a) || /^::ffff:127\./.test(a);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new HttpError(413, 'too_large', 'That is too much text for one request (limit 2 MB).'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export function createHttpServer(app, routes) {
  const { config, log } = app;
  const publicDir = path.join(config.rootDir, 'public');
  const sharedDir = path.join(config.rootDir, 'src', 'shared');
  const compiled = routes.map(compileRoute);
  const sessionValue = config.authToken ? crypto.createHmac('sha256', config.authToken).update('vrc-session-v1').digest('hex') : null;
  const allowedHosts = new Set(['host.docker.internal', ...config.allowedHosts]);
  const loginFailures = new Map();

  function send(res, status, headers, body) {
    res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
    res.end(body);
  }

  function sendJson(res, status, data, headers = {}) {
    send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }, JSON.stringify(data));
  }

  function sendError(res, status, code, message, extra = {}) {
    sendJson(res, status, { error: { code, message, ...extra } });
  }

  function isAuthed(req) {
    if (!config.authToken) return true;
    const header = String(req.headers.authorization || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(header);
    if (bearer && safeEqual(bearer[1].trim(), config.authToken)) return true;
    const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
    return Boolean(cookie && safeEqual(cookie, sessionValue));
  }

  function cookieHeader(req, value, maxAge) {
    const secure = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ? '; Secure' : '';
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  async function handleLogin(req, res) {
    if (!config.authToken) return sendJson(res, 200, { ok: true, auth_required: false });
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const record = loginFailures.get(ip);
    if (record && record.resetAt > now && record.count >= LOGIN_MAX_FAILURES) {
      return sendError(res, 429, 'too_many_attempts', 'Too many wrong tokens. Wait ten minutes and try again.');
    }
    let token = '';
    try {
      const parsed = JSON.parse((await readBody(req)) || '{}');
      token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    } catch {
      token = '';
    }
    if (!token || !safeEqual(token, config.authToken)) {
      const next = record && record.resetAt > now ? record : { count: 0, resetAt: now + LOGIN_WINDOW_MS };
      next.count += 1;
      loginFailures.set(ip, next);
      log.warn('auth.login_failed', { from: ip, failures: next.count });
      return sendError(res, 401, 'wrong_token', 'That token is not correct.');
    }
    loginFailures.delete(ip);
    log.info('auth.login', { from: ip });
    return sendJson(res, 200, { ok: true, auth_required: true }, { 'set-cookie': cookieHeader(req, sessionValue, COOKIE_MAX_AGE_SECONDS) });
  }

  function serveStatic(req, res, pathname) {
    let file;
    if (pathname === '/') file = path.join(publicDir, 'index.html');
    else if (pathname === '/login') file = path.join(publicDir, 'login.html');
    else if (pathname.startsWith('/shared/')) {
      const name = pathname.slice('/shared/'.length);
      if (!/^[a-z-]+\.js$/.test(name)) return false;
      file = path.join(sharedDir, name);
    } else {
      let decoded;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return false;
      }
      if (decoded.includes('\0') || decoded.includes('\\')) return false;
      file = path.normalize(path.join(publicDir, decoded));
      if (!file.startsWith(publicDir + path.sep)) return false;
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    const etag = `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`;
    const headers = {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      etag,
    };
    if (req.headers['if-none-match'] === etag) {
      send(res, 304, headers);
      return true;
    }
    send(res, 200, headers, fs.readFileSync(file));
    return true;
  }

  // Pages may also be served through a proxy on this computer (for example `tailscale serve`),
  // which can forward the request with a different Host header. Its own address counts as ours.
  const ownOriginHosts = new Set([...config.allowedHosts]);
  if (config.publicBaseUrl) {
    try {
      ownOriginHosts.add(new URL(config.publicBaseUrl).hostname.toLowerCase());
    } catch {
      // An unusable public address is reported elsewhere.
    }
  }

  /** A reason when a state-changing request did not come from one of the app's own pages. */
  function crossSiteProblem(req) {
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site === 'cross-site') return 'This request came from another website.';
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originUrl = null;
      try {
        originUrl = new URL(origin);
      } catch {
        originUrl = null;
      }
      const sameHost = originUrl && originUrl.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
      const ownProxy = originUrl && ownOriginHosts.has(originUrl.hostname.toLowerCase());
      if (!sameHost && !ownProxy) return 'This request came from another website.';
    }
    return null;
  }

  async function handle(req, res) {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, 'http://local');
    } catch {
      return sendError(res, 400, 'bad_request', 'That address is not valid.');
    }
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const isApi = pathname.startsWith('/api/');

    if (!config.authToken) {
      const hostname = hostnameOf(req.headers.host);
      if (!isLoopbackAddress(req.socket.remoteAddress) || !(isLoopbackHost(hostname) || allowedHosts.has(hostname))) {
        return send(
          res,
          403,
          { 'content-type': 'text/plain; charset=utf-8' },
          'Video Recall Coach only answers on this computer. Open http://127.0.0.1 with the app port, ' +
            'or set VRC_AUTH_TOKEN and VRC_HOST in .env to allow other devices (see README, "Phone access").',
        );
      }
    }

    const unsafe = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    if (unsafe) {
      const problem = crossSiteProblem(req);
      if (problem) return sendError(res, 403, 'cross_site', problem);
      const type = String(req.headers['content-type'] || '').toLowerCase();
      if (method !== 'DELETE' && !type.startsWith('application/json')) {
        return sendError(res, 415, 'json_required', 'Send JSON (Content-Type: application/json).');
      }
    }

    if (pathname === '/api/login' && method === 'POST') return handleLogin(req, res);
    if (pathname === '/api/logout' && method === 'POST') {
      return sendJson(res, 200, { ok: true }, { 'set-cookie': cookieHeader(req, 'x', 0) });
    }

    if (!PUBLIC_PATHS.has(pathname) && !isAuthed(req)) {
      if (isApi) return sendError(res, 401, 'auth_required', 'Sign in first.');
      if (method === 'GET' && String(req.headers.accept || '').includes('text/html')) return send(res, 302, { location: '/login' });
      return send(res, 401, { 'content-type': 'text/plain; charset=utf-8' }, 'Sign in first.');
    }
    if (pathname === '/login' && method === 'GET' && (!config.authToken || isAuthed(req))) return send(res, 302, { location: '/' });

    if (isApi) {
      let matched = null;
      let pathKnown = false;
      for (const route of compiled) {
        const m = route.regex.exec(pathname);
        if (!m) continue;
        pathKnown = true;
        if (route.method !== method) continue;
        matched = { route, params: Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(m[i + 1])])) };
        break;
      }
      if (!matched) {
        return pathKnown ? sendError(res, 405, 'method_not_allowed', `${method} is not supported here.`) : sendError(res, 404, 'not_found', 'There is nothing at this address.');
      }
      try {
        let body = null;
        if (unsafe) {
          const raw = await readBody(req);
          if (raw.trim()) {
            try {
              body = JSON.parse(raw);
            } catch {
              throw new HttpError(400, 'invalid_json', 'The request body is not valid JSON.');
            }
            if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_json', 'The request body must be a JSON object.');
          } else {
            body = {};
          }
        }
        const result = await matched.route.handler({ app, req, res, params: matched.params, query: url.searchParams, body });
        if (result instanceof Reply) sendJson(res, result.status, result.body, result.headers);
        else sendJson(res, 200, result === undefined ? { ok: true } : result);
        if (unsafe) log.info('http', { method, path: pathname, status: result instanceof Reply ? result.status : 200, ms: Date.now() - started });
      } catch (err) {
        if (err instanceof HttpError) {
          sendError(res, err.status, err.code, err.message, err.extra);
          if (unsafe) log.info('http', { method, path: pathname, status: err.status, code: err.code, ms: Date.now() - started });
        } else {
          log.error('http.crashed', { method, path: pathname, error: err && err.stack ? err.stack : String(err) });
          if (!res.headersSent) sendError(res, 500, 'internal_error', 'Something went wrong inside the app. The details are in logs/vrc.log.');
        }
      }
      return undefined;
    }

    if (method !== 'GET') return send(res, 405, { 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed.');
    if (serveStatic(req, res, pathname)) return undefined;
    return send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'Not found.');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error('http.crashed', { path: req.url, error: err && err.stack ? err.stack : String(err) });
      if (!res.headersSent) sendError(res, 500, 'internal_error', 'Something went wrong inside the app.');
      else res.end();
    });
  });
  return server;
}

/** Starts listening. Resolves with the port that was actually bound (useful when port is 0). */
export function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });
}

export function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}
