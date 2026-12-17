'use strict';
// Starts a private copy of the server (port 3100, temporary data folder) and checks the rules.
// Run with: npm test      (your real data folder is never touched)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3100, BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-test-'));
let child, KEY, passed = 0, failed = 0;

function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); } else { failed++; console.log('  FAIL ' + name + (extra ? ' -> ' + JSON.stringify(extra) : '')); }
}
function startServer() {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: DATA }), stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (d) => { if (String(d).includes('running on port')) resolve(); });
    child.on('error', reject);
    setTimeout(() => reject(new Error('server did not start')), 10000);
  });
}
const stop = () => new Promise((r) => { child.once('exit', r); child.kill(); });
async function call(method, url, body, headers) {
  const h = Object.assign({ 'x-admin-key': KEY }, headers || {});
  let b;
  if (body !== undefined && !Buffer.isBuffer(body)) { h['content-type'] = 'application/json'; b = JSON.stringify(body); } else b = body;
  const r = await fetch(BASE + url, { method, headers: h, body: b });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
async function join(code, name) { return (await call('POST', '/api/rooms/' + code + '/join', { name }, { 'x-admin-key': '' })).json; }
const sub = (code, p, ans, sid) => call('POST', '/api/rooms/' + code + '/submit', { pid: p.pid, token: p.token, submissionId: sid || ('sid-' + p.pid), answers: ans }, { 'x-admin-key': '' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await startServer();
  KEY = fs.readFileSync(path.join(DATA, 'admin.key'), 'utf8').trim();
  console.log('Room creation & upload');
  check('create without host key is refused', (await call('POST', '/api/rooms', { durationMinutes: 5, numQuestions: 4 }, { 'x-admin-key': 'wrong' })).status === 401);
  check('bad duration refused', (await call('POST', '/api/rooms', { durationMinutes: 0, numQuestions: 4 })).status === 400);
  check('bad answer key length refused', (await call('POST', '/api/rooms', { durationMinutes: 5, numQuestions: 4, answerKey: 'A,B' })).status === 400);
  const c = await call('POST', '/api/rooms', { title: 'T', durationMinutes: 5, numQuestions: 4, answerKey: 'A,B,C,D' });
  check('room created', c.status === 201 && /^[A-Z0-9]{6}$/.test(c.json.code), c.json);
  const code = c.json.code;
  check('non-PDF upload refused', (await call('POST', '/api/rooms/' + code + '/paper', Buffer.from('hello world, not a pdf'))).status === 400);
  check('start without paper refused', (await call('POST', '/api/rooms/' + code + '/start')).status === 409);
  check('PDF upload ok', (await call('POST', '/api/rooms/' + code + '/paper?name=x.pdf', PDF, { 'content-type': 'application/pdf' })).status === 200);

  console.log('Joining (50 students)');
  const ps = [];
  for (let i = 1; i <= 50; i++) ps.push(await join(code, 'Student ' + i));
  check('50 participants joined', ps.every((p) => p && p.pid && p.token));
  check('duplicate name refused', (await call('POST', '/api/rooms/' + code + '/join', { name: 'student 1' }, { 'x-admin-key': '' })).status === 409);
  check('submit before start refused', (await sub(code, ps[0], [0, 1, 2, 3])).status === 409);
  check('paper hidden before start', (await call('GET', '/api/rooms/' + code + '/paper?pid=' + ps[0].pid + '&token=' + ps[0].token, undefined, { 'x-admin-key': '' })).status === 409);

  console.log('Competition: simultaneous submissions');
  check('start ok', (await call('POST', '/api/rooms/' + code + '/start')).status === 200);
  const st = await call('GET', '/api/rooms/' + code + '/state?pid=' + ps[0].pid + '&token=' + ps[0].token, undefined, { 'x-admin-key': '' });
  check('participant sees running state + server time', st.json.status === 'running' && st.json.endsAt > st.json.serverNow, st.json);
  const pdf = await call('GET', '/api/rooms/' + code + '/paper?pid=' + ps[0].pid + '&token=' + ps[0].token, undefined, { 'x-admin-key': '' });
  check('participant can download PDF', pdf.status === 200 && pdf.text.startsWith('%PDF-'));
  check('wrong token cannot download PDF', (await call('GET', '/api/rooms/' + code + '/paper?pid=' + ps[0].pid + '&token=bad', undefined, { 'x-admin-key': '' })).status === 401);
  check('malformed answers refused', (await sub(code, ps[0], [0, 1])).status === 400);
  const results = await Promise.all(ps.slice(0, 20).map((p) => sub(code, p, [0, 1, 2, 3])));
  const accepted = results.filter((r) => r.status === 200 && r.json.duplicate === false);
  check('exactly one of 20 simultaneous submissions accepted', accepted.length === 1, results.map((r) => r.status));
  check('all others rejected as ended', results.filter((r) => r.status === 409 && r.json.code === 'ENDED').length === 19);
  const winnerIdx = results.findIndex((r) => r.status === 200);
  const again = await sub(code, ps[winnerIdx], [3, 3, 3, 3], 'another-id-123');
  check('duplicate submit returns original, does not overwrite', again.status === 200 && again.json.duplicate === true);
  check('late submit by another student refused', (await sub(code, ps[30], [0, 0, 0, 0])).status === 409);
  const res = await call('GET', '/api/rooms/' + code + '/results');
  check('results hold one submission with full score', res.json.submissions.length === 1 && res.json.submissions[0].score === 4, res.json);
  check('answers not overwritten', JSON.stringify(res.json.submissions[0].answers) === '[0,1,2,3]');
  const csv = await call('GET', '/api/rooms/' + code + '/export.csv');
  check('CSV export works', csv.status === 200 && csv.text.includes('Student') && csv.text.includes('NO SUBMISSION'));
  check('results need host key', (await call('GET', '/api/rooms/' + code + '/results', undefined, { 'x-admin-key': 'nope' })).status === 401);

  console.log('Restart / persistence');
  await stop(); await startServer();
  const res2 = await call('GET', '/api/rooms/' + code + '/results');
  check('submission survives restart', res2.json.submissions.length === 1 && res2.json.status === 'ended', res2.json);
  const dup2 = await sub(code, ps[winnerIdx], [3, 3, 3, 3], 'x-another-id');
  check('participant session survives restart + retry is idempotent', dup2.status === 200 && dup2.json.duplicate === true);

  console.log('Mode: everyone may submit until host ends');
  const c2 = await call('POST', '/api/rooms', { title: 'Multi', durationMinutes: 5, numQuestions: 2, endOnFirstSubmission: false });
  const code2 = c2.json.code;
  await call('POST', '/api/rooms/' + code2 + '/paper', PDF, { 'content-type': 'application/pdf' });
  const a = await join(code2, 'A'), b = await join(code2, 'B'), d = await join(code2, 'D');
  await call('POST', '/api/rooms/' + code2 + '/start');
  check('first submit accepted', (await sub(code2, a, [0, 1])).status === 200);
  check('second submit accepted too', (await sub(code2, b, [1, 1])).status === 200);
  await call('POST', '/api/rooms/' + code2 + '/end');
  check('after host ends, late submit refused', (await sub(code2, d, [0, 0])).status === 409);
  const r2 = await call('GET', '/api/rooms/' + code2 + '/results');
  check('both earlier submissions kept', r2.json.submissions.length === 2);

  console.log('Timer expiry (takes ~8 seconds)');
  const c3 = await call('POST', '/api/rooms', { title: 'Timer', durationMinutes: 0.1, numQuestions: 1 });
  const code3 = c3.json.code;
  await call('POST', '/api/rooms/' + code3 + '/paper', PDF, { 'content-type': 'application/pdf' });
  const t = await join(code3, 'T');
  await call('POST', '/api/rooms/' + code3 + '/start');
  await sleep(7000);
  check('server ends room when time is up and refuses submit', (await sub(code3, t, [0])).status === 409);
  const s3 = await call('GET', '/api/rooms/' + code3 + '/state');
  check('end reason is time_up', s3.json.status === 'ended' && s3.json.endReason === 'time_up', s3.json);

  await stop();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('TEST ERROR:', e); try { child.kill(); } catch (x) {} process.exit(2); });
