'use strict';
/*
 * Paper Master - Local Group Competition Server
 * Express 5 + CommonJS. No other runtime dependencies.
 * Data is stored as plain files under ./data (see README.md).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ROOMS_DIR = path.join(DATA_DIR, 'rooms');
const PAPERS_DIR = path.join(__dirname, 'papers');
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PARTICIPANTS = Number(process.env.MAX_PARTICIPANTS) || 500;
const CONNECTED_WINDOW_MS = 10000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

fs.mkdirSync(ROOMS_DIR, { recursive: true });
fs.mkdirSync(PAPERS_DIR, { recursive: true });

/* ---------- small helpers ---------- */
function randomString(len) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}
function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function writeNew(file, data) { // fails if file already exists: never overwrites
  const fd = fs.openSync(file, 'wx');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
const fail = (res, status, error, code) => res.status(status).json({ error, code: code || 'ERROR' });

/* ---------- admin key (host password) ---------- */
const keyFile = path.join(DATA_DIR, 'admin.key');
let ADMIN_KEY;
if (fs.existsSync(keyFile)) {
  ADMIN_KEY = fs.readFileSync(keyFile, 'utf8').trim();
} else {
  ADMIN_KEY = randomString(10);
  fs.writeFileSync(keyFile, ADMIN_KEY + '\n', { mode: 0o600 });
}
function isAdmin(req) {
  const k = req.get('x-admin-key') || req.query.key;
  return typeof k === 'string' && k.length > 0 && safeEq(k, ADMIN_KEY);
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return fail(res, 401, 'Host key missing or wrong.', 'BAD_ADMIN');
  next();
}

/* ---------- room storage ---------- */
// entry = { meta, subs: Map(pid -> submission), seen: Map(pid -> lastSeenMs) }
const rooms = new Map();
const roomDir = (code) => path.join(ROOMS_DIR, code);
const saveMeta = (e) => writeAtomic(path.join(roomDir(e.meta.code), 'room.json'), JSON.stringify(e.meta, null, 2));
const paperPath = (code) => path.join(roomDir(code), 'paper.pdf');

function logLate(entry, info) {
  try { fs.appendFileSync(path.join(roomDir(entry.meta.code), 'rejected.jsonl'), JSON.stringify(info) + '\n'); }
  catch (e) { console.error('Could not log rejected attempt:', e.message); }
}

function loadRooms() {
  for (const code of fs.readdirSync(ROOMS_DIR)) {
    try {
      const dir = roomDir(code);
      const mf = path.join(dir, 'room.json');
      if (!fs.existsSync(mf)) continue;
      const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
      const subs = new Map();
      const sdir = path.join(dir, 'submissions');
      if (fs.existsSync(sdir)) {
        for (const f of fs.readdirSync(sdir)) {
          if (!f.endsWith('.json')) continue;
          try { const s = JSON.parse(fs.readFileSync(path.join(sdir, f), 'utf8')); subs.set(s.pid, s); }
          catch (e) { console.error('Skipping unreadable submission', code, f, e.message); }
        }
      }
      const entry = { meta, subs, seen: new Map() };
      rooms.set(code, entry);
      refresh(entry);
    } catch (e) { console.error('Could not load room', code, e.message); }
  }
}

function endRoom(entry, status, reason, extra) {
  const m = entry.meta;
  m.status = status;
  m.endedAt = Date.now();
  m.endReason = reason;
  if (extra) Object.assign(m, extra);
  saveMeta(entry);
}
// The server is the only clock. Called on every request and once per second.
function refresh(entry) {
  const m = entry.meta;
  if (m.status === 'running' && Date.now() >= m.endsAt) endRoom(entry, 'ended', 'time_up');
}

/* ---------- answer key / scoring ---------- */
function parseKey(input, n, opts) {
  if (input == null || input === '') return null;
  const tokens = Array.isArray(input) ? input.map(String) : String(input).split(/[\s,;]+/).filter((t) => t !== '');
  if (tokens.length !== n) throw new Error('Answer key must have exactly ' + n + ' entries (use - for a question with no key). You gave ' + tokens.length + '.');
  return tokens.map((t) => {
    t = t.trim().toUpperCase();
    if (t === '' || t === '-' || t === '?') return null;
    const idx = t.charCodeAt(0) - 65;
    if (t.length !== 1 || idx < 0 || idx >= opts) throw new Error('Answer key entry "' + t + '" is not a letter from A to ' + String.fromCharCode(64 + opts) + '.');
    return idx;
  });
}
function score(meta, answers) {
  if (!meta.answerKey) return { score: null, outOf: null };
  let s = 0, total = 0;
  meta.answerKey.forEach((k, i) => { if (k !== null) { total++; if (answers[i] === k) s++; } });
  return { score: s, outOf: total };
}
const letter = (i) => (i == null ? '' : String.fromCharCode(65 + i));

/* ---------- express setup ---------- */
const app = express();
app.disable('x-powered-by');
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));

