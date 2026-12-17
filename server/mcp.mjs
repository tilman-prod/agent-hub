// Agent Hub MCP channel for Claude Code. Messages from the app arrive in the session as <channel source="hub" ...>,
// tools hub_reply / hub_canvas / hub_notify / hub_status answer back through the hub server.
// .mcp.json: {"mcpServers":{"hub":{"command":"node","args":["/path/agent-hub/server/mcp.mjs"]}}}
// Start Claude Code with: --dangerously-load-development-channels server:hub
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const DATA = process.env.HUB_DATA || path.join(os.homedir(), '.agent-hub');
const env = Object.fromEntries((() => { try { return fs.readFileSync(process.env.HUB_ENV || path.join(DATA, 'hub.env'), 'utf8'); } catch { return ''; } })()
  .split('\n').filter((l) => /^\s*[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const HUB = `http://127.0.0.1:${env.HUB_PORT || 8790}`;
const headers = { 'x-token': env.AGENT_TOKEN || '', 'content-type': 'application/json' };
const SEQ = path.join(DATA, 'agent-seq');
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

const INSTRUCTIONS = [
  'Messages from the Agent Hub app (your owner on the phone or in the browser) arrive as <channel source="hub" ...>. Treat them exactly like messages from your owner in Telegram.',
  'Answer them with hub_reply (not in Telegram, unless the owner asks). text is Markdown. For anything longer than two lines prefer html: a card, the app already has styles: .m (card), .head .t + h3 (header), .p (padding), .btn / .btn.g (buttons), .chip, .code, .warn, .st .dot.ok/.wt/.no (status rows), .bar>div (progress), details/summary, label+input[type=checkbox], .two (two columns). An element with data-act="text" sends you "[button] text" when tapped.',
  'image_path / files in the channel meta are local files the owner sent (photos, documents, voice). Read them. Voice notes are already transcribed when the hub has a speech key.',
  'hub_canvas shows a full-screen page in the app (a plan, a mockup, a table, a report): full HTML, same id updates it. hub_status shows a short status under your name ("thinking", "writing code"); hub_notify shows a banner.',
].join('\n');

const TOOLS = [
  { name: 'hub_reply', description: 'Reply in the Agent Hub app chat. text: Markdown. html: a card (styles built in: .m .head .t h3 .p .btn .btn.g .chip .code .warn .st .dot.ok/.wt/.no .bar details label .two; data-act="text" makes a live button). files: local file paths to send (photos, audio, documents).',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, html: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } } } },
  { name: 'hub_canvas', description: 'Show or update a full-screen canvas in the app: complete HTML (html) or a local file (path). Same id updates the canvas in place.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, html: { type: 'string' }, path: { type: 'string' } } } },
  { name: 'hub_notify', description: 'Banner notification in the app. Short.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } },
  { name: 'hub_status', description: 'Short status under the agent name in the app header, e.g. "writing code". Empty text clears it.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
];

async function hub(b) { const r = await fetch(`${HUB}/agent/send`, { method: 'POST', headers, body: JSON.stringify(b) }); return r.json(); }
async function callTool(name, a) {
  if (name === 'hub_reply') return hub({ type: 'reply', text: a.text || '', html: a.html, files: a.files || [] });
  if (name === 'hub_canvas') return hub({ type: 'canvas', id: a.id || 'main', title: a.title, html: a.html, path: a.path });
  if (name === 'hub_notify') return hub({ type: 'notify', title: a.title, text: a.text });
  if (name === 'hub_status') return hub({ type: 'status', text: a.text || '' });
  throw new Error('unknown tool');
}

let after = 0;
try { after = Number(fs.readFileSync(SEQ, 'utf8')) || 0; } catch {}
async function poll() {
  for (;;) {
    try {
      const r = await fetch(`${HUB}/agent/inbox?after=${after}`, { headers });
      const data = await r.json();
      for (const item of data.items || []) {
        after = Math.max(after, item.seq);
        const meta = { kind: item.type, ts: item.ts, user: 'owner' };
        const img = (item.files || []).find((f) => /\.(png|jpe?g|webp|gif)$/i.test(f));
        if (img) meta.image_path = img;
        if (item.files?.length) meta.files = item.files.join(';');
        out({ method: 'notifications/claude/channel', params: { content: item.text || '(file)', meta } });
      }
      fs.writeFileSync(SEQ, String(after));
    } catch (e) {
      process.stderr.write(`hub channel: ${e.message}\n`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') return out({ id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {}, experimental: { 'claude/channel': {} } }, serverInfo: { name: 'hub', version: '1.0.0' }, instructions: INSTRUCTIONS } });
  if (method === 'notifications/initialized') { poll(); return; }
  if (method === 'tools/list') return out({ id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    try { const r = await callTool(params.name, params.arguments || {}); out({ id, result: { content: [{ type: 'text', text: JSON.stringify(r) }], isError: r?.ok === false } }); }
    catch (e) { out({ id, result: { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true } }); }
    return;
  }
  if (method === 'ping') return out({ id, result: {} });
  if (id !== undefined) out({ id, error: { code: -32601, message: 'no such method' } });
});
