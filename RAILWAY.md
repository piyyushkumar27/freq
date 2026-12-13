# Deploy freq to Railway — 10 minutes

## 1. Get the code on GitHub
Create a repo named `freq` at https://github.com/new (Public or Private both work).
Then from the project folder:

    cd stranger-chat
    git remote add origin https://github.com/<your-username>/freq.git
    git push -u origin main

(No git remote yet — you do this once. If git auth is a hassle, just upload the
18 files via GitHub's web UI: Add file → Upload files.)

## 2. Create the Railway service
1. Go to https://railway.com and sign in (GitHub sign-in is easiest).
2. New Project → **Deploy from GitHub repo** → pick `freq`.
3. Railway reads `railway.toml`, builds the Dockerfile (node:20-alpine), starts
   `node server.js`, and health-checks `/api/health`. Nothing else to configure.
4. Wait for the build to go green (~1–3 min).

## 3. Give it a disk (so reports/votes survive restarts)
In the service: **Settings → Volumes → + New Volume**
Mount path: `/app/data`  →  Create.
On first boot freq seeds the 3 demo artists + 6 works into the empty volume.

## 4. Give it a public URL
**Settings → Networking → Generate Domain.** You get
`https://<something>.up.railway.app` — that's your link. Free Railway plan may
require a credit card for the trial; otherwise the hobby plan is ~$5/mo.

## 5. Optional but recommended
**Variables** tab:
- `ADMIN_TOKEN` — random string, protects `/api/admin/reports` (never set = admin API disabled)
- `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` — bot check on the 18+ modal (https://dash.cloudflare.com → Turnstile)
- `MAX_SOCKETS_PER_IP` — tighten to taste (default 12)

## 6. Verify after deploy
    curl https://<your-domain>/api/health
    → {"ok":true,...}
    curl -o /dev/null -w "%{http_code}\n" https://<your-domain>/   → 200

Then open the domain, tune in, say hi — you're live.

## If something breaks
- Build fails on `npm ci` → package-lock.json is committed, should be fine; check the build log.
- Health check fails → ensure the volume mount is exactly `/app/data`.
- "Account requires payment" on Railway → use a VPS instead (Ubuntu + `docker build -t freq . && docker run -v freq-data:/app/data -p 3000:3000 freq`), or Render with a disk.