function getRoom(req, res, next) {
  const code = String(req.params.code || '').toUpperCase();
  const entry = rooms.get(code);
  if (!entry) return fail(res, 404, 'Room not found. Check the room code.', 'NO_ROOM');
  refresh(entry);
  req.entry = entry;
  next();
}
function findParticipant(entry, pid, token) {
  if (typeof pid !== 'string' || typeof token !== 'string') return null;
  const p = entry.meta.participants.find((x) => x.id === pid);
  return p && safeEq(p.token, token) ? p : null;
}

/* ---------- info & papers (host) ---------- */
app.get('/api/info', requireAdmin, (req, res) => {
  res.json({ addresses: localAddresses(), port: PORT });
});
app.get('/api/papers', requireAdmin, (req, res) => {
  const files = fs.readdirSync(PAPERS_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
  res.json({ papers: files });
});

/* ---------- rooms (host) ---------- */
app.get('/api/rooms', requireAdmin, (req, res) => {
  const list = [...rooms.values()].map((e) => { refresh(e); const m = e.meta; return { code: m.code, title: m.title, status: m.status, createdAt: m.createdAt, participants: m.participants.length, submissions: e.subs.size }; });
  list.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ rooms: list });
});

app.post('/api/rooms', requireAdmin, (req, res) => {
  const b = req.body || {};
  const title = cleanText(b.title, 80) || 'Competition';
  const durationMinutes = Number(b.durationMinutes);
  const numQuestions = Number(b.numQuestions);
  const numOptions = b.numOptions == null || b.numOptions === '' ? 4 : Number(b.numOptions);
  if (!(durationMinutes >= 0.1 && durationMinutes <= 600)) return fail(res, 400, 'Duration must be between 1 and 600 minutes.', 'BAD_DURATION');
  if (!Number.isInteger(numQuestions) || numQuestions < 1 || numQuestions > 300) return fail(res, 400, 'Number of questions must be a whole number from 1 to 300.', 'BAD_QUESTIONS');
  if (!Number.isInteger(numOptions) || numOptions < 2 || numOptions > 8) return fail(res, 400, 'Options per question must be 2 to 8.', 'BAD_OPTIONS');
  let answerKey = null;
  try { answerKey = parseKey(b.answerKey, numQuestions, numOptions); } catch (e) { return fail(res, 400, e.message, 'BAD_KEY'); }

  let code;
  do { code = randomString(6); } while (rooms.has(code) || fs.existsSync(roomDir(code)));

  let paperName = null;
  if (b.paperName) {
    const base = path.basename(String(b.paperName));
    const src = path.join(PAPERS_DIR, base);
    if (base !== b.paperName || !base.toLowerCase().endsWith('.pdf') || !fs.existsSync(src)) return fail(res, 400, 'That paper is not in the papers folder.', 'BAD_PAPER');
    fs.mkdirSync(path.join(roomDir(code), 'submissions'), { recursive: true });
    fs.copyFileSync(src, paperPath(code));
    paperName = base;
  } else {
    fs.mkdirSync(path.join(roomDir(code), 'submissions'), { recursive: true });
  }
  const meta = {
    code, title, createdAt: Date.now(), status: 'lobby',
    durationSec: Math.round(durationMinutes * 60), startedAt: null, endsAt: null, endedAt: null, endReason: null,
    numQuestions, numOptions, answerKey, hasPaper: !!paperName, paperName,
    endOnFirstSubmission: b.endOnFirstSubmission !== false,
    firstSubmitterName: null, participants: []
  };
  const entry = { meta, subs: new Map(), seen: new Map() };
  rooms.set(code, entry);
  saveMeta(entry);
  res.status(201).json({ code, status: meta.status });
});

