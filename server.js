// freq — the artist frequency. Anonymous radio chat + artist showcase.
// State lives in memory; profiles/artworks/postcards persist to data/freq.json.
const express = require('express');
const compression = require('compression');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { Server } = require('socket.io');
const store = require('./lib/store');
const geoip = require('geoip-lite');

store.load();

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set('trust proxy', 1);
app.use(compression());
const server = http.createServer(app);
server.keepAliveTimeout = 61_000;   // > Railway/Render proxy idle (~60s)
server.headersTimeout = 65_000;
const io = new Server(server, {
  // self-healing clients reconnect automatically; ping timeout generous for mobile networks
  pingInterval: 10_000, pingTimeout: 20_000,
  maxHttpBufferSize: 1e5,          // 100 KB max inbound WS payload (a chat message is ≤500 B)
});

app.use(express.json({ limit: '64kb' }));

/* anonymous visitor id — dedupespresence counts per browser (tabs share it).
   Set only on document requests; other routes see it once it exists. */
app.use((req, res, next) => {
  const jar = req.headers.cookie || '';
  const vid = (jar.match(/(?:^|;\s*)freq_vid=([a-f0-9]{18})/) || [])[1];
  if (!vid && req.method === 'GET' && (req.headers.accept || '').includes('text/html')) {
    const fresh = crypto.randomBytes(9).toString('hex');
    res.append('Set-Cookie', `freq_vid=${fresh}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 365}`);
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', immutable: true }));

/* HTTP API rate limit — generous, but stops script-kiddie floods */
const apiHits = new Map();        // ip -> timestamps
app.use('/api', (req, res, next) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const hits = (apiHits.get(ip) || []).filter((t) => now - t < API_RATE_WINDOW);
  if (hits.length >= API_RATE_LIMIT) {
    return res.status(429).json({ error: 'too many requests — slow down' });
  }
  hits.push(now);
  apiHits.set(ip, hits);
  next();
});

/* ---------- Tunables ---------- */
const MAX_LEN = 500;              // max characters per message
const RATE_LIMIT = 8;             // max messages...
const RATE_WINDOW = 5000;         // ...per this many ms
const REPORT_BUFFER = 10;         // last N messages kept in RAM for abuse reports
const REMATCH_COOLDOWN = 15000;   // ms before two people who split can re-pair
const TUNE_TIMEOUT = 60000;       // ms a tune-in request stays open
const POSTCARD_LIMIT = 5;         // postcards per IP...
const POSTCARD_WINDOW = 60000;    // ...per this many ms
const MAX_WAITING = Math.max(2, parseInt(process.env.MAX_WAITING || '5000', 10) || 5000);
const MAX_SOCKETS_PER_IP = Math.max(1, parseInt(process.env.MAX_SOCKETS_PER_IP || '12', 10) || 12);
const API_RATE_LIMIT = Math.max(1, parseInt(process.env.API_RATE_LIMIT || '180', 10) || 180);
const API_RATE_WINDOW = 60000;
const SWEEP_INTERVAL = 10 * 60 * 1000;

const ICEBREAKERS = [
  "What's keeping you up right now?",
  "What song is stuck in your head?",
  "Tell me something you've never told anyone.",
  "What does your perfect 2am look like?",
  "Hot take you'd defend in court?",
  "What are you weirdly good at?",
  "What's the best thing that happened to you this week?",
  "If today were a movie, what would the title be?",
];
const URL_RE = /(?:https?:\/\/|www\.)\S+/i; // spam bots live on links; block them

/* ---------- Safety net: content filter + strikes ----------
   Baseline blunt filter, NOT a moderation strategy — pair with Turnstile,
   persisted reports and human review before public launch. */
const BLOCKED_TERMS = ['kys', 'kill yourself', 'nigger', 'faggot', 'i will kill you', 'rape you'];
const MAX_STRIKES = 5;
const strikes = new Map(); // socket.id -> rejected messages
function addStrike(socket) {
  const n = (strikes.get(socket.id) || 0) + 1;
  strikes.set(socket.id, n);
  if (n >= MAX_STRIKES) {
    socket.emit('message-rejected', { reason: 'Too many violations — disconnected.' });
    socket.disconnect(true);
  }
}

/* ---------- Turnstile (optional, enabled via env) ---------- */
async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // not configured -> open (local dev default)
  if (!token || typeof token !== 'string') return false;
  try {
    const body = new URLSearchParams({ secret, response: token.slice(0, 2048), remoteip: ip || '' });
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const d = await r.json();
    return !!d.success;
  } catch (e) {
    console.error('[turnstile] verify failed:', e.message);
    return false;
  }
}

/* ---------- Anonymous aliases ---------- */
const ALIAS_ADJ = ['Silent','Crimson','Velvet','Neon','Midnight','Lucky','Electric',
  'Wandering','Golden','Hidden','Cosmic','Rusty','Quiet','Solar','Lunar','Iron',
  'Paper','Amber','Echo','Static'];
const ALIAS_NOUN = ['Comet','Fox','Falcon','Sparrow','Ember','River','Circuit',
  'Voyager','Monsoon','Orbit','Beacon','Cactus','Lotus','Pixel','Harbor','Quasar',
  'Drift','Mango','Tiger','Atlas'];
function makeIdentity() {
  const adj = ALIAS_ADJ[Math.floor(Math.random() * ALIAS_ADJ.length)];
  const noun = ALIAS_NOUN[Math.floor(Math.random() * ALIAS_NOUN.length)];
  const num = Math.floor(10 + Math.random() * 90);
  return { alias: `${adj}${noun}-${num}`, seed: Math.floor(Math.random() * 2 ** 31) };
}

/* ---------- Country detection (IP → country only) ----------
   Detected on connect with geoip-lite's bundled offline database. Never leaves the
   box: only the country NAME rides on the match payload — never the IP, never the city.
   FAKE_COUNTRY=<ISO code|name> overrides detection for everyone — LOCAL TESTING ONLY,
   never set it on a public deployment. */
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
function countryFromIp(ip) {
  const fake = String(process.env.FAKE_COUNTRY || '').trim();
  if (fake) {
    if (/^[A-Za-z]{2}$/.test(fake)) { try { return regionNames.of(fake.toUpperCase()) || fake; } catch (e) { return fake; } }
    return fake.slice(0, 56);
  }
  if (!ip || ip === 'unknown') return null;
  const norm = String(ip).replace(/^::ffff:/, '');   // handshake often arrives IPv4-mapped
  const hit = geoip.lookup(norm);
  const code = hit && hit.country ? String(hit.country) : null;
  if (!code) return null;
  try { return regionNames.of(code) || null; } catch (e) { return null; }
}

/* ---------- Favorite artists (taste match) ----------
   Each socket carries up to 3 favorite artists picked on the landing page.
   Matching prefers a shared favorite over a shared vibe over anyone eligible. */
/* Each favorite: { key, name, id|null } — id is the iTunes artist id when the
   user picked the artist from search; null for free-typed/famous-voice names.
   Match on id (exact) OR normalized name key, so mixed paths still pair up. */
function cleanFavorites(x) {
  if (!Array.isArray(x)) return [];
  const seen = new Set();
  const out = [];
  for (const f of x) {
    let name = null, id = null;
    if (typeof f === 'string') { name = f; }
    else if (f && typeof f === 'object') {
      name = typeof f.name === 'string' ? f.name : null;
      id = f.id == null ? null : String(f.id).trim();
    }
    if (!name) continue;
    name = name.trim().slice(0, 40);
    if (id && !/^[A-Za-z0-9_-]{1,32}$/.test(id)) id = null;
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name, id: id || null });
    if (out.length >= 3) break;
  }
  return out;
}

