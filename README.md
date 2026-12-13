# freq — the artist frequency

Anonymous 1-on-1 radio chat for artists and their fans. Pick your favorite
artists, tune in, get matched with someone who shares your taste — a generative
soundtrack for that artist plays behind the chat. Artists can claim a studio,
upload work to a public gallery, and go on air for 1:1 sessions with visitors.

Nothing about the chat itself is persisted. Profiles, artworks, postcards and
moderation reports persist to `data/freq.json`; uploads to `data/uploads/`.

## Quick start

```bash
npm install
npm start          # http://localhost:3000
```

Open two tabs, tick 18+ in both, hit **Find someone** — you'll match.
Pick the same favorite artist in both to get matched with the live soundtrack.

## What's inside

- Random anonymous queue with vibe + favorite-artist preference matching
  (shared artist → shared vibe → anyone), rematch cooldowns, typing
  indicators, signal-lock flow, generative Web Audio soundtrack per artist
- Artist studio: register, upload works (jpg/png/webp ≤ 3 MB), read visitor
  postcards
- Gallery: browse 3 seeded demo artists + 6 AI-generated demo works; lightbox viewer
- Direct artist sessions: visitors request to "tune in"; artist accepts/declines
- Live online count in the masthead — real sockets on the server, deduped per
  browser (one browser = one count, even with several tabs), hidden when the
  connection drops
- Safety: 18+ gate, optional Cloudflare Turnstile (env), link filter,
  blocked-terms filter + strikes, persisted report queue + token-gated admin API,
  report/block everywhere
- Sound: 100% synthesized (static, signal lock, message blips, per-artist
  soundtrack), zero audio files

## Platforms & browsers

- **Server** — Windows, macOS, Linux: Node.js ≥ 18.17 (`npm install && npm start`), or
  Docker (see [DEPLOY.md](./DEPLOY.md)). geoip-lite is an offline database, so the
  server needs no network calls beyond the listener itself.
- **Client** — any modern browser on Windows, macOS, iOS (Safari), Android (Chrome),
  iPadOS/tablets, laptops and desktop PCs. Tested at 360–1440 px widths with touch
  and mouse input; inputs are 16 px so iOS Safari doesn't zoom on focus, the
  on-screen keyboard never covers the composer (`interactive-widget=resizes-content`),
  and Safari gets `-webkit-backdrop-filter`.
- Deploying from this repo only: nothing is uploaded by `npm start`.

## Ops knobs

`MAX_WAITING`, `MAX_SOCKETS_PER_IP`, `API_RATE_LIMIT` (env, sane defaults) —
and `GET /api/health` for uptime monitoring. See [DEPLOY.md](./DEPLOY.md)
(Capacity & scaling) before you point traffic at it.

Country detection: the match payload carries only the country **name** (IP →
country via geoip-lite's offline DB) — never the IP, never the city. If
detection fails the match shows up as "a stranger". **`FAKE_COUNTRY`** (e.g.
`FAKE_COUNTRY=IN npm start`) overrides detection for every socket — local
testing only, never set it on a public deployment.

## Scripts

- `npm start` — run the server (PORT env, default 3000)
- `npm run smoke` — two-client end-to-end check (server must be running)

## Deploy

See [DEPLOY.md](./DEPLOY.md) — Dockerfile included, persistent volume at
`/app/data`, env vars `ADMIN_TOKEN`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`.