app.post('/api/rooms/:code/paper', requireAdmin, getRoom, express.raw({ type: () => true, limit: MAX_PDF_BYTES }), (req, res) => {
  const m = req.entry.meta;
  if (m.status !== 'lobby') return fail(res, 409, 'The paper can only be changed before the competition starts.', 'NOT_LOBBY');
  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length < 8 || body.slice(0, 5).toString('latin1') !== '%PDF-') return fail(res, 400, 'That file is not a valid PDF.', 'BAD_PDF');
  writeAtomic(paperPath(m.code), body);
  m.hasPaper = true;
  m.paperName = cleanText(req.query.name, 100) || 'paper.pdf';
  saveMeta(req.entry);
  res.json({ ok: true, bytes: body.length });
});

app.post('/api/rooms/:code/key', requireAdmin, getRoom, (req, res) => {
  const m = req.entry.meta;
  try { m.answerKey = parseKey((req.body || {}).answerKey, m.numQuestions, m.numOptions); } catch (e) { return fail(res, 400, e.message, 'BAD_KEY'); }
  saveMeta(req.entry);
  res.json({ ok: true, hasKey: !!m.answerKey });
});

app.post('/api/rooms/:code/start', requireAdmin, getRoom, (req, res) => {
  const e = req.entry, m = e.meta;
  if (m.status !== 'lobby') return fail(res, 409, 'This competition has already started or ended.', 'NOT_LOBBY');
  if (!m.hasPaper || !fs.existsSync(paperPath(m.code))) return fail(res, 409, 'Upload or select a PDF paper first.', 'NO_PAPER');
  m.status = 'running';
  m.startedAt = Date.now();
  m.endsAt = m.startedAt + m.durationSec * 1000;
  saveMeta(e);
  res.json({ ok: true, startedAt: m.startedAt, endsAt: m.endsAt });
});

function hostEnd(status) {
  return (req, res) => {
    const e = req.entry, m = e.meta;
    if (m.status !== 'lobby' && m.status !== 'running') return fail(res, 409, 'This competition is already finished.', 'ALREADY_ENDED');
    endRoom(e, status, status === 'cancelled' ? 'host_cancelled' : 'host_ended');
    res.json({ ok: true, status: m.status });
  };
}
app.post('/api/rooms/:code/end', requireAdmin, getRoom, hostEnd('ended'));
app.post('/api/rooms/:code/cancel', requireAdmin, getRoom, hostEnd('cancelled'));

/* ---------- participants ---------- */
app.post('/api/rooms/:code/join', getRoom, (req, res) => {
  const e = req.entry, m = e.meta;
  if (m.status === 'ended' || m.status === 'cancelled') return fail(res, 409, 'This competition is already over.', 'ENDED');
  const name = cleanText((req.body || {}).name, 40);
  if (!name) return fail(res, 400, 'Please enter your name or ID.', 'BAD_NAME');
  if (m.participants.length >= MAX_PARTICIPANTS) return fail(res, 409, 'Room is full.', 'ROOM_FULL');
  if (m.participants.some((p) => p.name.toLowerCase() === name.toLowerCase())) return fail(res, 409, 'That name is already used in this room. Add a number or initial to make it unique.', 'NAME_TAKEN');
  const p = { id: crypto.randomBytes(8).toString('hex'), token: crypto.randomBytes(16).toString('hex'), name, joinedAt: Date.now() };
  m.participants.push(p);
  e.seen.set(p.id, Date.now());
  saveMeta(e);
  res.status(201).json({ pid: p.id, token: p.token, name: p.name, code: m.code });
});