function sharedArtistKeys(a, b) {
  const bf = b.favorites || [];
  const bKeys = new Set(bf.map((f) => f.key));
  const bIds = new Set(bf.filter((f) => f.id).map((f) => f.id));
  return (a.favorites || []).filter((f) => (f.id && bIds.has(f.id)) || bKeys.has(f.key));
}

/* ---------- Auth helpers ---------- */
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const sessionCookie = (token) =>
  `freq_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function authedArtist(req) {
  const token = parseCookies(req.headers.cookie).freq_session;
  return store.artistForSession(token);
}

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{2,23}$/;

/* ---------- Uploads ---------- */
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + (EXT[file.mimetype] || '.bin')),
  }),
  fileFilter: (req, file, cb) => cb(null, !!EXT[file.mimetype]),
  limits: { fileSize: 3 * 1024 * 1024 },
});

/* ---------- API ---------- */
app.get('/api/artworks', (req, res) => {
  res.json({ artworks: store.listArtworks() });
});

/* famous voices — the single source of truth for the landing chips and the
   music test roster (stage 3 adds videoIds here, not in the client) */
app.get('/api/famous-artists', (req, res) => {
  res.json({ artists: FAMOUS_ARTISTS });
});

/* iTunes Search API proxy — server-side so clients never depend on Apple CORS;
   small TTL cache keeps repeated keystroke-driven lookups cheap. */
const FAMOUS_ARTISTS = require('./lib/famous-artists.json');
const itunesCache = new Map();
const ITUNES_TTL = 5 * 60 * 1000;
const ITUNES_MAX = 300;
app.get('/api/itunes-search', async (req, res) => {
  const term = String(req.query.term || '').trim().slice(0, 80);
  if (term.length < 2) return res.json({ results: [] });
  const cacheKey = term.toLowerCase();
  const hit = itunesCache.get(cacheKey);
  if (hit && Date.now() - hit.at < ITUNES_TTL) return res.json({ results: hit.results });
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    // top songs (not artist entities): one API call carries cover, song title and genre
    const r = await fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(term)
      + '&entity=musicTrack&media=music&limit=25', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!r.ok) throw new Error('itunes responded ' + r.status);
    const data = await r.json();
    const seen = new Set();
    const results = [];
    for (const a of (data && Array.isArray(data.results) ? data.results : [])) {
      if (!a || !a.artistId || !a.artistName) continue;
      const id = String(a.artistId);
      if (seen.has(id)) continue;
      seen.add(id);
      results.push({
        id,
        name: String(a.artistName).slice(0, 60),
        genre: a.primaryGenreName ? String(a.primaryGenreName).slice(0, 40) : null,
        song: a.trackName ? String(a.trackName).slice(0, 80) : null,
        cover: a.artworkUrl100 ? String(a.artworkUrl100).slice(0, 300) : null,
      });
      if (results.length >= 8) break;
    }
    const q = term.toLowerCase();
    const tier = (n) => (n.toLowerCase().startsWith(q) ? 2 : (n.toLowerCase().includes(q) ? 1 : 0));
    results.sort((a, b) => tier(b.name) - tier(a.name));   // the artist you typed, first
    const trimmed = results.slice(0, 5);
    if (itunesCache.size >= ITUNES_MAX) itunesCache.delete(itunesCache.keys().next().value);
    itunesCache.set(cacheKey, { at: Date.now(), results: trimmed });
    res.json({ results: trimmed });
  } catch (e) {
    console.error('[itunes-search]', e && e.message ? e.message : e);
    res.json({ results: [], error: 'lookup failed' });
  }
});

function onlineArtistIds() {
  const ids = new Set();
  for (const s of io.sockets.sockets.values()) if (s.artist) ids.add(s.artist.id);
  return ids;
}

function artistPayload(a) {
  return { ...store.publicArtist(a), works: store.getArtistWorks(a.id), online: onlineArtistIds().has(a.id) };
}

app.get('/api/artists/:id', (req, res) => {
  const a = store.getArtistById(req.params.id);
  if (!a) return res.status(404).json({ error: 'artist not found' });
  res.json({ artist: artistPayload(a) });
});

app.post('/api/register', (req, res) => {
  const { name, handle, discipline, bio, password } = req.body || {};
  const country = cleanCountry((req.body || {}).country);
  if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 40)
    return res.status(400).json({ error: 'name must be 2–40 characters' });
  if (typeof handle !== 'string' || !HANDLE_RE.test(handle))
    return res.status(400).json({ error: 'handle must be 3–24 chars: lowercase letters, numbers, hyphens' });
  if (typeof discipline !== 'string' || !discipline.trim() || discipline.trim().length > 40)
    return res.status(400).json({ error: 'discipline is required (max 40 chars)' });
  if (typeof password !== 'string' || password.length < 6)
    return res.status(400).json({ error: 'password must be at least 6 characters' });
  if (store.findArtistByHandle(handle)) return res.status(409).json({ error: 'that handle is taken' });

  const salt = crypto.randomBytes(16).toString('hex');
  const artist = store.createArtist({
    name: name.trim(), handle, discipline: discipline.trim(),
    bio: String(bio || '').slice(0, 280),
    pwHash: hashPassword(password, salt), salt,
    country: country || undefined,
  });
  const token = store.createSession(artist.id);
  res.setHeader('Set-Cookie', sessionCookie(token));
  res.json({ artist: store.publicArtist(artist) });
});

app.post('/api/login', (req, res) => {
  const { handle, password } = req.body || {};
  const artist = store.findArtistByHandle(String(handle || '').toLowerCase());
  if (!artist || !artist.salt || hashPassword(password || '', artist.salt) !== artist.pwHash)
    return res.status(401).json({ error: 'wrong handle or password' });
  const token = store.createSession(artist.id);
  res.setHeader('Set-Cookie', sessionCookie(token));
  res.json({ artist: store.publicArtist(artist) });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).freq_session;
  if (token) store.deleteSession(token);
  res.setHeader('Set-Cookie', 'freq_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const artist = authedArtist(req);
  res.json(artist
    ? { artist: store.publicArtist(artist), postcardCount: store.listPostcards(artist.id).length }
    : { artist: null });
});

app.post('/api/artworks', (req, res) => {
  const artist = authedArtist(req);
  if (!artist) return res.status(401).json({ error: 'sign in to upload' });
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: 'upload failed — jpg/png/webp, max 3 MB' });
    if (!req.file) return res.status(400).json({ error: 'an image file is required' });
    const title = String((req.body && req.body.title) || 'untitled').trim().slice(0, 80) || 'untitled';
    const work = store.addArtwork(artist.id, title, req.file.filename);
    res.json({ artwork: work });
  });
});

app.delete('/api/artworks/:id', (req, res) => {
  const artist = authedArtist(req);
  if (!artist) return res.status(401).json({ error: 'sign in first' });
  const w = store.deleteArtwork(artist.id, req.params.id);
  if (!w) return res.status(404).json({ error: 'not found' });
  fs.unlink(path.join(UPLOAD_DIR, path.basename(w.file)), () => {});
  res.json({ ok: true });
});

app.get('/api/postcards', (req, res) => {
  const artist = authedArtist(req);
  if (!artist) return res.status(401).json({ error: 'sign in to read postcards' });
  res.json({ postcards: store.listPostcards(artist.id) });
});

const postcardHits = new Map(); // ip -> timestamps
app.post('/api/artists/:id/postcards', (req, res) => {
  const artist = store.getArtistById(req.params.id);
  if (!artist) return res.status(404).json({ error: 'artist not found' });
  const message = req.body && req.body.message;
  if (typeof message !== 'string' || message.trim().length < 3)
    return res.status(400).json({ error: 'postcard needs at least 3 characters' });

  const ip = req.ip || 'unknown';
  const now = Date.now();
  const hits = (postcardHits.get(ip) || []).filter((t) => now - t < POSTCARD_WINDOW);
  if (hits.length >= POSTCARD_LIMIT) return res.status(429).json({ error: 'too many postcards — slow down' });
  hits.push(now);
  postcardHits.set(ip, hits);

  store.addPostcard(artist.id, message.trim());
  res.json({ ok: true });
});

/* ---------- Public runtime config (safe to expose) ---------- */
app.get('/api/config', (req, res) => {
  res.json({ turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null });
});

/* ---------- Health / readiness (cheap, for LB + uptime checks) ---------- */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    uptimeSeconds: Math.round(process.uptime()),
    clients: io.engine.clientsCount,
    waiting: waiting.length,
    ...store.stats(),
    memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
  });
});

/* ---------- Report a work ---------- */
app.post('/api/artworks/:id/report', (req, res) => {
  const w = store.getArtworkById(req.params.id);
  if (!w) return res.status(404).json({ error: 'work not found' });
  const reason = String((req.body && req.body.reason) || 'flagged').slice(0, 200);
  store.addReport({ type: 'artwork', artworkId: w.id, artistId: w.artistId, file: w.file, title: w.title, reason });
  res.json({ ok: true });
});

/* ---------- Admin (token-gated; disabled when ADMIN_TOKEN is unset) ----------
   Usage: curl -H 'x-admin-token: $ADMIN_TOKEN' http://host/api/admin/reports
   Takedown: curl -X DELETE -H 'x-admin-token: $ADMIN_TOKEN' http://host/api/admin/artworks/<id> */
function adminOk(req) {
  const t = process.env.ADMIN_TOKEN;
  return !!t && req.headers['x-admin-token'] === t;
}
app.get('/api/admin/reports', (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: process.env.ADMIN_TOKEN ? 'bad admin token' : 'admin disabled — set ADMIN_TOKEN' });
  res.json({ reports: store.listReports(200) });
});
app.delete('/api/admin/artworks/:id', (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: 'forbidden' });
  const w = store.deleteArtworkAny(req.params.id);
  if (!w) return res.status(404).json({ error: 'work not found' });
  fs.unlink(path.join(UPLOAD_DIR, path.basename(w.file)), () => {});
  res.json({ ok: true, removed: w.id });
});
app.delete('/api/admin/reports/:id', (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: 'forbidden' });
  res.json({ ok: store.dismissReport(req.params.id) });
});

/* ---------- In-memory chat state ---------- */
let waiting = [];                 // sockets looking for a partner (FIFO)
const partners = new Map();       // socket.id -> partner socket
const rooms = new Map();          // socket.id -> roomId
const reportBuffers = new Map();  // roomId -> recent messages (RAM only)
const rateBuckets = new Map();    // socket.id -> message timestamps
const recentEx = new Map();       // socket.id -> { partner, at }
const pendingTune = new Map();    // requestId -> { visitorId, artistId, timer }

/* ---------- Matching ---------- */
function enqueue(socket) {
  if (socket.connected && !waiting.includes(socket)) waiting.push(socket);
}

function isRecentEx(a, b) {
  const rec = recentEx.get(a.id);
  return !!rec && rec.partner === b.id && Date.now() - rec.at < REMATCH_COOLDOWN;
}

// Studio-declared country for artist profiles (registration) — letters, spaces, marks, ' . -
function cleanCountry(c) {
  if (typeof c !== 'string') return null;
  const t = c.trim();
  if (t.length < 2 || t.length > 40) return null;
  return /^[\p{L}\p{M} .'\-]+$/u.test(t) ? t : null;
}

function pair(a, b) {
  partners.set(a.id, b);
  partners.set(b.id, a);
  const roomId = [a.id, b.id].sort().join('::');
  rooms.set(a.id, roomId);
  rooms.set(b.id, roomId);
  reportBuffers.set(roomId, []);
  const sharedArtists = sharedArtistKeys(a, b);
  const icebreaker = sharedArtists.length
    ? `You both love ${sharedArtists[0].name.slice(0, 40)} — quick: what does it mean to you?`
    : ICEBREAKERS[Math.floor(Math.random() * ICEBREAKERS.length)];
  const identity = makeIdentity();
  const shared = a.vibe && a.vibe === b.vibe ? a.vibe : null;
  const payload = { ...identity, vibe: shared, sharedArtists: sharedArtists.map((f) => f.name) };
  a.emit('matched', { icebreaker, ...payload, peerCountry: b.country || null });
  b.emit('matched', { icebreaker, ...payload, peerCountry: a.country || null });
}

function pairDirect(visitor, artistSocket, artist) {
  partners.set(visitor.id, artistSocket);
  partners.set(artistSocket.id, visitor);
  const roomId = [visitor.id, artistSocket.id].sort().join('::');
  rooms.set(visitor.id, roomId);
  rooms.set(artistSocket.id, roomId);
  reportBuffers.set(roomId, []);
  visitor.directSession = true;
  artistSocket.directSession = true;

  const identity = makeIdentity();
  const icebreaker = ICEBREAKERS[Math.floor(Math.random() * ICEBREAKERS.length)];
  visitor.emit('matched', {
    icebreaker, ...identity, vibe: null, direct: true,
    peerName: artist.name, peerDiscipline: artist.discipline, peerHue: artist.hue,
    peerCountry: artist.country || null,
  });
  artistSocket.emit('matched', {
    icebreaker, ...identity, vibe: null, direct: true,
    peerName: identity.alias, peerDiscipline: 'anonymous visitor', peerHue: identity.seed % 360,
    peerCountry: visitor.country || null,
  });
}

function tryMatch() {
  if (waiting.length < 2) return;
  waiting = waiting.filter((s) => s.connected);   // purge sockets that died since last sweep
  if (waiting.length < 2) return;
  const tried = new Set();
  while (waiting.length >= 2 && !tried.has(waiting[0])) {
    const a = waiting.shift();
    if (!a.connected) continue;                    // ghost from a disconnect race — skip it
    tried.add(a);
    // Three-pass: shared favorite artist, then shared vibe, then anyone eligible
    let i = waiting.findIndex((b) => b.connected && sharedArtistKeys(a, b).length && !isRecentEx(a, b));
    if (i === -1) i = waiting.findIndex((b) => b.connected && b.vibe && b.vibe === a.vibe && !isRecentEx(a, b));
    if (i === -1) i = waiting.findIndex((b) => b.connected && !isRecentEx(a, b));
    if (i === -1) { waiting.push(a); continue; } // nobody eligible yet -> rotate
    const b = waiting.splice(i, 1)[0];
    pair(a, b);
  }
}

// Periodic sweep so people waiting out a rematch cooldown still get paired
// without needing new traffic to trigger tryMatch().
setInterval(tryMatch, 3000).unref();

/* ---------- Periodic hygiene: drop expired entries so RAM can't grow forever ---------- */
setInterval(() => {
  const now = Date.now();
  for (const [peer, rec] of recentEx) {
    if (now - rec.at > REMATCH_COOLDOWN * 4) recentEx.delete(peer); // Infinity (blocked) never matches this
  }
  for (const [ip, hits] of postcardHits) {
    const fresh = hits.filter((t) => now - t < POSTCARD_WINDOW);
    if (!fresh.length) postcardHits.delete(ip); else postcardHits.set(ip, fresh);
  }
  for (const [ip, hits] of apiHits) {
    const fresh = hits.filter((t) => now - t < API_RATE_WINDOW);
    if (!fresh.length) apiHits.delete(ip); else apiHits.set(ip, fresh);
  }
  for (const [sid, bucket] of rateBuckets) {
    const fresh = bucket.filter((t) => now - t < RATE_WINDOW);
    if (!fresh.length) rateBuckets.delete(sid); else rateBuckets.set(sid, fresh);
  }
}, SWEEP_INTERVAL).unref();

/* ---------- Chat lifecycle ---------- */
function splitPair(socket, reason) {
  const partner = partners.get(socket.id);
  if (!partner) return false;
  const roomId = rooms.get(socket.id);
  const direct = socket.directSession || partner.directSession;

  partners.delete(socket.id);
  partners.delete(partner.id);
  rooms.delete(socket.id);
  rooms.delete(partner.id);
  reportBuffers.delete(roomId); // chat context is gone for good

  if (direct) {
    socket.directSession = false;
    partner.directSession = false;
    socket.emit('session-ended', { reason });
    partner.emit('session-ended', { reason });
    return true; // direct sessions never fall back into the random queue
  }

  const now = Date.now();
  recentEx.set(socket.id, { partner: partner.id, at: now });
  recentEx.set(partner.id, { partner: socket.id, at: now });

  // Notify the abandoned user and drop them back in the queue — if they're still here.
  if (partner.connected) {
    partner.emit('peer-left', { reason });
    enqueue(partner);
    partner.emit('searching');
  }
  tryMatch();
  return false;
}

function removeWaiting(socket) {
  waiting = waiting.filter((s) => s !== socket);
}

function requeueIfRandom(socket, wasDirect) {
  if (wasDirect) return; // session ended via splitPair; client returns to the gallery
  enqueue(socket);
  socket.emit('searching');
  tryMatch();
}

const onlineVisitors = new Map(); // visitorId -> number of live sockets (tabs)
function broadcastOnline() {
  io.emit('online-count', { count: onlineVisitors.size });
}

/* ---------- HTTP error handler (JSON, not stack-trace HTML) ---------- */
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad JSON body' });
  console.error('[http error]', err && err.message);
  res.status(500).json({ error: 'server error' });
});

/* ---------- Socket.io ---------- */
const socketsPerIp = new Map();   // ip -> live socket count
function handshakeIp(h) {
  const fwd = h.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim().slice(0, 64);
  return (h.address || 'unknown').slice(0, 64);
}
io.use((socket, next) => {
  const ip = handshakeIp(socket.handshake);
  socket.clientIp = ip;
  const n = socketsPerIp.get(ip) || 0;
  if (n >= MAX_SOCKETS_PER_IP) return next(new Error('too many connections'));
  socketsPerIp.set(ip, n + 1);
  const token = parseCookies(socket.handshake.headers.cookie).freq_session;
  socket.artist = store.artistForSession(token) || null;
  socket.country = countryFromIp(ip);   // country NAME only — the IP itself is never stored or sent
  const vid = (socket.handshake.headers.cookie || '').match(/(?:^|;\s*)freq_vid=([a-f0-9]{18})/);
  socket.visitorId = (vid && vid[1]) || ('ip:' + ip);   // tabs of one browser share the cookie
  next();
});

io.on('connection', (socket) => {
  onlineVisitors.set(socket.visitorId, (onlineVisitors.get(socket.visitorId) || 0) + 1);
  broadcastOnline();

  socket.on('start', async (data) => {
    const ok = await verifyTurnstile(data && data.turnstileToken, socket.handshake.address);
    if (!ok) { socket.emit('turnstile-failed'); return; }
    if (waiting.length >= MAX_WAITING) { socket.emit('search-unavailable'); return; }
    socket.vibe = (data && typeof data.vibe === 'string' && data.vibe) ? String(data.vibe).slice(0, 32) : null;
    socket.favorites = cleanFavorites(data && data.favorites);
    splitPair(socket, 'Stranger disconnected.'); // re-starting mid-chat = skip
    enqueue(socket);
    socket.emit('searching');
    tryMatch();
  });

  socket.on('next', () => {
    const wasDirect = splitPair(socket, 'Stranger disconnected.');
    requeueIfRandom(socket, wasDirect);
  });

  socket.on('stop', () => { // user cancelled search / went idle
    removeWaiting(socket);
    splitPair(socket, 'Stranger disconnected.');
  });

  socket.on('send-message', (text) => {
    if (typeof text !== 'string') return;
    const clean = text.trim().slice(0, MAX_LEN);
    if (!clean) return;

    const partner = partners.get(socket.id);
    if (!partner) return; // not in a chat; ignore

    // Content filter
    const lower = clean.toLowerCase();
    if (BLOCKED_TERMS.some((t) => lower.includes(t))) {
      addStrike(socket);
      socket.emit('message-rejected', { reason: 'That message was blocked by the content filter.' });
      return;
    }

    // Rate limit
    const now = Date.now();
    const bucket = (rateBuckets.get(socket.id) || []).filter((t) => now - t < RATE_WINDOW);
    if (bucket.length >= RATE_LIMIT) {
      rateBuckets.set(socket.id, bucket);
      addStrike(socket);
      socket.emit('message-rejected', { reason: 'Slow down — you are sending too fast.' });
      return;
    }
    bucket.push(now);
    rateBuckets.set(socket.id, bucket);

    // Link filter
    if (URL_RE.test(clean)) {
      socket.emit('message-rejected', { reason: 'Links are not allowed in this chat.' });
      return;
    }

    partner.emit('message', { text: clean, self: false });
    socket.emit('message', { text: clean, self: true });

    // Last few messages kept in RAM ONLY as context for abuse reports.
    const roomId = rooms.get(socket.id);
    const buf = reportBuffers.get(roomId);
    if (buf) {
      buf.push({ from: socket.id, text: clean, ts: new Date().toISOString() });
      if (buf.length > REPORT_BUFFER) buf.shift();
    }
  });

  socket.on('typing', (isTyping) => {
    if (typeof isTyping !== 'boolean') return;
    const partner = partners.get(socket.id);
    if (partner) partner.emit('peer-typing', { isTyping });
  });

  socket.on('report', ({ reason, note } = {}) => {
    const partner = partners.get(socket.id);
    if (!partner) return;
    const buf = reportBuffers.get(rooms.get(socket.id)) || [];
    store.addReport({
      type: 'chat',
      reason: String(reason || 'no reason given').slice(0, 140),
      note: String(note || '').slice(0, 300),
      target: partner.id,
      context: buf,
    });
    console.warn(`[report] ${socket.id} reported ${partner.id} — ${String(reason || 'no reason given').slice(0, 140)}`);
    socket.emit('report-ack');
  });

  socket.on('block', () => {
    const partner = partners.get(socket.id);
    if (!partner) return;
    const wasDirect = splitPair(socket, 'Stranger has left the chat.');
    // Make sure this pair never re-matches this session (Infinity = never expires)
    recentEx.set(socket.id, { partner: partner.id, at: Infinity });
    recentEx.set(partner.id, { partner: socket.id, at: Infinity });
    requeueIfRandom(socket, wasDirect);
  });

  /* --- direct artist sessions (tune-in) --- */
  socket.on('tune-in', ({ artistId } = {}) => {
    if (typeof artistId !== 'string') return;
    if (socket.artist && socket.artist.id === artistId) return; // no tuning into yourself
    const artist = store.getArtistById(artistId);
    if (!artist) return socket.emit('tune-unavailable', { artistId });

    const targets = [...io.sockets.sockets.values()].filter((s) => s.artist && s.artist.id === artistId);
    if (!targets.length) return socket.emit('tune-unavailable', { artistId });

    const requestId = crypto.randomBytes(9).toString('hex');
    const visitorAlias = makeIdentity().alias;
    const timer = setTimeout(() => {
      if (pendingTune.delete(requestId)) {
        socket.emit('tune-unavailable', { artistId });
        for (const t of targets) t.emit('tune-expired', { requestId });
      }
    }, TUNE_TIMEOUT);
    pendingTune.set(requestId, { visitorId: socket.id, artistId, timer, visitorAlias });

    for (const t of targets) t.emit('tune-request', { requestId, visitorAlias });
  });

  socket.on('tune-response', ({ requestId, accept } = {}) => {
    const pending = pendingTune.get(requestId);
    if (!pending) return;
    if (!socket.artist || socket.artist.id !== pending.artistId) return; // not this artist's call

    clearTimeout(pending.timer);
    pendingTune.delete(requestId);

    const visitor = io.sockets.sockets.get(pending.visitorId);
    if (!accept) {
      if (visitor) visitor.emit('tune-declined', { artistId: pending.artistId });
      return;
    }
    if (!visitor) {
      socket.emit('tune-expired', { requestId });
      return;
    }
    pairDirect(visitor, socket, socket.artist);
  });

  socket.on('disconnect', () => {
    const remaining = (onlineVisitors.get(socket.visitorId) || 1) - 1;
    if (remaining <= 0) onlineVisitors.delete(socket.visitorId); else onlineVisitors.set(socket.visitorId, remaining);
    const ip = socket.clientIp;
    if (ip) {
      const n = (socketsPerIp.get(ip) || 1) - 1;
      if (n <= 0) socketsPerIp.delete(ip); else socketsPerIp.set(ip, n);
    }
    removeWaiting(socket);
    // cancel any pending tune-in this socket opened
    for (const [reqId, p] of pendingTune) {
      if (p.visitorId === socket.id) {
        clearTimeout(p.timer);
        pendingTune.delete(reqId);
        for (const s of io.sockets.sockets.values()) {
          if (s.artist && s.artist.id === p.artistId) s.emit('tune-expired', { requestId: reqId });
        }
      }
    }
    splitPair(socket, 'Stranger disconnected.');
    rateBuckets.delete(socket.id);
    recentEx.delete(socket.id);
    strikes.delete(socket.id);
    broadcastOnline();
  });
});

function shutdown(signal) {
  console.log(`[shutdown] ${signal} received — flushing state and closing`);
  try { store.flushSync(); } catch (e) { console.error('[shutdown] flush failed:', e.message); }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`http://localhost:${PORT}`));
