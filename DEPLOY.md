# Deploying freq

Single Node process: Express REST + Socket.IO + a JSON-file store (`data/freq.json`)
and uploads on disk (`data/uploads`). Needs a host with **websockets** and a
**persistent disk** — a plain serverless/static host is not enough.

## Environment variables

| Variable | Required | Default | What it does |
|---|---|---|---|
| `PORT` | no | `3000` | HTTP port |
| `DATA_DIR` | no | `./data` | Where `freq.json` and `uploads/` live. Mount a volume here |
| `ADMIN_TOKEN` | for moderation | unset | Enables `/api/admin/*` (reports review, takedown). Use a long random string |
| `TURNSTILE_SITE_KEY` | for public launch | unset | Cloudflare Turnstile widget site key (front-end) |
| `TURNSTILE_SECRET_KEY` | for public launch | unset | Turnstile secret (server verifies on `start`) |

If Turnstile keys are unset, the 18+ gate is honor-system only.
If `ADMIN_TOKEN` is unset, admin endpoints return 403 (disabled).

## Before you expose this to the internet

1. Set `ADMIN_TOKEN` and check `GET /api/admin/reports` works.
2. Set up **Cloudflare Turnstile** (free): create a widget, put the site key in
   `TURNSTILE_SITE_KEY` and the secret in `TURNSTILE_SECRET_KEY`.
3. Commission **human moderation** for the artwork gallery and the chat report
   queue (`GET /api/admin/reports`). Baseline content filter + strikes exist,
   but they are not a moderation policy.
4. Write your **Terms of Service + Privacy Policy** pages and link them from
   the footer of `public/index.html`. Chats vanish when they end — keep that
   promise true, and say what IS stored (accounts, artworks, postcards,
   reports).
5. Terminate TLS in front (Railway/Render/Fly do this for you; on a VPS use
   nginx + certbot). `trust proxy` is already enabled.

## Option A — Docker (anywhere)

```bash
docker build -t freq-artist .
docker run -d --name freq \
  -p 3000:3000 \
  -v freq-data:/app/data \
  -e ADMIN_TOKEN="$(openssl rand -hex 32)" \
  freq-artist
```

The volume keeps `freq.json` + uploads across restarts. On first boot the
store self-seeds 3 demo artists + 6 demo artworks (from `assets/seeds/`).

## Option B — Railway

1. Push this folder to a GitHub repo.
2. railway.app → New Project → Deploy from GitHub repo. The included
   `Dockerfile` + `railway.toml` take over automatically.
3. Variables → add `ADMIN_TOKEN` (and Turnstile keys, see above).
4. Volumes → add a volume mounted at `/app/data`.
5. Settings → Networking → Generate Domain. You get `https://<name>.up.railway.app`.

## Option C — Render

1. New → Web Service → connect repo → Environment **Docker**.
2. Add env vars, add a **disk** mounted at `/app/data` (paid tier required for disks).
3. Health check path `/`.

## Option D — VPS (any Linux box)

```bash
git clone <your-repo> && cd freq
npm ci --omit=dev
DATA_DIR=/srv/freq-data PORT=3000 ADMIN_TOKEN=... node server.js
# then nginx reverse-proxy with WebSocket upgrade headers + certbot
```

## Verifying the deploy

```bash
curl https://<your-host>/api/config          # {"turnstileSiteKey": ...}
curl https://<your-host>/api/artworks        # 6 seeded works on first boot
curl -H "x-admin-token: $ADMIN_TOKEN" https://<your-host>/api/admin/reports
```

Then open two browser windows, tick 18+, hit **go on air** in both —
they should match (and match faster if both picked the same favorite artist).

## Capacity & scaling

Tested: **60 simultaneous connections → 30 pairs in <500 ms**, zero errors,
repeated back-to-back bursts. One instance is fine for a launch and moderate
traffic. What prevents death under load:

- async atomic disk writes (tmp file + rename, serialized, never blocking the
  event loop), flushed at most every 250 ms
- caps you can tune via env: `MAX_WAITING` (reject new searches past this many
  waiting), `MAX_SOCKETS_PER_IP` (default 12), `API_RATE_LIMIT` (180 req/min/IP)
- HTTP API rate limiting, per-IP connection caps, 100 KB WebSocket payload cap,
  rate-limited messaging with strikes, 10-minute sweep of TTL map entries
- `GET /api/health` returns `{clients, waiting, memoryMB, …}` — point your
  uptime check and alerts at it (page when `waiting` climbs or memory >80% RSS)
- graceful shutdown on SIGTERM/SIGINT: saves state, closes sockets, then exits
- uploads stay ≤3 MB, fully in-memory buffering never happens (streamed to disk)

**Horizontal scale-out is NOT wired up yet.** Two Node processes = two separate
queues, and the Socket.IO Redis adapter alone would only sync broadcasts — the
waiting queue and partner map are in-process. The honest path: move the queue
and pairing state into Redis (sorted set + atomic Lua pairing), or port the
whole relay to Cloudflare Durable Objects. For real launches, scale vertically
(one big box, 2–4 vCPUs holds thousands of modest-traffic sockets) or do that
migration first.

**JSON store** is fine up to hundreds of writes/minute (postcards, reports,
sessions). Beyond that, switch to SQLite (one file, WAL mode) or Postgres —
the store is isolated behind `lib/store.js` for that reason.

## Known limits (design, not bugs)

- **Single process.** Two Node instances = two queues. Scale with the Socket.IO
  Redis adapter + sticky sessions, or port the match logic to a Durable Object.
- **Uploads are unmoderated by default.** Add a review step before gallery
  listings if abuse becomes a problem (endpoint `DELETE /api/admin/artworks/:id`
  exists for takedowns).
- **No email/password reset** for artist studios. Add magic-link auth if needed.
- **Session cookies** are `SameSite=Lax; HttpOnly`, not `Secure` on plain HTTP —
  enforce HTTPS at the edge in production.
