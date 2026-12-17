// Agent Hub server: the bridge between the Agent Hub app (Android / browser) and your AI agent.
// Zero dependencies, Node 18+. One process, data in HUB_DATA (default ~/.agent-hub).
//
// App side (header X-Token: APP_TOKEN, or ?t= for file links):
//   GET  /                        web version of the app (same UI as the APK)
//   GET  /app/info                {name, agentOnline}
//   GET  /app/history             last chat events (so the chat survives reloads)
//   GET  /app/events?after=N      long poll: reply | canvas | notify | status
//   POST /app/inbox               {type: message|voicenote, text, files:[{name,mime,data(base64)}]}
//   GET  /app/file/<name>?t=TOKEN file sent by the agent
//   GET  /app/canvas/<id>?t=TOKEN canvas HTML
// Agent side (localhost only, header X-Token: AGENT_TOKEN):
//   GET  /agent/inbox?after=N     long poll: messages from the app (files are local paths)
//   POST /agent/send              {type: reply, text, html, files:[paths]} | {type: canvas, id, title, html|path}
//                                 | {type: notify, title, text} | {type: status, text}
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DATA = process.env.HUB_DATA || path.join(os.homedir(), '.agent-hub');
const envFile = process.env.HUB_ENV || path.join(DATA, 'hub.env');
const env = { ...readEnv(envFile), ...process.env };
const APP_TOKEN = env.APP_TOKEN, AGENT_TOKEN = env.AGENT_TOKEN;
if (!APP_TOKEN || !AGENT_TOKEN) { console.error(`no APP_TOKEN/AGENT_TOKEN in ${envFile}, run install.sh`); process.exit(1); }
const PORT = Number(env.HUB_PORT || 8790), HOST = env.HUB_HOST || '0.0.0.0';
const NAME = env.AGENT_NAME || 'Agent';
const FILES = path.join(DATA, 'files'), CANV = path.join(DATA, 'canvases');
for (const d of [FILES, CANV]) fs.mkdirSync(d, { recursive: true });
const HISTORY = path.join(DATA, 'history.jsonl');
const log = (...a) => fs.appendFileSync(path.join(DATA, 'hub.log'), `[${new Date().toISOString()}] ${a.join(' ')}\n`);

