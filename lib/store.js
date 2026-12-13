// Tiny JSON-file store. Single-process, atomic async saves.
// Swap for SQLite/Postgres before heavy real traffic.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'freq.json');
// flat-layout fallback — also finds seeds at the repo root
const SEED_DIR = fs.existsSync(path.join(__dirname, '..', 'assets', 'seeds'))
  ? path.join(__dirname, '..', 'assets', 'seeds')
  : path.join(__dirname, '..');

const DEFAULT = { artists: [], artworks: [], postcards: [], sessions: [], reports: [] };

let db = null;
let saveTimer = null;
let flushing = false;
let pendingFlush = false;
const TMP_PATH = DB_PATH + '.tmp';

function load() {
  if (db) return db;
  fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
  try {
    db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    for (const k of Object.keys(DEFAULT)) if (!Array.isArray(db[k])) db[k] = [];
  } catch (e) {
    db = JSON.parse(JSON.stringify(DEFAULT));
    seed();
    persistSync();
  }
  // one-time backfill: older DBs lack artist.country
  const COUNTRY_BY_HANDLE = { 'mira-voss': 'Sweden', 'ketan-rao': 'India', 'iris-lindt': 'Switzerland' };
  let touched = false;
  for (const a of db.artists) {
    if (!a.country && COUNTRY_BY_HANDLE[a.handle]) { a.country = COUNTRY_BY_HANDLE[a.handle]; touched = true; }
  }
  if (touched) scheduleSave();
  return db;
}

