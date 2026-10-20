/**
 * ext-relay.mjs — 「用主人平常那台浏览器」的本地中继（user-ext 后端）。
 *
 * 为什么要有它（设计取舍）：
 *  · 扩展（MV3 的 service worker）不能常驻等命令，但可以**主动连**本机的 WebSocket；
 *    MCP 进程又可能是好几个（主会话一个、分身那条车道一个）⇒ 让扩展去连「谁」都没有唯一答案。
 *  · 所以中间放一个**不属于任何会话**的小进程：扩展连它，MCP 用 HTTP 问它。
 *    谁都能重启，浏览器和登录态都不受影响。
 *
 * 安全边界（这是家门口，必须自己守）：
 *  · 只监听 127.0.0.1；WebSocket 只收 `chrome-extension://` 来源的握手 + 正确 token。
 *    ⇒ 网页里的脚本即使知道端口，也既没有 token、来源也不对，连不上（防 DNS rebinding 那类乱来）。
 *  · token 落在 `~/.dsh/secrets/browse-relay.json`（首次启动自动生成，权限只给本人）。
 *    扩展的「选项」里粘一次，之后不用管。
 *  · 它**不读**任何凭据、不碰 cookie；只把命令转给扩展，扩展再经 chrome.debugger 转给被授权的那一个标签页。
 *
 * 谁收它：`browse_service action=stop`（MCP 工具），或空闲 20 分钟自己退（下次要用会自动再起）。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadWs } from './lib/util.mjs';

const PORT = Number(process.env.DSH_RELAY_PORT || 9334);
const HOST = '127.0.0.1';
const SECRETS_DIR = path.join(os.homedir(), '.dsh', 'secrets');
const TOKEN_FILE = path.join(SECRETS_DIR, 'browse-relay.json');
const IDLE_EXIT_MS = Number(process.env.DSH_RELAY_IDLE_MS || 20 * 60 * 1000);

/** token：环境变量 > 文件 > 生成后落盘。只给本人读（Windows 上靠目录本身在主目录下）。 */
function readToken() {
  if (process.env.DSH_RELAY_TOKEN) return process.env.DSH_RELAY_TOKEN;
  try {
    const j = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    if (j && typeof j.token === 'string' && j.token.length >= 16) return j.token;
  } catch {}
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  const token = randomBytes(18).toString('hex');
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token, port: PORT, createdAt: new Date().toISOString() }, null, 1), 'utf8');
  return token;
}

const TOKEN = readToken();

let ext = null; // 当前连着的扩展 socket
let extInfo = { connected: false, since: 0, version: '', extensionId: '', tabs: [], attachedTabId: null };
let seq = 0;
const pending = new Map();
let lastActivity = Date.now();

function touch() {
  lastActivity = Date.now();
}

function reply(res, code, obj, origin = '') {
  const body = JSON.stringify(obj);
  // CORS：只对扩展页面放开。普通网页拿不到响应体（读不到 token、也发不了命令）。
  const allow = String(origin || '').startsWith('chrome-extension://') ? origin : 'null';
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': allow,
  });
  res.end(body);
}

/** 交接页：主人在他想交出去的标签页里点一下，就把这个标签页授权给鲸娘。
 *  它比扩展小窗口省事的地方：**授权的是"我现在看的这个"**，不用在小窗口里对号入座。 */