function readEnv(f) {
  try { return Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').filter((l) => /^\s*[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])); } catch { return {}; }
}

// Two numbered queues. Numbers start from boot time, so they only grow across restarts.
const queues = { toApp: { seq: Math.floor(Date.now() / 1000), items: [], waiters: [] }, toAgent: { seq: Math.floor(Date.now() / 1000), items: [], waiters: [] } };
let agentSeen = 0;
function push(q, item) {
  const queue = queues[q];
  item.seq = ++queue.seq; item.ts = new Date().toISOString();
  queue.items.push(item);
  if (queue.items.length > 500) queue.items.splice(0, queue.items.length - 500);
  for (const w of queue.waiters.splice(0)) w();
  return item.seq;
}
const since = (q, after) => queues[q].items.filter((i) => i.seq > after);
function waitFor(q, after, ms) {
  return new Promise((resolve) => {
    const ready = since(q, after); if (ready.length) return resolve(ready);
    const queue = queues[q];
    const done = () => { clearTimeout(timer); resolve(since(q, after)); };
    const timer = setTimeout(() => { const i = queue.waiters.indexOf(done); if (i >= 0) queue.waiters.splice(i, 1); resolve([]); }, ms);
    queue.waiters.push(done);
  });
}
function remember(role, ev) {
  try { fs.appendFileSync(HISTORY, JSON.stringify({ role, ts: new Date().toISOString(), ...ev }) + '\n'); } catch {}
}
function history() {
  try {
    const lines = fs.readFileSync(HISTORY, 'utf8').trim().split('\n');
    if (lines.length > 3000) fs.writeFileSync(HISTORY, lines.slice(-1000).join('\n') + '\n');
    return lines.slice(-150).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// tuna-skip-browser-warning / ngrok-skip-browser-warning: free tunnels show a browser warning page without them (17.12)
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-token, content-type, tuna-skip-browser-warning, ngrok-skip-browser-warning', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '86400' };
function send(res, code, data, type) {
  const isStr = typeof data === 'string' || Buffer.isBuffer(data);
  res.writeHead(code, { ...cors, 'content-type': type || (isStr ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8'), 'cache-control': 'no-store' });
  res.end(isStr ? data : JSON.stringify(data));
}
function body(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.webm': 'audio/webm', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' };
function saveUpload(f, prefix) {
  const ext = (path.extname(f.name || '') || ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a' }[String(f.mime || '').split(';')[0]] || '.bin')).replace(/[^.\w]/g, '').slice(0, 10);
  const full = path.join(FILES, `${new Date().toISOString().replace(/[:.]/g, '-')}-${prefix}-${crypto.randomBytes(3).toString('hex')}${ext}`);
  fs.writeFileSync(full, Buffer.from(f.data || '', 'base64'));
  return full;
}
// Agent file -> copy into FILES, return {name, url, mime, size}
function publish(p) {
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
  const real = path.resolve(p);
  const name = real.startsWith(FILES + path.sep) ? path.basename(real) : `${crypto.randomBytes(4).toString('hex')}-${path.basename(real).replace(/[^\w.\-() ]/g, '_')}`;
  if (!real.startsWith(FILES + path.sep)) fs.copyFileSync(real, path.join(FILES, name));
  return { name: path.basename(real), url: `/app/file/${encodeURIComponent(name)}`, mime: MIME[path.extname(name).toLowerCase()] || 'application/octet-stream', size: fs.statSync(path.join(FILES, name)).size };
}

// Optional speech-to-text for voice notes: GROQ_API_KEY or OPENAI_API_KEY in hub.env. Without a key the agent gets the audio file.
async function transcribe(file) {
  const groq = env.GROQ_API_KEY, oa = env.OPENAI_API_KEY;
  if (!groq && !oa) return '';
  try {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
    form.append('model', groq ? 'whisper-large-v3-turbo' : 'whisper-1');
    if (env.STT_LANGUAGE) form.append('language', env.STT_LANGUAGE);
    const r = await fetch(groq ? 'https://api.groq.com/openai/v1/audio/transcriptions' : 'https://api.openai.com/v1/audio/transcriptions',
      { method: 'POST', headers: { Authorization: `Bearer ${groq || oa}` }, body: form, signal: AbortSignal.timeout(40000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { log('stt', r.status, JSON.stringify(j).slice(0, 200)); return ''; }
    return String(j.text || '').trim();
  } catch (e) { log('stt error', e.message); return ''; }
}

async function appInbox(msg) {
  const files = (msg.files || []).slice(0, 10).map((f) => saveUpload(f, msg.type === 'voicenote' ? 'voice' : 'file'));
  let text = String(msg.text || '').slice(0, 20000);
  if (msg.type === 'voicenote') {
    const t = files[0] ? await transcribe(files[0]) : '';
    text = t ? `[voice] ${t}` : '[voice message, audio file attached]';
  }
  const item = { type: 'message', text, files };
  if (msg.button) item.button = true;
  push('toAgent', item);
  const shown = { type: 'user', text: msg.type === 'voicenote' ? text.replace(/^\[voice\] /, '🎙 ') : text, files: files.map(publish).filter(Boolean) };
  remember('user', shown);
  return { ok: true, text: shown.text };
}

async function agentSend(msg) {
  if (msg.type === 'reply') {
    const files = (msg.files || []).slice(0, 10).map(publish).filter(Boolean);
    const ev = { type: 'reply', text: String(msg.text || ''), html: msg.html ? String(msg.html).slice(0, 300000) : undefined, files };
    push('toApp', ev); remember('agent', ev);
    return { ok: true };
  }
  if (msg.type === 'canvas') {
    const id = String(msg.id || 'main').replace(/[^\w-]/g, '').slice(0, 40) || 'main';
    const html = msg.path ? fs.readFileSync(msg.path, 'utf8') : String(msg.html || '');
    fs.writeFileSync(path.join(CANV, `${id}.html`), html);
    const ev = { type: 'canvas', id, title: String(msg.title || id).slice(0, 120), version: Date.now() };
    push('toApp', ev); remember('agent', ev);
    return { ok: true, id };
  }
  if (msg.type === 'notify') { push('toApp', { type: 'notify', title: String(msg.title || NAME).slice(0, 80), text: String(msg.text || '').slice(0, 300) }); return { ok: true }; }
  if (msg.type === 'status') { push('toApp', { type: 'status', text: String(msg.text || '').slice(0, 60) }); return { ok: true }; }
  return { ok: false, error: 'unknown type' };
}

const webFile = [path.join(HERE, 'web', 'index.html'), path.join(HERE, '..', 'app', 'web', 'index.html')].find((f) => fs.existsSync(f));

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (p === '/' || p === '/index.html') return webFile ? send(res, 200, fs.readFileSync(webFile, 'utf8')) : send(res, 404, 'no web ui');
    if (p === '/icon.png') { const f = path.join(path.dirname(webFile || HERE), 'icon.png'); return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f), 'image/png') : send(res, 404, ''); }
    if (p === '/health') return send(res, 200, { ok: true, name: NAME });

    if (p.startsWith('/app/')) {
      const tok = req.headers['x-token'] || u.searchParams.get('t');
      if (!safeEq(String(tok || ''), APP_TOKEN)) return send(res, 401, { ok: false, error: 'bad key' });
      if (p === '/app/info') return send(res, 200, { ok: true, name: NAME, agentOnline: Date.now() - agentSeen < 90000 });
      if (p === '/app/history') return send(res, 200, { ok: true, seq: queues.toApp.seq, items: history() });
      if (p === '/app/events') {
        const after = Number(u.searchParams.get('after') || 0);
        const items = after > queues.toApp.seq ? since('toApp', 0) : await waitFor('toApp', after, 25000);
        return send(res, 200, { ok: true, seq: queues.toApp.seq, agentOnline: Date.now() - agentSeen < 90000, items });
      }
      if (p === '/app/inbox' && req.method === 'POST') return send(res, 200, await appInbox(await body(req)));
      if (p.startsWith('/app/file/')) {
        const f = path.join(FILES, path.basename(decodeURIComponent(p.slice(10))));
        if (!fs.existsSync(f)) return send(res, 404, { ok: false });
        res.writeHead(200, { ...cors, 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'content-length': fs.statSync(f).size, 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(f).replace(/^[0-9a-f]{8}-/, ''))}` });
        return fs.createReadStream(f).pipe(res);
      }
      if (p.startsWith('/app/canvas/')) {
        const f = path.join(CANV, path.basename(p.slice(12)).replace(/[^\w-]/g, '') + '.html');
        return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f, 'utf8')) : send(res, 404, 'no canvas');
      }
      return send(res, 404, { ok: false });
    }

    if (p.startsWith('/agent/')) {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      if (!local || !safeEq(String(req.headers['x-token'] || ''), AGENT_TOKEN)) return send(res, 401, { ok: false });
      agentSeen = Date.now();
      if (p === '/agent/inbox') {
        const after = Number(u.searchParams.get('after') || 0);
        const items = after > queues.toAgent.seq ? since('toAgent', 0) : await waitFor('toAgent', after, 25000);
        agentSeen = Date.now();
        return send(res, 200, { ok: true, seq: queues.toAgent.seq, items });
      }
      if (p === '/agent/send' && req.method === 'POST') return send(res, 200, await agentSend(await body(req)));
      return send(res, 404, { ok: false });
    }
    send(res, 404, 'not found');
  } catch (e) { log('error', e.stack || e.message); try { send(res, 500, { ok: false, error: e.message }); } catch {} }
}).listen(PORT, HOST, () => { log('listening', HOST, PORT); console.log(`Agent Hub server on ${HOST}:${PORT}`); });
