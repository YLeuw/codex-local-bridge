import http from 'node:http';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { createSessionCodec } from './browser-session.mjs';
import { installLiveSocket } from './live-socket.mjs';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';
import { validateInput } from './input-security.mjs';
import { imageLimit } from './uploads.mjs';
import { assets, buildId, staticAsset } from './assets.mjs';

// The production boundary is shared by the app and isolated real-network tests.
export function createBrowserBoundary({
  config,
  accessToken,
  allowedHosts,
  available = () => true,
  now = Date.now,
  sessionSeconds = 365 * 86400
}) {
  if (
    typeof accessToken !== 'string' ||
    accessToken.length < 24 ||
    accessToken.length > 512 ||
    /\s/.test(accessToken)
  )
    throw Error(
      'Valid existing browser credentials are required. Repair credentials before starting Bridge.'
    );
  const cookieName = 'codex_bridge';
  const sessionCodec = createSessionCodec(accessToken, { sessionSeconds, now });
  function equal(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aa = Buffer.from(a),
      bb = Buffer.from(b);
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
  }
  function requestCookie(req) {
    return req.headers.cookie
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1);
  }
  function setSession(req, res, { renew = false } = {}) {
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${sessionCodec.newCookie({ previous: requestCookie(req), renew })}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionSeconds}${origin(req).startsWith('https:') ? '; Secure' : ''}`
    );
  }
  const validCookie = (value) => sessionCodec.validCookie(value);
  function loopback(req) {
    return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  }
  function origin(req) {
    if (
      loopback(req) &&
      config.publicOrigin &&
      (req.headers.origin === config.publicOrigin ||
        req.headers.host === new URL(config.publicOrigin).host ||
        req.headers['x-forwarded-proto'] === 'https')
    )
      return config.publicOrigin;
    return `${loopback(req) && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;
  }
  function authorized(req) {
    if (!available()) return null;
    if (equal(req.headers.authorization, `Bearer ${accessToken}`)) return 'bearer';
    const value = requestCookie(req);
    return validCookie(value) ? 'cookie' : null;
  }
  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  }
  async function body(req) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
      throw new HttpError(415, 'Use application/json.');
    let size = 0,
      chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 220000) throw new HttpError(413, 'Request is too large.');
      chunks.push(chunk);
    }
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString());
      return validateInput(b);
    } catch {
      throw new HttpError(400, 'Invalid JSON body.');
    }
  }
  function checkOrigin(req) {
    let host;
    try {
      host = new URL(`http://${req.headers.host}`).hostname.toLowerCase();
    } catch {
      throw new HttpError(400, 'Invalid host.');
    }
    if (!allowedHosts.has(host))
      throw new HttpError(403, 'Host is not configured for this bridge.');
    if (req.headers.origin && req.headers.origin !== origin(req))
      throw new HttpError(403, 'Cross-origin requests are not allowed.');
  }

  return {
    cookieName,
    sessionSeconds,
    sessionCodec,
    equal,
    requestCookie,
    setSession,
    loopback,
    origin,
    authorized,
    json,
    body,
    checkOrigin,
    available
  };
}