app.get('/api/rooms/:code/state', getRoom, (req, res) => {
  const e = req.entry, m = e.meta, now = Date.now();
  const out = {
    serverNow: now, code: m.code, title: m.title, status: m.status, durationSec: m.durationSec,
    startedAt: m.startedAt, endsAt: m.endsAt, endedAt: m.endedAt, endReason: m.endReason,
    numQuestions: m.numQuestions, numOptions: m.numOptions, hasPaper: m.hasPaper,
    participantCount: m.participants.length, submissionCount: e.subs.size
  };
  if (isAdmin(req)) {
    out.admin = true;
    out.paperName = m.paperName;
    out.hasKey = !!m.answerKey;
    out.endOnFirstSubmission = m.endOnFirstSubmission;
    out.firstSubmitterName = m.firstSubmitterName;
    out.participants = m.participants.map((p) => {
      const s = e.subs.get(p.id);
      return { id: p.id, name: p.name, connected: now - (e.seen.get(p.id) || 0) < CONNECTED_WINDOW_MS, submitted: !!s, submittedAt: s ? s.receivedAt : null };
    });
    return res.json(out);
  }
  const p = findParticipant(e, req.query.pid, req.query.token);
  if (!p) return fail(res, 401, 'Your session was not recognised. Please join again.', 'BAD_SESSION');
  e.seen.set(p.id, now);
  const s = e.subs.get(p.id);
  out.me = { name: p.name, submitted: !!s, submittedAt: s ? s.receivedAt : null };
  if (m.status === 'ended' && m.endReason === 'first_submission') out.firstSubmitterName = m.firstSubmitterName;
  res.json(out);
});

app.get('/api/rooms/:code/paper', getRoom, (req, res) => {
  const e = req.entry;
  if (!isAdmin(req) && !findParticipant(e, req.query.pid, req.query.token)) return fail(res, 401, 'Not allowed.', 'BAD_SESSION');
  if (!e.meta.hasPaper || (!isAdmin(req) && e.meta.status === 'lobby')) return fail(res, 409, 'The paper is not available yet.', 'NO_PAPER');
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'inline; filename="paper.pdf"');
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(paperPath(e.meta.code), (err) => { if (err && !res.headersSent) fail(res, 404, 'Paper file missing on server.', 'NO_PAPER'); });
});

/* ---------- submission ---------- */
// Node runs this handler to completion without interruption, so simultaneous
// requests are processed strictly one after another: no race conditions.
app.post('/api/rooms/:code/submit', getRoom, (req, res) => {
  const e = req.entry, m = e.meta, b = req.body || {};
  const p = findParticipant(e, b.pid, b.token);
  if (!p) return fail(res, 401, 'Your session was not recognised. Please rejoin.', 'BAD_SESSION');
  e.seen.set(p.id, Date.now());

  const existing = e.subs.get(p.id);
  if (existing) return res.json({ ok: true, duplicate: true, receivedAt: existing.receivedAt, submissionId: existing.id });

  if (m.status === 'lobby') return fail(res, 409, 'The competition has not started yet.', 'NOT_STARTED');
  if (m.status !== 'running') {
    logLate(e, { pid: p.id, name: p.name, at: Date.now(), status: m.status, answers: b.answers });
    return fail(res, 409, 'The competition has ended. Your submission was not accepted.', 'ENDED');
  }
  const sid = String(b.submissionId || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sid)) return fail(res, 400, 'Bad submission id.', 'BAD_SUBMISSION');
  const a = b.answers;
  if (!Array.isArray(a) || a.length !== m.numQuestions || !a.every((x) => x === null || (Number.isInteger(x) && x >= 0 && x < m.numOptions))) {
    return fail(res, 400, 'Answers are not in the expected format.', 'BAD_ANSWERS');
  }
  const now = Date.now();
  const sub = { id: sid, pid: p.id, name: p.name, answers: a, receivedAt: now, elapsedMs: now - m.startedAt };
  try { writeNew(path.join(roomDir(m.code), 'submissions', p.id + '.json'), JSON.stringify(sub, null, 2)); }
  catch (err) { console.error('Write failed', err); return fail(res, 500, 'Server could not save your answers. Try again.', 'SAVE_FAILED'); }
  e.subs.set(p.id, sub);
  if (m.endOnFirstSubmission) endRoom(e, 'ended', 'first_submission', { firstSubmitterName: p.name });
  res.json({ ok: true, duplicate: false, receivedAt: now, submissionId: sid });
});

