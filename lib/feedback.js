// freq — visitor feedback inbox: 1–5 star rating + optional short comment.
// Persisted as plain JSON at <DATA_DIR>/feedback.json so it survives restarts
// (and the /app/data volume on deploys). Entries hold ONLY:
//   { rating: 1..5, comment: string (≤300, may be empty), date: ISO string }
// No IPs, no fingerprints, no timestamps beyond the date — deliberately.
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'feedback.json');
const TMP = FILE + '.tmp';

function valid(e) {
  if (!e || typeof e !== 'object') return false;
  const r = Number(e.rating);
  return Number.isInteger(r) && r >= 1 && r <= 5
    && typeof e.comment === 'string' && e.comment.length <= 300
    && typeof e.date === 'string' && e.date.length >= 10;
}

let entries = [];
try {
  const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (Array.isArray(parsed)) entries = parsed.filter(valid);
} catch (e) {
  if (e.code !== 'ENOENT') console.error('[feedback] could not read feedback.json — starting empty:', e.message);
}

function persist() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TMP, JSON.stringify(entries, null, 1));
    fs.renameSync(TMP, FILE);
    return true;
  } catch (e) {
    console.error('[feedback] save failed:', e.message);
    return false;
  }
}

function add({ rating, comment }) {
  const entry = {
    rating: Number(rating),
    comment: String(comment == null ? '' : comment).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, 300),
    date: new Date().toISOString(),
  };
  if (!valid(entry)) return null;
  entries.push(entry);
  return persist() ? entry : null;
}

function all() { return entries.slice(); }

function stats() {
  const total = entries.length;
  const dist = [0, 0, 0, 0, 0]; // index 0 -> 1 star … index 4 -> 5 stars
  let sum = 0;
  for (const e of entries) { dist[e.rating - 1] += 1; sum += e.rating; }
  return { total, average: total ? sum / total : 0, dist };
}

module.exports = { add, all, stats };