export function createBridgeServer({
  config,
  accessToken,
  boundary,
  installationRoot,
  restoreBlocked = false,
  refreshPublicConfig = () => {},
  requireBackend = () => {},
  readImage,
  dispatch,
  localInstallation,
  clients,
  threadStreams,
  streamId,
  nextRevision,
  now = Date.now
}) {
  const {
    cookieName,
    sessionSeconds,
    equal,
    requestCookie,
    setSession,
    loopback,
    origin,
    authorized,
    json,
    body,
    checkOrigin,
    available
  } = boundary;
  const attempts = new Map();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    try {
      refreshPublicConfig();
      checkOrigin(req);
      if (origin(req).startsWith('https://'))
        res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      const socketOrigin = new URL(origin(req)).origin.replace(/^http/, 'ws');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ${socketOrigin}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
      );
      const url = new URL(req.url, origin(req));
      // Separate local lifecycle authority from browser credentials. Tailscale
      // arrives through loopback too, so checking the socket alone is unsafe.
      if (url.pathname.startsWith('/api/local-install/')) {
        if (!localInstallation)
          throw new HttpError(404, 'Local installation control is unavailable.');
        if (
          !loopback(req) ||
          !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
          req.headers.origin !== undefined ||
          Object.keys(req.headers).some(
            (key) => key.startsWith('x-forwarded-') || key === 'forwarded'
          ) ||
          typeof localInstallation.token !== 'string' ||
          localInstallation.token.length < 24 ||
          !equal(req.headers.authorization, 'Bearer ' + localInstallation.token)
        )
          throw new HttpError(403, 'Local installation control requires its owned host.');
        if (url.pathname === '/api/local-install/health' && req.method === 'GET')
          return json(res, 200, await localInstallation.health());
        if (
          url.pathname === '/api/local-install/drain/status' &&
          req.method === 'GET' &&
          typeof localInstallation.drainStatus === 'function'
        )
          return json(res, 200, await localInstallation.drainStatus());
        if (
          req.method === 'POST' &&
          ['/api/local-install/drain/acquire', '/api/local-install/drain/release'].includes(
            url.pathname
          )
        ) {
          const method = url.pathname.endsWith('/acquire') ? 'acquireDrain' : 'releaseDrain';
          if (typeof localInstallation[method] !== 'function')
            throw new HttpError(404, 'Reversible writer control is unavailable.');
          const value = await body(req);
          if (
            !value ||
            typeof value.barrierId !== 'string' ||
            value.barrierId.length !== 36 ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.barrierId)
          )
            throw new HttpError(400, 'An opaque writer barrier identity is required.');
          return json(res, 200, await localInstallation[method](value.barrierId));
        }
        if (url.pathname === '/api/local-install/quiesce' && req.method === 'POST') {
          const result = await localInstallation.quiesce();
          res.once('finish', () => setImmediate(() => localInstallation.onQuiesced()));
          return json(res, 200, result);
        }
        throw new HttpError(404, 'Unknown local lifecycle operation.');
      }
      if (url.pathname.startsWith('/api/') && !available())
        throw new HttpError(
          503,
          'Phone access is disabled on this PC. Use the local app to re-pair.',
          'phone_access_disabled'
        );
      if (restoreBlocked && url.pathname.startsWith('/api/') && url.pathname !== '/api/status')
        throw new HttpError(
          503,
          'Restored state requires delivery reconciliation. Data and agent controls are disabled.',
          'restore_review_required'
        );
      if (url.pathname === '/healthz' && req.method === 'GET') {
        const installation = crypto
          .createHash('sha256')
          .update(installationRoot.toLowerCase())
          .digest('hex')
          .slice(0, 16);
        const health = { ok: true, app: 'codex_local_bridge', buildId, installation };
        // The local supervisor keeps this response open. A closed socket wakes
        // recovery immediately; a stalled event loop stops its liveness beats.
        if (
          req.headers.accept === 'application/x-ndjson' &&
          loopback(req) &&
          ['127.0.0.1', '[::1]'].includes(url.hostname) &&
          !req.headers['x-forwarded-proto']
        ) {
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson',
            'X-Bridge-Installation': installation
          });
          res.write(JSON.stringify(health) + '\n');
          const heartbeat = setInterval(() => res.write('\n'), 6000);
          heartbeat.unref();
          res.once('close', () => clearInterval(heartbeat));
          return;
        }
        return json(res, 200, health);
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const key = req.socket.remoteAddress;
        let a = attempts.get(key);
        if (!a || a.until < now()) {
          if (attempts.size > 200) attempts.clear();
          attempts.set(key, (a = { count: 0, until: now() + 60000 }));
        }
        if (++a.count > 10) throw new HttpError(429, 'Too many attempts. Wait one minute.');
        const b = await body(req);
        if (!equal(b.token, accessToken)) throw new HttpError(401, 'Invalid access code.');
        setSession(req, res);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && assets[url.pathname]) {
        const [file, type] = assets[url.pathname];
        const version = url.searchParams.get('v') || buildId;
        const content = staticAsset(url.pathname, file === 'sw.js' ? buildId : version);
        if (!content)
          throw new HttpError(
            404,
            'This app build is unavailable. Refresh to load the latest version.'
          );
        res.setHeader('X-Bridge-Build', file === 'sw.js' ? buildId : version);
        res.setHeader(
          'Cache-Control',
          url.searchParams.has('v') && file !== 'sw.js'
            ? 'public, max-age=31536000, immutable'
            : 'no-cache, max-age=0, must-revalidate'
        );
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
        return res.end(content);
      }
      const auth = authorized(req);
      if (!auth) throw new HttpError(401, 'Connect using your bridge access code.');
      if (
        auth === 'cookie' &&
        url.pathname !== '/api/logout' &&
        Number(requestCookie(req).split('.')[0]) < now() + (sessionSeconds - 86400) * 1000
      )
        setSession(req, res, { renew: true });
      if (req.method !== 'GET' && auth === 'cookie' && req.headers.origin !== origin(req))
        throw new HttpError(403, 'An origin header is required.');
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/connect' && req.method === 'GET') {
        const link = config.publicOrigin ? `${config.publicOrigin}/#token=${accessToken}` : null;
        return json(res, 200, {
          configured: Boolean(link),
          url: link,
          qr: link
            ? await QRCode.toDataURL(link, { width: 320, margin: 2, errorCorrectionLevel: 'M' })
            : null
        });
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        const threadId = url.searchParams.get('threadId');
        if (threadId) checkId(threadId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write('retry: 1000\n\n');
        const client = {
          threadId,
          close: () => res.end(),
          send: (event) => {
            if (!authorized(req)) return res.end();
            if (res.destroyed || res.writableEnded) return;
            if (res.writableLength > 1024 * 1024) {
              res.end();
              return;
            }
            res.write(`data: ${JSON.stringify({ ...event, streamId })}\n\n`);
          }
        };
        clients.add(client);
        client.send({
          method: 'bridge/streamConnected',
          revision: nextRevision(),
          params: { threadId }
        });
        const unsubscribe = threadId ? threadStreams.subscribe(threadId, client.send) : null;
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
        res.on('close', () => {
          unsubscribe?.();
          clearInterval(heartbeat);
          clients.delete(client);
        });
        return;
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > imageLimit) throw new HttpError(413, 'Choose an image up to 16 MB.');
          chunks.push(chunk);
        }
        return json(
          res,
          200,
          await dispatch(req, 'POST', url, () => ({ mime: req.headers['content-type'] || '' }), {
            binary: Buffer.concat(chunks)
          })
        );
      }
      const media = /^\/api\/threads\/([\w-]+)\/media\/([\w-]+)\/(\d+)$/.exec(url.pathname);
      if (media && req.method === 'GET') {
        requireBackend();
        const { bytes, mime } = await readImage(media[1], media[2], Number(media[3]));
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': bytes.length });
        return res.end(bytes);
      }
      return json(res, 200, await dispatch(req, req.method, url, () => body(req)));
    } catch (e) {
      if (!res.headersSent)
        json(res, e.status || 502, {
          error: e.message,
          code: e.code || 'backend_error',
          ...(e.threadId ? { threadId: e.threadId } : {})
        });
      else res.end();
    }
  });

  installLiveSocket(server, {
    localUpgradePaths: ['/api/owner', '/api/editor-host'],
    validate(req) {
      if (!available())
        throw new HttpError(503, 'Phone access is disabled on this PC.', 'phone_access_disabled');
      if (restoreBlocked)
        throw new HttpError(
          503,
          'Restored state requires delivery reconciliation.',
          'restore_review_required'
        );
      refreshPublicConfig();
      checkOrigin(req);
      if (!req.headers.origin || req.headers.origin !== origin(req))
        throw new HttpError(403, 'Origin required.');
      const local = ['127.0.0.1', '[::1]', 'localhost'].includes(
        new URL(req.headers.origin).hostname
      );
      if (
        !loopback(req) ||
        (!local &&
          (req.headers.origin !== config.publicOrigin ||
            !req.headers.origin.startsWith('https://')))
      )
        throw new HttpError(403, 'Use the private HTTPS address.');
    },
    authorized,
    clients,
    threadStreams,
    streamId,
    dispatch
  });

  server.requestTimeout = 45000;
  return server;
}