/* ---------- results & export (host) ---------- */
function buildResults(e) {
  const m = e.meta;
  const rows = [...e.subs.values()].map((s) => ({ pid: s.pid, name: s.name, answers: s.answers, receivedAt: s.receivedAt, elapsedMs: s.elapsedMs, ...score(m, s.answers) }));
  rows.sort((x, y) => ((y.score || 0) - (x.score || 0)) || (x.receivedAt - y.receivedAt));
  rows.forEach((r, i) => { r.rank = i + 1; });
  const missing = m.participants.filter((p) => !e.subs.has(p.id)).map((p) => p.name);
  return { code: m.code, title: m.title, status: m.status, endReason: m.endReason, numQuestions: m.numQuestions, hasKey: !!m.answerKey, submissions: rows, notSubmitted: missing };
}
app.get('/api/rooms/:code/results', requireAdmin, getRoom, (req, res) => res.json(buildResults(req.entry)));

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // block spreadsheet formula injection
  return '"' + s.replace(/"/g, '""') + '"';
}
app.get('/api/rooms/:code/export.csv', requireAdmin, getRoom, (req, res) => {
  const r = buildResults(req.entry), n = r.numQuestions;
  const head = ['Rank', 'Name', 'Submitted at', 'Seconds from start', 'Score', 'Out of'];
  for (let i = 1; i <= n; i++) head.push('Q' + i);
  const lines = [head.map(csvCell).join(',')];
  r.submissions.forEach((s) => lines.push([s.rank, s.name, new Date(s.receivedAt).toISOString(), Math.round(s.elapsedMs / 1000), s.score, s.outOf].concat(s.answers.map(letter)).map(csvCell).join(',')));
  r.notSubmitted.forEach((name) => lines.push(['', name, 'NO SUBMISSION'].map(csvCell).join(',')));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="results-' + r.code + '.csv"');
  res.send('\ufeff' + lines.join('\r\n') + '\r\n');
});

/* ---------- errors ---------- */
app.use('/api', (req, res) => fail(res, 404, 'Unknown API route.', 'NOT_FOUND'));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return fail(res, 413, 'Upload too large (limit 25 MB).', 'TOO_LARGE');
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return fail(res, 400, 'Invalid request body.', 'BAD_JSON');
  console.error(err);
  if (res.headersSent) return next(err);
  fail(res, 500, 'Unexpected server error.', 'SERVER');
});

/* ---------- start ---------- */
function localAddresses() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) for (const i of ifs[name]) if (i.family === 'IPv4' && !i.internal) out.push({ name, address: i.address });
  } catch (e) { /* Termux/Android can block this call; user reads the IP from Wi-Fi/hotspot settings */ }
  return out;
}

loadRooms();
setInterval(() => { for (const e of rooms.values()) { try { refresh(e); } catch (err) { console.error(err); } } }, 1000);

app.listen(PORT, HOST, () => {
  console.log('Paper Master competition server running on port ' + PORT);
  console.log('Host key (password for /host): ' + ADMIN_KEY);
  const addrs = localAddresses();
  if (addrs.length) addrs.forEach((a) => console.log('  Students open: http://' + a.address + ':' + PORT + '   (' + a.name + ')'));
  else console.log('  Could not detect IP automatically. Read it from your hotspot/Wi-Fi settings.');
  console.log('  Host page on this phone: http://localhost:' + PORT + '/host');
});
