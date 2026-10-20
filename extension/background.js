/**
 * background.js — 扩展这一侧的「唯一职责」：把 chrome.debugger 的命令转发给本机中继。
 *
 * 三条硬规矩（对应 mcp-browser/AGENTS.md 的边界）：
 *  1) **只碰授权过的标签页**：`allowed` 里没有的 tabId，一律拒绝 attach / cdp。
 *     授权是主人在扩展的小窗口里点的（popup.js），不进任何配置文件。
 *  2) **不读凭据**：不碰 cookie（不调 Network.getCookies / 不读 document.cookie），
 *     不读密码框；登录态始终留在浏览器 profile 里。
 *  3) **随时能断**：关掉这个扩展（或取消授权）就彻底断了；中继那边也会看到连接消失。
 *
 * MV3 的 service worker 会被系统回收 ⇒ 用 alarms 每 30 秒兜一次连接，
 * WebSocket 断开时 3 秒重试（中继重启后能自动接回来）。
 */

const DEFAULT_PORT = 9334;
let ws = null;
let attachedTabId = null;
let retryTimer = null;
let lastError = '';

async function settings() {
  const s = await chrome.storage.local.get(['port', 'token', 'allowed']);
  return {
    port: Number(s.port) || DEFAULT_PORT,
    token: String(s.token || ''),
    allowed: s.allowed && typeof s.allowed === 'object' ? s.allowed : {},
  };
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text: text || '' });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch {}
}

function send(obj) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {}
  }
}

async function listAllowed() {
  const { allowed } = await settings();
  const out = [];
  const stale = [];
  for (const [id, meta] of Object.entries(allowed)) {
    const tabId = Number(id);
    try {
      const tab = await chrome.tabs.get(tabId);
      out.push({
        id: tabId,
        title: String(tab.title || ''),
        url: String(tab.url || ''),
        active: !!tab.active,
        at: meta && meta.at ? meta.at : 0,
      });
    } catch {
      stale.push(id);
    }
  }
  if (stale.length) {
    for (const id of stale) delete allowed[id];
    await chrome.storage.local.set({ allowed });
  }
  return out;
}

function scheduleRetry(ms = 3000) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, ms);
}

async function connect() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  let { port, token } = await settings();
  if (!token) {
    // 自动配对：中继在跑就直接拿 token（只有装了本扩展的页面读得到——普通网页被 CORS 挡住）。
    // 这样装好扩展、起一次中继就能用；小窗口里的「配对并连接」只是手动重试。
    try {
      const r = await fetch(`http://127.0.0.1:${port}/token?reveal=1`).then((x) => x.json());
      if (r && r.token) {
        token = String(r.token);
        await chrome.storage.local.set({ token, port });
      }
    } catch {
      /* 中继没开，等等再说 */
    }
  }
  if (!token) {
    lastError = '中继没开（127.0.0.1:' + port + '）——它会在鲸娘第一次要用浏览器时自动起来';
    setBadge('?', '#b45309');
    scheduleRetry(8000);
    return;
  }
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
  } catch (e) {
    lastError = String(e && e.message);
    scheduleRetry();
    return;
  }
  ws = socket;
  socket.onopen = async () => {
    lastError = '';
    const tabs = await listAllowed();
    setBadge(String(tabs.length), tabs.length ? '#2563eb' : '#64748b');
    send({ op: 'hello', version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, tabs });
    send({ op: 'tabs', tabs, attachedTabId });
  };
  socket.onclose = (ev) => {
    if (ws === socket) ws = null;
    lastError = ev && ev.reason ? String(ev.reason) : '中继没开或连接被拒绝';
    setBadge('', '#64748b');
    scheduleRetry();
  };
  socket.onerror = () => {
    lastError = '连不上本机中继（127.0.0.1:' + port + '）';
  };
  socket.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    try {
      const result = await handle(msg.op, msg.args || {});
      send({ id: msg.id, ok: true, result });
    } catch (e) {
      send({ id: msg.id, ok: false, error: String((e && e.message) || e) });
    }
  };
}

async function ensureAllowed(tabId) {
  const { allowed } = await settings();
  if (!allowed[String(tabId)]) {
    throw new Error('这个标签页没有交给鲸娘（id=' + tabId + '）；在扩展小窗口里点「把这个标签页交给她」');
  }
}

async function detach() {
  if (attachedTabId === null) return { detached: null };
  const id = attachedTabId;
  attachedTabId = null;
  try {
    await chrome.debugger.detach({ tabId: id });
  } catch {}
  return { detached: id };
}

