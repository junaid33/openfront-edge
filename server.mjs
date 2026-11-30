import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
function clean(headers) {
  const blocked = new Set([...hop, ...(headers.connection || '').toLowerCase().split(',').map(x => x.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !blocked.has(key.toLowerCase())));
}
export function loadRoutes(env = process.env) {
  const raw = JSON.parse(env.EDGE_HOST_MAP || readFileSync(env.EDGE_HOST_MAP_FILE || new URL('./hosts.json', import.meta.url), 'utf8'));
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || !Object.keys(raw).length) throw new Error('Host map must be a nonempty object');
  return new Map(Object.entries(raw).map(([host, value]) => {
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(host)) throw new Error(`Invalid host: ${host}`);
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`Invalid upstream for ${host}`);
    return [host, url];
  }));
}
// One JSON line per notable event (wake, unknown host, upstream 5xx or failure). Normal traffic is not logged.
const defaultLog = event => console.log(JSON.stringify({ t: new Date().toISOString(), ...event }));
export function createEdge({ routes = loadRoutes(), probeTimeout = 5000, headerTimeout = 30000, idleMs = 60000, preserveHost = false, log = defaultLog } = {}) {
  const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) };
  const warm = new Map();
  const waking = new Map();
  const transport = url => url.protocol === 'https:' ? https : http;
  function headers(req, url) {
    const out = clean(req.headers);
    // agent37's shared ingress routes by Host. The app's original authority is
    // carried in X-Forwarded-Host (and X-Original-Host), never lost.
    out.host = preserveHost ? req.headers.host : url.host;
    if (req.headers['transfer-encoding']) out['transfer-encoding'] = 'chunked';
    out['x-forwarded-host'] = req.headers.host;
    out['x-original-host'] = req.headers.host;
    out['x-forwarded-proto'] = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
    out['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
    return out;
  }
  function probe(url) {
    return new Promise((resolve, reject) => {
      const p = transport(url).request(url, { method: 'HEAD', agent: agents[url.protocol] }, r => {
        r.resume();
        if ([502, 503, 504].includes(r.statusCode)) reject(new Error(`Wake HTTP ${r.statusCode}`)); else resolve();
      });
      const deadline = setTimeout(() => p.destroy(new Error('Wake timeout')), probeTimeout);
      p.once('error', reject); p.once('close', () => clearTimeout(deadline)); p.end();
    });
  }
  async function wake(url) {
    const key = url.origin;
    if (waking.has(key)) return waking.get(key);
    if (Date.now() - (warm.get(key) || 0) < idleMs) { warm.set(key, Date.now()); return; }
    const task = (async () => {
      // Retry only this bodyless probe. Never replay a checkout, webhook or upload.
      const started = Date.now();
      try { await probe(url); } catch (first) {
        log({ event: 'wake_retry', upstream: key, error: first.message });
        try { await probe(url); } catch (second) { log({ event: 'wake_failed', upstream: key, error: second.message, ms: Date.now() - started }); throw second; }
      }
      log({ event: 'wake', upstream: key, ms: Date.now() - started });
      warm.set(key, Date.now());
    })().finally(() => waking.delete(key));
    waking.set(key, task); return task;
  }
  function route(req) { return routes.get((req.headers.host || '').toLowerCase().replace(/:\d+$/, '')); }
  const server = http.createServer(async (req, res) => {
    if (req.url === '/__edge/health' && ['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: true })); return;
    }
    const url = route(req);
    if (!url) { log({ event: 'unknown_host', host: req.headers.host || '' }); res.writeHead(421); res.end('Unknown host'); return; }
    req.pause();
    try { await wake(url); } catch { res.writeHead(503, { 'retry-after': '5', 'cache-control': 'no-store' }); res.end('Upstream unavailable'); req.resume(); return; }
    if (res.destroyed) return;
    const upstream = transport(url).request({ protocol: url.protocol, hostname: url.hostname, port: url.port, path: req.url, method: req.method, headers: headers(req, url), agent: agents[url.protocol] }, incoming => {
      clearTimeout(deadline);
      if (incoming.statusCode >= 500) log({ event: 'upstream_5xx', host: req.headers.host, method: req.method, path: req.url.split('?')[0], status: incoming.statusCode });
      const responseHeaders = clean(incoming.headers);
      if ((incoming.headers['content-type'] || '').includes('text/html')) {
        responseHeaders['cache-control'] = 'no-store'; delete responseHeaders['cdn-cache-control']; delete responseHeaders['surrogate-control'];
      }
      res.writeHead(incoming.statusCode, responseHeaders);
      incoming.on('error', () => res.destroy()); incoming.pipe(res);
    });
    const deadline = setTimeout(() => upstream.destroy(new Error('Upstream response header timeout')), headerTimeout);
    upstream.once('error', error => {
      clearTimeout(deadline); warm.delete(url.origin);
      if (!res.destroyed) log({ event: 'upstream_error', host: req.headers.host, method: req.method, path: req.url.split('?')[0], error: error.message });
      if (!res.headersSent) { res.writeHead(502, { 'cache-control': 'no-store' }); res.end('Upstream unavailable'); } else res.destroy();
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => { clearTimeout(deadline); upstream.destroy(); });
    req.pipe(upstream); req.resume();
  });
  server.on('upgrade', async (req, socket, head) => {
    const url = route(req);
    if (!url) { socket.end('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n'); return; }
    socket.pause();
    try { await wake(url); } catch { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
    if (socket.destroyed) return;
    const h = headers(req, url); h.connection = 'Upgrade'; h.upgrade = req.headers.upgrade;
    const upstream = transport(url).request({ protocol: url.protocol, hostname: url.hostname, port: url.port, path: req.url, method: req.method, headers: h, agent: false });
    const deadline = setTimeout(() => upstream.destroy(new Error('Upgrade timeout')), headerTimeout);
    upstream.on('upgrade', (response, remote, remoteHead) => {
      clearTimeout(deadline);
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`);
      for (let i = 0; i < response.rawHeaders.length; i += 2) socket.write(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`);
      socket.write('\r\n'); if (remoteHead.length) socket.write(remoteHead); if (head.length) remote.write(head);
      remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy());
      remote.on('close', () => socket.destroy()); socket.on('close', () => remote.destroy());
      remote.pipe(socket); socket.pipe(remote); socket.resume();
    });
    upstream.on('response', r => { clearTimeout(deadline); r.resume(); socket.end(`HTTP/1.1 ${r.statusCode} Upstream rejected upgrade\r\nConnection: close\r\n\r\n`); });
    upstream.on('error', () => { clearTimeout(deadline); socket.destroy(); });
    socket.on('error', () => upstream.destroy()); socket.on('close', () => { clearTimeout(deadline); upstream.destroy(); }); upstream.end();
  });
  server.on('close', () => Object.values(agents).forEach(a => a.destroy()));
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createEdge({ preserveHost: process.env.EDGE_PRESERVE_HOST === 'true' });
  server.listen(Number(process.env.PORT || 8080), '0.0.0.0', () => console.log('openfront-edge listening'));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10000).unref(); });
}