// Atomic async save: write tmp file, then rename over the real one.
// Serialized — the event loop never blocks on stringification in production.
async function flush() {
  if (flushing) { pendingFlush = true; return; }
  flushing = true;
  try {
    const data = JSON.stringify(db);
    await fsp.writeFile(TMP_PATH, data);
    await fsp.rename(TMP_PATH, DB_PATH);
  } catch (e) {
    console.error('[store] save failed:', e.message);
  } finally {
    flushing = false;
    if (pendingFlush) { pendingFlush = false; scheduleSave(); }
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}

// Best-effort sync save for graceful shutdown paths only.
function persistSync() {
  try { fs.writeFileSync(TMP_PATH, JSON.stringify(db)); fs.renameSync(TMP_PATH, DB_PATH); }
  catch (e) { console.error('[store] sync save failed:', e.message); }
}

const id = () => crypto.randomBytes(9).toString('hex');

function seed() {
  // Three fictional demo artists with generated artworks so the gallery isn't empty.
  const mira = { id: id(), name: 'Mira Voss', handle: 'mira-voss', discipline: 'Painting',
    bio: 'Oil painter chasing the exact color of 4 a.m. Usually broken and usually worth it.',
    hue: 18, country: 'Sweden', createdAt: Date.now() - 86400000 * 40, demo: true };
  const ketan = { id: id(), name: 'Ketan Rao', handle: 'ketan-rao', discipline: 'Photography',
    bio: 'Street frames from the monsoon side of the city. Wet asphalt is my love language.',
    hue: 200, country: 'India', createdAt: Date.now() - 86400000 * 25, demo: true };
  const iris = { id: id(), name: 'Iris Lindt', handle: 'iris-lindt', discipline: 'Illustration',
    bio: 'Riso-print daydreams and field guides for imaginary birds.',
    hue: 280, country: 'Switzerland', createdAt: Date.now() - 86400000 * 12, demo: true };
  db.artists.push(mira, ketan, iris);

  const works = [
    [mira.id, 'Kings of 4 AM', 'seed-1.jpg'],
    [mira.id, 'Gesture No. 9', 'seed-3.jpg'],
    [ketan.id, 'Monsoon, Bazaar Lane', 'seed-2.jpg'],
    [ketan.id, 'Impulse Portrait', 'seed-5.jpg'],
    [iris.id, 'Field Guide: the Safran Wren', 'seed-4.jpg'],
    [iris.id, 'Ridge Study at Dusk', 'seed-6.jpg'],
  ];
  let t = Date.now() - 86400000 * 30;
  for (const [artistId, title, file] of works) {
    try {
      fs.copyFileSync(path.join(SEED_DIR, file), path.join(DATA_DIR, 'uploads', file));
    } catch (e) {
      console.warn('[store] seed image missing:', file);
    }
    db.artworks.push({ id: id(), artistId, title, file, createdAt: t });
    t += 86400000 * 5;
  }
  console.log('[store] seeded 3 demo artists + 6 artworks');
}

/* ---------- moderation reports (persisted) ---------- */
function addReport(entry) {
  const r = { id: id(), createdAt: Date.now(), ...entry };
  db.reports.push(r);
  if (db.reports.length > 1000) db.reports = db.reports.slice(-1000);
  scheduleSave();
  return r;
}
function listReports(limit) {
  return db.reports.slice(-(limit || 100)).reverse();
}
function dismissReport(reportId) {
  const before = db.reports.length;
  db.reports = db.reports.filter((r) => r.id !== reportId);
  scheduleSave();
  return before !== db.reports.length;
}
function getArtworkById(artworkId) {
  return db.artworks.find((w) => w.id === artworkId) || null;
}
function deleteArtworkAny(artworkId) {
  const i = db.artworks.findIndex((w) => w.id === artworkId);
  if (i === -1) return null;
  const [w] = db.artworks.splice(i, 1);
  scheduleSave();
  return w;
}

function stats() {
  return {
    artists: db.artists.length,
    artworks: db.artworks.length,
    postcards: db.postcards.length,
    reports: db.reports.length,
    dbBytes: (() => { try { return fs.statSync(DB_PATH).size; } catch (e) { return 0; } })(),
  };
}

/* ---------- queries ---------- */
function publicArtist(a) {
  if (!a) return null;
  const { id, name, handle, discipline, bio, hue, createdAt, country } = a;
  const out = { id, name, handle, discipline, bio, hue, createdAt };
  if (country) out.country = country;
  return out;
}

function listArtworks() {
  const artists = new Map(db.artists.map((a) => [a.id, a]));
  return db.artworks
    .slice()
    .sort((x, y) => y.createdAt - x.createdAt)
    .map((w) => ({ ...w, artist: publicArtist(artists.get(w.artistId)) }))
    .filter((w) => w.artist);
}

function getArtistById(artistId) {
  return db.artists.find((a) => a.id === artistId) || null;
}

function getArtistWorks(artistId) {
  return db.artworks.filter((w) => w.artistId === artistId).sort((a, b) => b.createdAt - a.createdAt);
}

function createArtist({ name, handle, discipline, bio, pwHash, salt, country }) {
  const artist = { id: id(), name, handle, discipline, bio: bio || '', hue: Math.floor(Math.random() * 360),
    createdAt: Date.now(), pwHash, salt, demo: false };
  if (country) artist.country = String(country).slice(0, 40);
  db.artists.push(artist);
  scheduleSave();
  return artist;
}

function findArtistByHandle(handle) {
  return db.artists.find((a) => a.handle === String(handle || '').toLowerCase()) || null;
}

function addArtwork(artistId, title, file) {
  const w = { id: id(), artistId, title: String(title).slice(0, 80), file, createdAt: Date.now() };
  db.artworks.push(w);
  scheduleSave();
  return w;
}

function deleteArtwork(artistId, artworkId) {
  const i = db.artworks.findIndex((w) => w.id === artworkId && w.artistId === artistId);
  if (i === -1) return null;
  const [w] = db.artworks.splice(i, 1);
  scheduleSave();
  return w;
}

function addPostcard(artistId, message) {
  const p = { id: id(), artistId, message: String(message).slice(0, 300), createdAt: Date.now() };
  db.postcards.push(p);
  scheduleSave();
  return p;
}

function listPostcards(artistId) {
  return db.postcards.filter((p) => p.artistId === artistId).sort((a, b) => b.createdAt - a.createdAt);
}

function createSession(artistId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions.push({ token, artistId, createdAt: Date.now() });
  // keep the session table tiny
  if (db.sessions.length > 500) db.sessions = db.sessions.slice(-500);
  scheduleSave();
  return token;
}

function artistForSession(token) {
  if (!token) return null;
  const s = db.sessions.find((s) => s.token === token);
  return s ? getArtistById(s.artistId) : null;
}

function deleteSession(token) {
  db.sessions = db.sessions.filter((s) => s.token !== token);
  scheduleSave();
}

module.exports = {
  load, listArtworks, getArtistById, getArtistWorks, getArtworkById, deleteArtworkAny,
  createArtist, findArtistByHandle, addArtwork, deleteArtwork,
  addPostcard, listPostcards, createSession, artistForSession, deleteSession, publicArtist,
  addReport, listReports, dismissReport,
  stats, flushSync: persistSync,
};