async function attach(tabId) {
  await ensureAllowed(tabId);
  if (attachedTabId === tabId) return { attached: tabId, already: true };
  if (attachedTabId !== null) await detach();
  await chrome.debugger.attach({ tabId }, '1.3');
  attachedTabId = tabId;
  send({ op: 'tabs', tabs: await listAllowed(), attachedTabId });
  return { attached: tabId, url: (await chrome.tabs.get(tabId)).url || '' };
}

async function handle(op, args) {
  if (op === 'tabs') return { tabs: await listAllowed(), attachedTabId };
  if (op === 'attach') return attach(Number(args.tabId));
  if (op === 'detach') return detach();
  if (op === 'cdp') {
    const method = String(args.method || '');
    if (!method) throw new Error('cdp 需要 method');
    let tabId = attachedTabId;
    if (args.tabId !== undefined && args.tabId !== null) {
      const want = Number(args.tabId);
      if (want !== attachedTabId) await attach(want);
      tabId = want;
    }
    if (tabId === null) {
      const tabs = await listAllowed();
      const pick = tabs.find((t) => t.active) || tabs[0];
      if (!pick) throw new Error('还没有授权任何标签页');
      await attach(pick.id);
      tabId = pick.id;
    }
    const result = await chrome.debugger.sendCommand({ tabId }, method, args.params || {});
    return { tabId, result };
  }
  throw new Error('不认识的操作：' + op);
}

// 从本机中继那个「交接页」（http://127.0.0.1:9334/handoff）过来的一键授权：
// 只有 externally_connectable 里列出的来源能发进来，且只接受"授权我正在看的这个标签页"。
chrome.runtime.onMessageExternal.addListener((msg, sender, respond) => {
  (async () => {
    if (!msg || msg.op !== 'auth-current') return respond({ ok: false, error: 'unknown' });
    const tabId = sender?.tab?.id;
    if (tabId === undefined) return respond({ ok: false, error: '这条消息不是从标签页来的' });
    const { allowed } = await settings();
    allowed[String(tabId)] = { at: Date.now() };
    await chrome.storage.local.set({ allowed });
    const tabs = await listAllowed();
    send({ op: 'tabs', tabs, attachedTabId });
    setBadge(String(tabs.length), tabs.length ? '#2563eb' : '#64748b');
    respond({ ok: true, tabId, url: sender.tab.url || '', count: tabs.length });
  })().catch((e) => respond({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (attachedTabId !== null && source.tabId === attachedTabId) {
    attachedTabId = null;
    send({ op: 'tabs', tabs: [], attachedTabId: null });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { allowed } = await settings();
  if (allowed[String(tabId)]) {
    delete allowed[String(tabId)];
    await chrome.storage.local.set({ allowed });
    if (attachedTabId === tabId) attachedTabId = null;
  }
});

// 授权清单变了就把新清单推给中继（popup 改的是 storage，这里统一收口）
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.allowed) return;
  const tabs = await listAllowed();
  setBadge(String(tabs.length), tabs.length ? '#2563eb' : '#64748b');
  send({ op: 'tabs', tabs, attachedTabId });
});

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  (async () => {
    if (msg && msg.op === 'status') {
      const { port, token } = await settings();
      const tabs = await listAllowed();
      respond({
        ok: true,
        connected: !!(ws && ws.readyState === 1),
        port,
        hasToken: token.length > 0,
        attachedTabId,
        tabs,
        lastError,
        version: chrome.runtime.getManifest().version,
      });
      return;
    }
    if (msg && msg.op === 'pair') {
      const r = await fetch(`http://127.0.0.1:${Number(msg.port) || DEFAULT_PORT}/token?reveal=1`).then((x) => x.json());
      if (!r || !r.token) throw new Error('中继没有回 token');
      await chrome.storage.local.set({ token: String(r.token), port: Number(msg.port) || DEFAULT_PORT });
      ws = null;
      await connect();
      respond({ ok: true });
      return;
    }
    if (msg && msg.op === 'auth') {
      const tabId = Number(msg.tabId);
      const { allowed } = await settings();
      if (msg.remove) {
        delete allowed[String(tabId)];
        await chrome.storage.local.set({ allowed });
        if (attachedTabId === tabId) await detach();
      } else {
        allowed[String(tabId)] = { at: Date.now() };
        await chrome.storage.local.set({ allowed });
      }
      const tabs = await listAllowed();
      send({ op: 'tabs', tabs, attachedTabId });
      setBadge(String(tabs.length), tabs.length ? '#2563eb' : '#64748b');
      respond({ ok: true, tabs });
      return;
    }
    respond({ ok: false, error: 'unknown message' });
  })().catch((e) => respond({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

chrome.alarms.create('whale-relay-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'whale-relay-keepalive') connect();
});

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
connect();
