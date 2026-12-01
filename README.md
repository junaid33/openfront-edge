# Openfront Edge

A dependency-free Node.js HTTP/WebSocket reverse proxy for Openfront deployments. Railway terminates public TLS; upstream TLS is verified normally. No authentication, rate limiter, HTML cache, or database.

## Run

Node 22+: `npm test`, then `PORT=8080 npm start`. `GET /__edge/health` returns 200 without waking an upstream. Unknown hosts return 421.

The single routing source is `hosts.json`, overridden in full by `EDGE_HOST_MAP` (a JSON object) or `EDGE_HOST_MAP_FILE`. Values must be HTTP(S) origins without paths or credentials. Only `edge-test.openship.org` is enabled initially. There is deliberately no wildcard/fallback route and no live-domain cutover.

```json
{"edge-test.openship.org":"https://ecommerce-z3pyoxcqg9.agent37.app"}
```

### Host forwarding

agent37 uses a shared ingress that rejects a custom HTTP Host (observed 403). By default the upstream **Host** and TLS SNI use the agent37 hostname, while **X-Forwarded-Host** and **X-Original-Host** retain the original authority. X-Forwarded-Proto and X-Forwarded-For are passed/set. Deploy behind Railway's trusted ingress, not directly exposed to untrusted clients that can forge forwarding headers. Configure each app's canonical/public URL and trusted-proxy handling for its eventual public domain; do not rewrite response bodies or blindly rewrite cookie domains.

If a future upstream accepts original Host, set `EDGE_PRESERVE_HOST=true` (TLS SNI still uses the upstream hostname). Do not enable it for agent37 without verifying ingress support.

### Wake safety

After 60 seconds of inactivity the first request pauses without consuming its body. A coalesced HEAD probe wakes the upstream, with a 5-second deadline and one retry. Only that bodyless probe is retried. The original request, especially POST uploads, Stripe webhooks, and checkouts, is never replayed: doing so could duplicate payments. Failed wake returns 503 + Retry-After. Upstream response headers have a 30-second deadline; response streaming and WebSocket connections have no overall lifetime cap. The edge does not periodically keep sleeping apps awake.

All request bodies stream without a proxy-size buffer. Response status, cookies, redirects, and binary bytes pass through. HTML responses get Cache-Control: no-store; other cache headers are preserved. WebSocket upgrade bytes tunnel in both directions. Do not log bodies, cookies, signatures, or credentials.

## Railway

Approved scope: one new `openfront-edge` service in existing **Marketplace/Openfront/Openship** / **production**. Reusing this project avoids an unnecessary separate project while adding no database/volume and changing none of the existing services.

- Project: `cecaa8a4-0057-4848-96ba-478a78bd09f7`
- Environment: `404fc3bc-4891-4dcd-9525-9fb7171e0697`
- Service: `c7f7f22a-bc7c-40cb-85ae-7757814535d6`

```sh
RAILWAY_CALLER=skill:use-railway@1.6.1 RAILWAY_AGENT_SESSION=openfront-edge-20261130 railway up --project cecaa8a4-0057-4848-96ba-478a78bd09f7 --environment production --service openfront-edge --detach
```

The service is connected to this repository's `main` branch. Railway settings are configured directly on this service (Dockerfile, `/__edge/health`, 30-second health deadline, five failure restarts, sleeping disabled, CDN disabled). The deprecated `railway.json` was removed because Railway retires it on 2026-12-01.

Verify the exact deployment reaches SUCCESS, then health and real application flows. Configure the new custom domain at port 8080; add only its requested CNAME through the approved Porkbun computer-use workflow. Never move a live domain without explicit per-vertical approval and tested rollback. Health means the proxy process is running, not that upstream apps are healthy.
