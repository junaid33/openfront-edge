import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createEdge, loadRoutes } from '../server.mjs';

async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }
async function fixture(t, handler, options = {}) {
  const origin = http.createServer(handler); const url = await listen(origin);
  const edge = createEdge({ routes: new Map([['store.example', new URL(url)]]), probeTimeout: 100, ...options });
  const base = await listen(edge);
  t.after(() => { edge.closeAllConnections(); origin.closeAllConnections(); edge.close(); origin.close(); });
  return { origin, edge, base };
}
const request = (base, path = '/', options = {}) => new Promise((resolve, reject) => {
  const req = http.request(base + path, { method: options.method || 'GET', headers: { host: 'store.example', ...(options.body ? { 'content-length': Buffer.byteLength(options.body) } : {}), ...options.headers } }, res => {
    const headers = new Headers();
    for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
    resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers }));
  });
  req.on('error', reject); req.end(options.body);
});

test('health, unknown hosts and map validation', async t => {
  const { base } = await fixture(t, (q, s) => s.end());
  assert.equal((await fetch(base + '/__edge/health')).status, 200);
  assert.equal((await fetch(base)).status, 421);
  assert.throws(() => loadRoutes({ EDGE_HOST_MAP: '{"Bad":"https://example.com"}' }));
  assert.throws(() => loadRoutes({ EDGE_HOST_MAP: '{"good":"https://user:password@example.com"}' }));
});
// Partitioned SameSite=None cart cookies (restaurant) must arrive byte-for-byte: no Domain rewrite, no attribute loss.
const COOKIES = ['session=abc; Secure; HttpOnly; Path=/', 'cart=123; Path=/', '_restaurant_cart_p=v1.x; Path=/; Expires=Wed, 30 Dec 2026 00:00:00 GMT; Secure; SameSite=None; Partitioned'];
test('all methods, exact URL, binary uploads, signature, forwarding and cookies', async t => {
  const seen = [];
  const { base } = await fixture(t, async (q, s) => {
    if (q.method === 'HEAD') { s.end(); return; }
    const chunks = []; for await (const chunk of q) chunks.push(chunk);
    seen.push({ method: q.method, url: q.url, headers: q.headers, body: Buffer.concat(chunks) });
    s.setHeader('set-cookie', COOKIES); s.end(Buffer.concat(chunks));
  });
  const binary = Buffer.from([0, 255, 10, 13, 128, 42]);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await request(base, '/upload?a=%2F&b=1', { method, body: binary, headers: { 'stripe-signature': 't=123,v1=exact', 'content-type': 'application/octet-stream' } });
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), binary); assert.deepEqual(r.headers.getSetCookie(), COOKIES);
    const last = seen.at(-1); assert.equal(last.method, method); assert.equal(last.url, '/upload?a=%2F&b=1');
    assert.equal(last.headers['x-forwarded-host'], 'store.example'); assert.equal(last.headers['x-original-host'], 'store.example');
    assert.equal(last.headers['x-forwarded-proto'], 'https'); assert.ok(last.headers['x-forwarded-for']);
    assert.equal(last.headers['stripe-signature'], 't=123,v1=exact'); assert.deepEqual(last.body, binary);
  }
});
test('chunked DELETE body is not dropped by Node forwarding', async t => {
  const { base } = await fixture(t, async (q, s) => {
    if (q.method === 'HEAD') return s.end();
    const chunks = []; for await (const chunk of q) chunks.push(chunk); s.end(Buffer.concat(chunks));
  });
  const result = await new Promise((resolve, reject) => {
    const req = http.request(base + '/chunked', { method: 'DELETE', headers: { host: 'store.example', 'transfer-encoding': 'chunked' } }, async res => {
      const chunks = []; for await (const chunk of res) chunks.push(chunk); resolve(Buffer.concat(chunks).toString());
    });
    req.on('error', reject); req.write('chunk-'); req.end('two');
  });
  assert.equal(result, 'chunk-two');
});
test('concurrent cold requests share one wake probe', async t => {
  let probes = 0;
  const { base } = await fixture(t, (q, s) => {
    if (q.method === 'HEAD') { probes++; setTimeout(() => s.end(), 30); } else s.end('ok');
  });
  const results = await Promise.all(Array.from({ length: 8 }, () => request(base)));
  assert.ok(results.every(r => r.status === 200)); assert.equal(probes, 1);
});
test('wake retries bodyless probe once; mutation is sent exactly once', async t => {
  let probes = 0, mutations = 0;
  const { base } = await fixture(t, (q, s) => {
    if (q.method === 'HEAD') { probes++; s.statusCode = probes === 1 ? 503 : 200; s.end(); }
    else { mutations++; q.resume(); s.statusCode = 503; s.end('actual application response'); }
  });
  const r = await request(base, '/', { method: 'POST', body: 'order' });
  assert.equal(r.status, 503); assert.equal(probes, 2); assert.equal(mutations, 1);
});
test('failed wake never forwards a mutation', async t => {
  let writes = 0;
  const { base } = await fixture(t, (q, s) => { if (q.method !== 'HEAD') writes++; s.statusCode = 502; s.end(); });
  assert.equal((await request(base, '/', { method: 'POST', body: 'order' })).status, 503); assert.equal(writes, 0);
});
test('stream is delivered before completion; HTML cannot be cached', async t => {
  const { base } = await fixture(t, (q, s) => {
    if (q.method === 'HEAD') return s.end();
    s.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'public, max-age=3600' }); s.write('first');
    setTimeout(() => s.end('last'), 150);
  });
  const r = await request(base); assert.equal(r.headers.get('cache-control'), 'no-store');
  const reader = r.body.getReader(); assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'last');
});
test('websocket upgrades tunnel bytes bidirectionally', async t => {
  const { base, origin } = await fixture(t, (q, s) => s.end());
  origin.on('upgrade', (req, socket, head) => {
    t.after(() => socket.destroy());
    assert.equal(req.headers['x-forwarded-host'], 'store.example');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    if (head.length) socket.write(head); socket.on('data', data => socket.write(data));
  });
  const socket = net.connect(new URL(base).port, '127.0.0.1'); await once(socket, 'connect');
  t.after(() => socket.destroy());
  socket.write('GET /socket HTTP/1.1\r\nHost: store.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let received = ''; socket.on('data', data => { received += data.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('upgrade timed out')), 2000);
    socket.on('data', () => { if (received.includes('\r\n\r\n')) { clearTimeout(timer); resolve(); } });
  });
  assert.match(received, /101 Switching Protocols/);
  socket.write('tunnel-payload');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timed out')), 2000);
    socket.on('data', () => { if (received.includes('tunnel-payload')) { clearTimeout(timer); resolve(); } });
  });
});