function handoffHtml(extId) {
  const id = String(extId || '');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>把这个标签页交给鲸娘</title>
<style>
  :root{color-scheme:light dark} body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font:15px/1.7 "Segoe UI","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0}
  .card{max-width:520px;padding:32px 34px;border:1px solid #1e293b;border-radius:18px;background:#111c33}
  h1{font-size:19px;margin:0 0 10px} p{color:#94a3b8;margin:8px 0}
  button{margin-top:18px;font:inherit;font-weight:600;padding:11px 22px;border-radius:12px;border:0;background:#2563eb;color:#fff;cursor:pointer}
  button:hover{background:#1d4ed8} button:disabled{background:#334155;cursor:default}
  .ok{color:#4ade80} .err{color:#f87171} code{background:#1e293b;padding:1px 6px;border-radius:6px}
</style></head><body><div class="card">
<h1>🐋 把这个标签页交给鲸娘</h1>
<p>点下面这颗按钮，就让鲸娘能读/点**你现在看的这个标签页**（只这一个；随时能在扩展小窗口里收回）。</p>
<p>她不会读你的密码框，也不会枚举别的标签页；关掉扩展或取消授权就彻底断开。</p>
<button id="go" ${id ? '' : 'disabled'}>把这个标签页交给她</button>
<div id="msg"></div>
<script>
const EXT_ID = ${JSON.stringify(id)};
const msg = document.getElementById('msg');
const go = document.getElementById('go');
if (!EXT_ID) msg.innerHTML = '<p class="err">中继还没看到扩展：先确认扩展装好了、鲸娘这边起过一次中继。</p>';
go.addEventListener('click', () => {
  go.disabled = true;
  if (!EXT_ID) return;
  try {
    chrome.runtime.sendMessage(EXT_ID, { op: 'auth-current' }, (r) => {
      if (chrome.runtime.lastError) { msg.innerHTML = '<p class="err">' + chrome.runtime.lastError.message + '</p>'; go.disabled = false; return; }
      if (r && r.ok) msg.innerHTML = '<p class="ok">已交出去了（' + (r.url || '') + '）。回鲸娘那边说一声就行。</p>';
      else { msg.innerHTML = '<p class="err">' + ((r && r.error) || '没成功') + '</p>'; go.disabled = false; }
    });
  } catch (e) { msg.innerHTML = '<p class="err">' + e.message + '</p>'; go.disabled = false; }
});
</script></div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  touch();
  const origin = String(req.headers.origin || '');
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': origin.startsWith('chrome-extension://') ? origin : 'null',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    return res.end();
  }
  if (req.method === 'GET' && url.pathname === '/handoff') {
    touch();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(handoffHtml(extInfo.extensionId));
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    return reply(
      res,
      200,
      {
        ok: true,
        pid: process.pid,
        port: PORT,
        tokenFile: TOKEN_FILE,
        extension: extInfo,
        idleExitMs: IDLE_EXIT_MS,
      },
      origin,
    );
  }
  if (req.method === 'GET' && url.pathname === '/token') {
    // 给扩展「配对」用：扩展页面（chrome-extension://）读得到；普通网页被 CORS 挡住读不到。
    if (url.searchParams.get('reveal') === '1') {
      return reply(res, 200, { ok: true, token: TOKEN, port: PORT }, origin);
    }
    return reply(res, 200, { ok: true, tokenFile: TOKEN_FILE, hasToken: TOKEN.length >= 16 }, origin);
  }
  if (req.method === 'POST' && url.pathname === '/cmd') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return reply(res, 400, { ok: false, error: 'body 不是 JSON' }, origin);
    }
    if (!ext || ext.readyState !== 1) {
      return reply(res, 200, { ok: false, error: '扩展没连上（看 mcp-browser/extension/README.md 装一次，或点一下扩展图标）' }, origin);
    }
    try {
      const result = await callExt(body.op || 'cdp', body.args || body);
      return reply(res, 200, { ok: true, result }, origin);
    } catch (e) {
      return reply(res, 200, { ok: false, error: String((e && e.message) || e) }, origin);
    }
  }
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    reply(res, 200, { ok: true, bye: true }, origin);
    setTimeout(() => process.exit(0), 50);
    return;
  }
  return reply(res, 404, { ok: false, error: 'not found' }, origin);
});

const { WebSocketServer } = loadWs();
const wss = new WebSocketServer({ server, path: '/' });

function callExt(op, args = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!ext || ext.readyState !== 1) return reject(new Error('扩展没连上'));
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`扩展 ${timeoutMs}ms 没回 ${op}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      ext.send(JSON.stringify({ id, op, args }));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const origin = String(req.headers.origin || '');
  const token = url.searchParams.get('token') || '';
  if (!origin.startsWith('chrome-extension://') && !origin.startsWith('moz-extension://')) {
    ws.close(4003, 'only browser extensions may connect');
    return;
  }
  if (token !== TOKEN) {
    ws.close(4001, 'bad token');
    return;
  }
  touch();
  ext = ws;
  extInfo = { connected: true, since: Date.now(), version: '', tabs: [], attachedTabId: null };

  ws.on('message', (data) => {
    touch();
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg.op === 'hello') {
      extInfo.version = String(msg.version || '');
      extInfo.extensionId = String(msg.extensionId || '');
      extInfo.tabs = Array.isArray(msg.tabs) ? msg.tabs : [];
      return;
    }
    if (msg.op === 'tabs') {
      extInfo.tabs = Array.isArray(msg.tabs) ? msg.tabs : extInfo.tabs;
      extInfo.attachedTabId = msg.attachedTabId ?? extInfo.attachedTabId;
      return;
    }
    if (msg.id === undefined) return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok === false) p.reject(new Error(msg.error || '扩展报错'));
    else p.resolve(msg.result);
  });

  ws.on('close', () => {
    if (ext === ws) {
      ext = null;
      extInfo = { ...extInfo, connected: false, attachedTabId: null };
    }
  });
  ws.on('error', () => {});
});

server.listen(PORT, HOST, () => {
  process.stdout.write(JSON.stringify({ ok: true, listening: `ws+http://${HOST}:${PORT}`, tokenFile: TOKEN_FILE }) + '\n');
});

// 空闲自退：扩展连着就不退（它是唯一使用者）；没扩展、也没人问，20 分钟退掉。
setInterval(() => {
  const idle = Date.now() - lastActivity;
  if (!ext && idle > IDLE_EXIT_MS) {
    process.exit(0);
  }
}, 60000);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

