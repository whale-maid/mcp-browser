// browser-mcp.mjs — 极简 MCP stdio 服务器：把「网页」暴露成一组**高层动作**（一次调用、一次回执）
//
// 供 @deepseek-ai/dsh-mcp-client 以 stdio transport 挂载（serverName: browser）。
//
// ⭐ 2026-10-20 重做（参考书 docs/discussions/2026-10-20-browse-and-bodies.md §0 1–7）：
//   旧版是碎零件（browse / eval_js / screenshot / read_image / 自己算坐标），
//   现在的主入口是 **read / act / see / frames**：动作完自带新页面摘要，截图直接给图。
//   旧工具全部保留（向后兼容），只是不再是默认路径。
//
// 【三个后端】——同一套工具，换的是「连哪台浏览器」：
//   managed  Playwright 拉起的 Edge，持久 profile（~/.dsh/browser-profile）。干净、可无头，默认。
//   cdp      **正常 Edge + 远程调试端口 9333 + 独立 profile**（~/.dsh/browse-profile）。
//            不是 Playwright 启动 ⇒ 指纹接近真浏览器；鲸娘自己的号登在这儿（登录态跨 dsh 重启还在）。
//   ext      **主人平常那台浏览器**（扩展 + 本机中继 9334）。真登录、真鼠标；
//            只碰主人在扩展里明确授权的标签页；滑块/人机校验不由脚本代过（停手叫主人点）。
//
// 【三条设计要点】
//  1) 持久化 profile：Cookie/登录态落盘，重启浏览器不丢。
//  2) 页面逻辑只有一份：`lib/pagesnap.mjs` 里的 pageSnapshot / pageAct 是**自包含函数**，
//     被拼成表达式同时走 Playwright 的 evaluate 与扩展的 Runtime.evaluate ⇒ 三个后端行为不会漂。
//  3) 凭据永不过对话：账密只存在 ~/.dsh/secrets/sites.json，由本进程自己读、自己填；
//     返回值、错误、日志里一律不出现账密（新增工具同样遵守）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { DATA, EDGE, HOME, loadPw, now, shotPath, sleep, exprOf } from './lib/util.mjs';
import { pageSnapshot, pageAct } from './lib/pagesnap.mjs';
import { framesFromPage, framesFromSprite } from './lib/frames.mjs';
import { broadcastFocus, readFocus, readNotes, sayNote, waitFocus } from './lib/focus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = process.env.DSH_BROWSER_PROFILE || path.join(HOME, '.dsh', 'browser-profile');
const CDP_PROFILE = process.env.DSH_BROWSE_PROFILE || path.join(HOME, '.dsh', 'browse-profile');
const CDP_PORT = Number(process.env.DSH_BROWSE_CDP_PORT || 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const RELAY_PORT = Number(process.env.DSH_RELAY_PORT || 9334);
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;
const VAULT_FILE = process.env.DSH_SECRETS_FILE || path.join(HOME, '.dsh', 'secrets', 'sites.json');

let backendName = process.env.DSH_BROWSE_BACKEND || 'managed'; // managed | cdp | ext
let headful = true;
let winW = 1280;
let winH = 800;
let winX = 40;
let winY = 40;

// managed
let context = null;
let page = null;
// cdp
let cdpBrowser = null;
let cdpCtx = null;
let cdpPage = null;
// ext
let relayProc = null;

const sleepMs = sleep;

// ─────────────────────────────────────────────────────────── managed 后端

async function ensureManaged() {
  if (!context) {
    const { chromium } = loadPw();
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      executablePath: EDGE,
      headless: !headful,
      viewport: headful ? null : { width: 1440, height: 900 },
      locale: 'zh-CN',
      chromiumSandbox: true,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        ...(headful ? [`--window-size=${winW},${winH}`, `--window-position=${winX},${winY}`] : []),
      ],
    });
  }
  if (!page || page.isClosed()) {
    const open = context.pages();
    page = open.length ? open[0] : await context.newPage();
  }
  return page;
}

// ─────────────────────────────────────────────────────────── cdp 后端

async function cdpProbe() {
  try {
    const r = await fetch(CDP_URL + '/json/version', { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** 起一台**正常的 Edge**（不是 Playwright 拉起），带远程调试端口；detached，dsh 重启它也不死。 */
async function cdpLaunch() {
  fs.mkdirSync(CDP_PROFILE, { recursive: true });
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${CDP_PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--no-service-autorun',
    '--disable-features=Translate,msEdgeSplitScreen,EdgeSyncPromo,EdgeFirstRunExperience',
    '--suppress-message-center-popups',
    '--lang=zh-CN',
    `--window-size=1180,860`,
    '--window-position=460,40',
    'about:blank',
  ];
  const child = spawn(EDGE, args, { detached: true, stdio: 'ignore' });
  child.unref();
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await sleepMs(320);
    if (await cdpProbe()) return { started: true, pid: child.pid };
  }
  throw new Error(`Edge 起来了但调试端口 25 秒没响应：${CDP_URL}`);
}

async function ensureCdp() {
  if (cdpPage && !cdpPage.isClosed()) return cdpPage;
  const { chromium } = loadPw();
  if (!(await cdpProbe())) await cdpLaunch();
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 20000 });
  } catch {
    await sleepMs(600);
    await cdpLaunch();
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 20000 });
  }
  cdpBrowser = browser;
  const ctxs = browser.contexts();
  cdpCtx = ctxs.length ? ctxs[0] : await browser.newContext();
  const open = cdpCtx.pages().filter((p) => !p.isClosed());
  const real = open.filter((p) => !/^(edge|devtools|chrome|about):/i.test(p.url()));
  let pick = real.length ? real[real.length - 1] : open[0];
  if (!pick) pick = await cdpCtx.newPage();
  // 清掉 Edge 自己弹的内部页（同步 / 首次运行），最多 3 个
  let pruned = 0;
  for (const p of open) {
    if (pruned >= 3) break;
    if (p === pick) continue;
    if (/^(edge|chrome|devtools):/i.test(p.url()) || p.url() === 'about:blank') {
      await p.close().catch(() => {});
      pruned++;
    }
  }
  cdpPage = pick;
  return cdpPage;
}

// ─────────────────────────────────────────────────────────── ext 后端（扩展 + 中继）

async function relayStatus() {
  try {
    const r = await fetch(RELAY_URL + '/status', { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function ensureRelay() {
  if (await relayStatus()) return true;
  try {
    relayProc = spawn(process.execPath, [path.join(__dirname, 'ext-relay.mjs')], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DSH_RELAY_PORT: String(RELAY_PORT) },
    });
    relayProc.unref();
    relayProc = null;
  } catch (e) {
    throw new Error('本机中继起不来：' + e.message);
  }
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    await sleepMs(250);
    if (await relayStatus()) return true;
  }
  throw new Error(`本机中继（${RELAY_URL}）9 秒没起来`);
}

async function relayCmd(op, args = {}, timeoutMs = 40000) {
  await ensureRelay();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(RELAY_URL + '/cmd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, args }),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => ({ ok: false, error: '中继回了非 JSON' }));
    if (!j.ok) throw new Error(j.error || '中继报错');
    return j.result;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`中继 ${timeoutMs}ms 没回 ${op}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function extCdp(method, params = {}, tabId = null) {
  const out = await relayCmd('cdp', { method, params, tabId });
  return out && out.result !== undefined ? out.result : out;
}

// ─────────────────────────────────────────────────────────── 统一后端接口

/** 三个后端对外只有这一副面孔；工具层不关心底下是谁。 */
async function backend() {
  if (backendName === 'ext') {
    const st = await relayStatus();
    if (!st) await ensureRelay();
    const st2 = await relayStatus();
    if (!st2 || !st2.extension || !st2.extension.connected) {
      throw new Error(
        '「主人平常那台浏览器」这个后端还没连上：扩展没装 / 没配对 / 没打开。' +
          '装法见 mcp-browser/extension/README.md；装好后点扩展图标 →「配对并连接」→「把这个标签页交给她」。',
      );
    }
    return {
      name: 'ext',
      async eval(expression) {
        const r = await extCdp('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
        });
        if (r && r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error('页面里报错：' + (d.exception?.description || d.text || 'unknown'));
        }
        return r && r.result ? r.result.value : undefined;
      },
      async rawEval(expression) {
        return extCdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      },
      async navigate(url) {
        await extCdp('Page.navigate', { url });
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          await sleepMs(400);
          try {
            const ready = await this.eval('document.readyState');
            if (ready === 'complete') break;
          } catch {
            /* 页面正在换，继续等 */
          }
        }
        await sleepMs(600);
        return { url, title: await this.title() };
      },
      async url() {
        try {
          return await this.eval('location.href');
        } catch {
          return '';
        }
      },
      async title() {
        try {
          return await this.eval('document.title');
        } catch {
          return '';
        }
      },
      async shot({ full = false, clip = null, quality = 80, tag = 'see' } = {}) {
        const params = { format: 'jpeg', quality };
        if (clip) {
          params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
        } else if (full) {
          const m = await extCdp('Page.getLayoutMetrics', {});
          const cs = m.cssContentSize || m.contentSize || null;
          if (cs) {
            params.clip = { x: 0, y: 0, width: Math.min(cs.width, 4000), height: Math.min(cs.height, 12000), scale: 1 };
            params.captureBeyondViewport = true;
          }
        }
        const r = await extCdp('Page.captureScreenshot', params);
        const b64 = r && r.data;
        if (!b64) throw new Error('扩展没给回截图数据');
        const file = shotPath(tag, 'jpg');
        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
        return { file, bytes: fs.statSync(file).size };
      },
      async mouseClick(x, y) {
        await extCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
        await sleepMs(40);
        await extCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await sleepMs(60);
        await extCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      },
      async keyPress(key) {
        const map = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, PageDown: 34, PageUp: 33, Space: 32 };
        const code = map[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
        if (!code) throw new Error('这个键名没收录：' + key);
        const base = { windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, key, code: key, text: key.length === 1 ? key : undefined };
        await extCdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
        await sleepMs(30);
        await extCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      },
      async typeText(text) {
        await extCdp('Input.insertText', { text });
      },
      async status() {
        const st = await relayStatus();
        return {
          pid: st?.pid || null,
          extension: st?.extension || null,
          attachedTabId: st?.extension?.attachedTabId ?? null,
          tabs: st?.extension?.tabs || [],
        };
      },
    };
  }

  if (backendName === 'cdp') {
    const p = await ensureCdp();
    const wrapPage = (pg) => ({
      name: 'cdp',
      page: pg,
      async eval(expression) {
        return pg.evaluate(expression);
      },
      async navigate(url) {
        const norm = /^[a-z]+:/i.test(url) ? url : 'https://' + url;
        for (const waitUntil of ['domcontentloaded', 'load']) {
          try {
            await pg.goto(norm, { waitUntil, timeout: 35000 });
            break;
          } catch {
            /* 换下一档 */
          }
        }
        await sleepMs(1200);
        return { url: pg.url(), title: await pg.title().catch(() => '') };
      },
      async url() {
        return pg.url();
      },
      async title() {
        return pg.title().catch(() => '');
      },
      async shot({ full = false, clip = null, quality = 80, tag = 'see' } = {}) {
        const file = shotPath(tag, 'jpg');
        await pg.screenshot({ path: file, type: 'jpeg', quality, fullPage: !!full && !clip, ...(clip ? { clip } : {}) });
        return { file, bytes: fs.statSync(file).size };
      },
      async mouseClick(x, y) {
        await pg.mouse.move(x, y, { steps: 8 });
        await sleepMs(60);
        await pg.mouse.down();
        await sleepMs(50);
        await pg.mouse.up();
      },
      async keyPress(key) {
        await pg.keyboard.press(key);
      },
      async typeText(text) {
        await pg.keyboard.type(text);
      },
      async status() {
        return { running: !!(await cdpProbe()), url: pg.url() };
      },
    });
    return wrapPage(p);
  }

  // managed
  const p = await ensureManaged();
  return {
    name: 'managed',
    page: p,
    async eval(expression) {
      return p.evaluate(expression);
    },
    async navigate(url) {
      const norm = /^[a-z]+:/i.test(url) ? url : 'https://' + url;
      for (const waitUntil of ['load', 'domcontentloaded']) {
        try {
          await p.goto(norm, { waitUntil, timeout: 30000 });
          break;
        } catch {
          /* 换下一档 */
        }
      }
      await sleepMs(1800);
      return { url: p.url(), title: await p.title().catch(() => '') };
    },
    async url() {
      return p.url();
    },
    async title() {
      return p.title().catch(() => '');
    },
    async shot({ full = false, clip = null, quality = 80, tag = 'see' } = {}) {
      const file = shotPath(tag, 'jpg');
      await p.screenshot({ path: file, type: 'jpeg', quality, fullPage: !!full && !clip, ...(clip ? { clip } : {}) });
      return { file, bytes: fs.statSync(file).size };
    },
    async mouseClick(x, y) {
      await p.mouse.move(x, y, { steps: 8 });
      await sleepMs(60);
      await p.mouse.down();
      await sleepMs(50);
      await p.mouse.up();
    },
    async keyPress(key) {
      await p.keyboard.press(key);
    },
    async typeText(text) {
      await p.keyboard.type(text);
    },
    async status() {
      return { headful, profile: PROFILE_DIR, url: p.url() };
    },
  };
}

// ─────────────────────────────────────────────────────────── 高层动作

const NAV_ERR = /Execution context was destroyed|Cannot find context|Target closed|navigating|detached|Inspected target navigated|Session closed/i;

function siteOf(url) {
  const hints = [
    ['bilibili.com', 'B站'],
    ['zhihu.com', '知乎'],
    ['github.com', 'GitHub'],
    ['mp.weixin.qq.com', '公众号'],
    ['taobao.com', '淘宝'],
    ['tmall.com', '天猫'],
    ['youtube.com', 'YouTube'],
  ];
  for (const [host, name] of hints) if (String(url).includes(host)) return name;
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** 页面快照（read 的全部内容）。导航中会重试三次。 */
async function readPage(b, opts = {}) {
  const spec = {
    maxChars: Math.max(200, Math.min(40000, Number(opts.maxChars) || 2500)),
    linkLimit: Math.max(0, Math.min(80, Number.isFinite(Number(opts.linkLimit)) ? Number(opts.linkLimit) : 40)),
    btnLimit: Math.max(0, Math.min(40, Number.isFinite(Number(opts.btnLimit)) ? Number(opts.btnLimit) : 20)),
    selector: opts.selector || null,
  };
  const expr = exprOf(pageSnapshot, spec);
  let data = null;
  let lastError = null;
  for (let i = 0; i < 3 && !data; i++) {
    try {
      data = await b.eval(expr);
    } catch (e) {
      lastError = e;
      if (!NAV_ERR.test(String(e && e.message))) throw e;
      await sleepMs(700);
    }
  }
  if (!data) throw new Error('页面一直在跳，读了三次都没拿到快照：' + ((lastError && lastError.message) || ''));
  const snap = {
    backend: b.name,
    url: data.url,
    title: data.title,
    site: siteOf(data.url),
    desc: data.desc,
    text: data.text,
    textTotal: data.textTotal,
    truncated: data.truncated,
    links: data.links,
    linksTotal: data.linksTotal,
    buttons: data.buttons,
    inputs: data.inputs,
    headings: data.headings,
    forms: data.forms,
    video: data.video,
    challenge: data.challenge,
    loggedIn: data.loggedIn,
    scroll: data.scroll,
    selection: data.selection,
  };
  snap.digest = digestLine(snap);
  return snap;
}

function digestLine(s) {
  const bits = [];
  if (s.site) bits.push(s.site);
  if (s.loggedIn) bits.push('已登录');
  if (s.challenge) bits.push('⚠ 有人机校验（要主人点）');
  bits.push(`正文 ${s.textTotal} 字${s.truncated ? '（截断）' : ''} · 链接 ${s.links.length}/${s.linksTotal} · 按钮 ${s.buttons.length}`);
  if (s.video) bits.push(`视频 ${s.video.t}s/${s.video.dur}s${s.video.paused ? ' 暂停' : ' 播放中'}`);
  return `${s.title || '(无标题)'} — ${s.url}\n${bits.join(' · ')}`;
}

/** 在页面上做一个动作，并（默认）回一份新摘要。 */
async function actPage(b, arg, { receipt = true, readOpts = {} } = {}) {
  const out = await b.eval(exprOf(pageAct, arg));
  let did = out.did || '';
  if (out.needRealClick && out.box) {
    await b.mouseClick(out.box.x, out.box.y);
    did = 'real-click';
  }
  if (out.error && !out.ok) {
    // 序号失效是很常见的：给一句能自救的话
    const hint = /序号/.test(out.error) ? '（重新 browse_read 一次，序号会重排）' : '';
    throw new Error(out.error + hint);
  }
  const navigated = /navigate|click/i.test(did) || arg.action === 'goto' || arg.action === 'back' || arg.action === 'reload';
  await sleepMs(navigated ? 1600 : 500);
  const res = { ok: true, backend: b.name, did, action: arg.action, target: arg.target, box: out.box || null };
  if (receipt) {
    try {
      res.page = await readPage(b, readOpts);
    } catch (e) {
      res.pageError = String((e && e.message) || e);
    }
  }
  return res;
}

/** 把一张图变成 MCP 的 image 块（模型收得了就给图，收不了框架会降级成一行说明）。 */
function imageBlock(file) {
  try {
    const buf = fs.readFileSync(file);
    const mimeType = /\.png$/i.test(file) ? 'image/png' : 'image/jpeg';
    return { type: 'image', data: buf.toString('base64'), mimeType };
  } catch {
    return null;
  }
}

function textBlock(obj) {
  return { type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) };
}

function withImage(obj, file) {
  const content = [textBlock(obj)];
  const img = file ? imageBlock(file) : null;
  if (img) content.push(img);
  return { __mcpContent: content };
}

// ─────────────────────────────────────────────────────────── B 站小工具（视频号 → cid/时长）

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parseBv(input) {
  const m = String(input || '').match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : '';
}

async function biliView(input) {
  const bvid = parseBv(input);
  if (!bvid) throw new Error('认不出视频号：给 BV 号或 B 站链接');
  const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (j.code !== 0 || !j.data) throw new Error('B 站接口没给视频信息：' + (j.message || j.code));
  const d = j.data;
  const pages = (d.pages || []).map((p) => ({ page: Number(p.page) || 1, cid: Number(p.cid) || 0, part: p.part, duration: Number(p.duration) || 0 }));
  const first = pages[0] || { page: 1, cid: Number(d.cid) || 0, part: '正片', duration: Number(d.duration) || 0 };
  return {
    bvid: d.bvid,
    aid: d.aid,
    title: d.title,
    author: d.owner?.name || '',
    duration: Number(d.duration) || 0,
    page: first.page,
    cid: first.cid,
    pages,
    url: 'https://www.bilibili.com/video/' + d.bvid,
  };
}

// ─────────────────────────────────────────────────────────── 凭据库（只报"有没有"）

function readVault() {
  try {
    const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function publicSite(key, s) {
  const sel = s.selectors || {};
  return {
    key,
    label: s.label || key,
    mode: s.mode || 'password',
    login_url: s.login_url || '',
    has_username: !!s.username,
    has_password: !!s.password,
    selectors: { user: !!sel.user, pass: !!sel.pass, submit: !!sel.submit, code: !!sel.code, send_code: !!sel.send_code },
  };
}

// ─────────────────────────────────────────────────────────── 工具表

const tools = {
  // ── 高层：读 / 动 / 看 / 抽帧 / 一起逛 ─────────────────────────────

  browse_open: {
    description:
      '打开一个网址并直接回执（标题 / 正文 / 带序号的链接按钮 / 视频状态 / 是否已登录 / 是否有人机校验）。' +
      'backend 不给就用当前后端（managed=共享 Edge，cdp=鲸娘自己的正常 Edge，ext=主人平常那台浏览器）。' +
      '⭐ 上网优先用这一条和 browse_read / browse_act / browse_see；旧工具（browse / eval_js / screenshot）留给兜底。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整 URL（不带协议会自动补 https://）' },
        backend: { type: 'string', enum: ['managed', 'cdp', 'ext'], description: '临时切后端（默认用当前）' },
        maxChars: { type: 'number', description: '正文最多多少字（默认 2500）' },
        sound: { type: 'boolean', description: 'true = 不清音（默认把页面里的 <video> 静音，免得音箱突然响）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async run(args) {
      if (args.backend) backendName = args.backend;
      const b = await backend();
      const nav = await b.navigate(args.url);
      if (!args.sound) {
        await b.eval(`(() => { for (const v of document.querySelectorAll('video')) { try { v.muted = true } catch {} } return true })()`).catch(() => {});
      }
      const snap = await readPage(b, { maxChars: args.maxChars });
      const out = { ok: true, backend: b.name, ...nav, page: snap };
      broadcastFocus({ who: 'body', snap, note: 'open' });
      return { __mcpContent: [textBlock(out)] };
    },
  },

  browse_read: {
    description:
      '读当前页面：标题 / URL / 正文 / **带序号的链接（L0、L1…）与按钮（B0…）/ 输入框（I0…）** / 视频状态 / 登录态 / 人机校验标志。' +
      '序号是"这次 read 的序号"，交给 browse_act 用（target:"L3"）；页面一导航序号就作废，重读一次即可。',
    inputSchema: {
      type: 'object',
      properties: {
        maxChars: { type: 'number', description: '正文最多多少字（默认 2500）' },
        links: { type: 'number', description: '最多列几条链接（默认 40）' },
        buttons: { type: 'number', description: '最多列几个按钮（默认 20）' },
        selector: { type: 'string', description: '只读这个 CSS 选择器里面的正文（可选）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      const snap = await readPage(b, { maxChars: args.maxChars, linkLimit: args.links, btnLimit: args.buttons, selector: args.selector });
      broadcastFocus({ who: 'body', snap, note: 'read' });
      return { __mcpContent: [textBlock(snap)] };
    },
  },

  browse_act: {
    description:
      '在页面上做一个动作，**并自动回一份新页面摘要**（不用再补一次 read）。' +
      'action: click（target 给 L3 / B1 / I0 序号、text:按钮文字、css:选择器）/ fill（target + value）/ key（value="Enter"）/ ' +
      'scroll（value=像素，正=下滚）/ hover / select / focus / video（value=play|pause|seek|mute|unmute，seek 配 at）/ goto（value=url）/ back / reload。' +
      'real:true = 用真鼠标点（个别站点只吃 trusted 事件）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'fill', 'key', 'scroll', 'hover', 'select', 'focus', 'video', 'goto', 'back', 'reload'],
        },
        target: { type: 'string', description: 'click/fill/hover/select 的目标：L3、B1、I0、text:登录、css:.btn' },
        value: { type: 'string', description: 'fill 的内容 / key 的键名 / scroll 的像素 / video 的动作 / goto 的网址' },
        at: { type: 'number', description: 'video seek 到第几秒' },
        real: { type: 'boolean', description: 'true = 真鼠标点击（trusted）' },
        receipt: { type: 'boolean', description: '动作后是否回页面摘要（默认 true）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      const action = String(args.action || '');
      if (action === 'goto') {
        const nav = await b.navigate(String(args.value || ''));
        const snap = await readPage(b, {});
        broadcastFocus({ who: 'body', snap, note: 'goto' });
        return { __mcpContent: [textBlock({ ok: true, backend: b.name, ...nav, page: snap })] };
      }
      if (action === 'back' || action === 'reload') {
        if (b.name === 'ext') {
          await b.eval(action === 'back' ? 'history.back(); true' : 'location.reload(); true');
        } else {
          await (action === 'back' ? b.page.goBack({ timeout: 20000 }).catch(() => {}) : b.page.reload({ timeout: 20000 }).catch(() => {}));
        }
        await sleepMs(1500);
        const snap = await readPage(b, {});
        return { __mcpContent: [textBlock({ ok: true, backend: b.name, did: action, page: snap })] };
      }
      if (action === 'key') {
        await b.keyPress(String(args.value || 'Enter'));
        await sleepMs(900);
        const snap = await readPage(b, {});
        return { __mcpContent: [textBlock({ ok: true, backend: b.name, did: 'key', key: args.value, page: snap })] };
      }
      const out = await actPage(b, {
        action,
        target: args.target,
        value: args.value,
        at: args.at,
        real: args.real === true,
      }, { receipt: args.receipt !== false });
      if (out.page) broadcastFocus({ who: 'body', snap: out.page, note: 'act:' + action });
      return { __mcpContent: [textBlock(out)] };
    },
  },

  browse_see: {
    description:
      '看一眼现在长什么样：截图**直接给图**（不必再 read_image），并附一句说明。' +
      'full:true 截整页；selector 给元素则只截那个元素。默认视口截图（快、够用）。',
    inputSchema: {
      type: 'object',
      properties: {
        full: { type: 'boolean', description: 'true = 整页长图（很高时会被截断）' },
        selector: { type: 'string', description: '只截这个 CSS 选择器对应的元素' },
        quality: { type: 'number', description: 'JPEG 质量，默认 80（越大越清楚也越大）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      let clip = null;
      let note = '';
      if (args.selector) {
        const box = await b.eval(
          `(() => { const el = document.querySelector(${JSON.stringify(String(args.selector))}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } })()`,
        );
        if (!box) throw new Error('没找到这个元素：' + args.selector);
        clip = box.width > 4 && box.height > 4 ? box : null;
        note = `元素 ${args.selector}`;
      } else {
        const meta = await b.eval(
          `(() => ({ title: document.title, url: location.href, w: innerWidth, h: innerHeight, y: Math.round(scrollY) }))()`,
        );
        note = `${meta.title || '(无标题)'} · ${meta.url} · ${meta.w}x${meta.h}（滚到 ${meta.y}）`;
      }
      const shot = await b.shot({ full: args.full === true, clip, quality: Number(args.quality) || 80, tag: 'see' });
      return withImage({ ok: true, backend: b.name, screenshot: shot.file, bytes: shot.bytes, note }, shot.file);
    },
  },

  browse_frames: {
    description:
      '把一集的画面压成一张总览图（9 帧联系表，直接给图）。' +
      'B 站走官方进度条缩略图（纯 HTTP、几百毫秒、不用 ffmpeg）；其它站点在当前页 seek 抽帧（仅 managed / cdp）。' +
      'input 给 BV/链接就抽那一集；不给就抽**当前页**（当前页得是 B 站视频或带 <video> 的页面）。',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'BV/av/链接（可选；不给就用当前页）' },
        times: { type: 'string', description: '指定时间点，逗号分隔秒数，如 "11,45,90"（可选）' },
        pct: { type: 'string', description: '指定百分比，如 "10,50,90"（可选）' },
        count: { type: 'number', description: '抽几帧（默认 9）' },
        cols: { type: 'number', description: '几列（默认 3）' },
        page: { type: 'number', description: '第几 P（默认当前 P / 1）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      let meta = null;
      if (args.input) meta = await biliView(args.input);
      else {
        const here = await b.eval('location.href').catch(() => '');
        const bv = parseBv(here);
        if (bv) meta = await biliView(bv);
      }
      let sheet;
      let err1 = '';
      if (meta) {
        const pageNo = Math.max(1, Number(args.page) || biliPageFromUrl(await b.eval('location.href').catch(() => '')) || 1);
        const p = meta.pages.find((x) => x.page === pageNo) || meta.pages[0];
        try {
          sheet = await framesFromSprite({
            video: { ...meta, cid: p.cid, page: p.page, duration: p.duration || meta.duration },
            at: args.times || [],
            pct: args.pct ?? null,
            count: args.count,
            cols: args.cols,
          });
        } catch (e) {
          err1 = '缩略图路线失败：' + e.message;
        }
      }
      if (!sheet) {
        try {
          const shotClip = async () => {
            const box = await b.eval(`(() => { const v = document.querySelector('video'); if (!v) return null; const r = v.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } })()`);
            if (!box || box.width < 8) return null;
            const s = await b.shot({ clip: box, quality: 90, tag: 'frame' });
            return fs.readFileSync(s.file);
          };
          sheet = await framesFromPage({
            evalPage: (code) => b.eval(code),
            shotClip,
            at: args.times || [],
            pct: args.pct ?? null,
            count: args.count,
            cols: args.cols,
            title: await b.title(),
          });
        } catch (e) {
          throw new Error((err1 ? err1 + '；' : '') + '浏览器抽帧也失败：' + e.message);
        }
      }
      return withImage({ ok: true, backend: b.name, ...sheet }, sheet.file);
    },
  },

  browse_focus: {
    description:
      '一起逛的「我现在看这儿」：把当前页面（URL/标题/选中的文字/视频进度）广播到共用焦点文件。' +
      '双方各开各的浏览器也能一起逛——对方 browse_focus 后这边 browse_wait 会醒。who 用来区分是谁（默认 body）。',
    inputSchema: {
      type: 'object',
      properties: {
        who: { type: 'string', description: '谁在广播（默认 body；分身那边用 peer）' },
        note: { type: 'string', description: '附一句话（可选）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      const snap = await readPage(b, { maxChars: 600, linkLimit: 0, btnLimit: 0 });
      const f = broadcastFocus({ who: args.who || 'body', snap, note: args.note || '' });
      return {
        ok: true,
        focus: f,
        file: path.join(DATA, 'focus.json').replace(/\\/g, '/'),
        hint: '对方 browse_wait 就会醒；也可以让他 browse_act action=goto value=<url> 跟过去。',
      };
    },
  },

  browse_wait: {
    description:
      '「等人」：挂起等对方换焦点或说一句话，最长 timeoutSec（默认 120 秒，上限 600）。' +
      '不轮询烧 token——事件到了才返回；超时就回"没人动"和当前焦点。',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutSec: { type: 'number', description: '最多等多少秒（默认 120，上限 600）' },
        who: { type: 'string', description: '我是谁（默认 body；对方的事件才算数）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const r = await waitFocus({ who: args.who || 'body', timeoutMs: (Number(args.timeoutSec) || 120) * 1000 });
      return { ...r, focusFile: path.join(DATA, 'focus.json').replace(/\\/g, '/') };
    },
  },

  browse_say: {
    description: '一起逛时留一句话给对方（不是聊天消息，是焦点旁边的小纸条）。对方 browse_wait 会收到。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要留的话' },
        who: { type: 'string', description: '谁留的（默认 body）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    async run(args) {
      const n = sayNote({ who: args.who || 'body', text: args.text });
      return { ok: true, note: n };
    },
  },

  browse_session: {
    description:
      '看这台「上网的手」现在什么状态：当前后端、页面、登录态、三个后端各能不能用、共用焦点（谁在看哪儿）。先调它再决定用哪条路。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      const out = { current: backendName, backends: {}, focus: readFocus(), notes: readNotes(3) };
      // ⚠ 只报"在不在"，**不为了看一眼状态就把浏览器拉起来**——否则一次 browse_session
      //   会在主人桌面上凭空弹一个 Edge 窗口。要起浏览器由真正的动作去起。
      if (context && page && !page.isClosed()) {
        out.backends.managed = { ok: true, url: page.url(), title: await page.title().catch(() => '') };
      } else {
        out.backends.managed = { ok: false, hint: '还没起（第一次用 browse_open 会自动起一台）；profile 在 ' + PROFILE_DIR };
      }
      // cdp
      try {
        const up = await cdpProbe();
        out.backends.cdp = up
          ? { ok: true, url: CDP_URL, browser: up.Browser }
          : { ok: false, hint: '还没起（调一次 browse_open backend=cdp 会自动起一台正常 Edge + 独立 profile）' };
      } catch (e) {
        out.backends.cdp = { ok: false, error: e.message };
      }
      // ext
      const st = await relayStatus();
      out.backends.ext = st
        ? { ok: !!(st.extension && st.extension.connected), relay: RELAY_URL, extension: st.extension || null }
        : { ok: false, hint: '中继没起（第一次用 ext 后端会自动起）；扩展装法见 mcp-browser/extension/README.md' };
      return out;
    },
  },

  browse_service: {
    description:
      '管这三个后端自己的进程：action=stop 收掉本机中继（9334）；action=close-cdp 关掉鲸娘那台正常 Edge；' +
      'action=start 预热中继；action=status 只看。⛔ 不碰 managed（它就是本进程的一部分）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'close-cdp'], description: '默认 status' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const action = String(args.action || 'status');
      if (action === 'start') {
        await ensureRelay();
        return { ok: true, relay: await relayStatus() };
      }
      if (action === 'stop') {
        try {
          await fetch(RELAY_URL + '/shutdown', { method: 'POST', signal: AbortSignal.timeout(2000) });
        } catch {
          /* 本来就没跑，不算错 */
        }
        await sleepMs(400);
        return { ok: true, relay: (await relayStatus()) ? '还在（可能刚重启）' : '已收掉' };
      }
      if (action === 'close-cdp') {
        if (cdpBrowser) {
          try {
            await cdpBrowser.close();
          } catch {}
          cdpBrowser = null;
          cdpCtx = null;
          cdpPage = null;
        }
        for (let i = 0; i < 16; i++) {
          if (!(await cdpProbe())) return { ok: true, note: '鲸娘那台 Edge 已关' };
          await sleepMs(300);
        }
        // 兜底：CDP 关不掉就按 profile 路径找进程杀（dsh 重启留下的僵尸调试口也这样收）
        const killed = [];
        try {
          const { execFileSync } = await import('node:child_process');
          const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${CDP_PROFILE.replace(/'/g, "''")}*' } | ForEach-Object { $_.ProcessId }`;
          const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
          for (const pid of out.split(/\s+/).filter(Boolean)) {
            try {
              execFileSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore' });
              killed.push(pid);
            } catch {}
          }
        } catch {}
        const still = await cdpProbe();
        return { ok: !still, note: still ? '端口还在（可能有另一台 Edge 占着 9333）' : '已按 profile 收掉', killed };
      }
      return { ok: true, relay: await relayStatus(), cdpPort: !!(await cdpProbe()) };
    },
  },

  browse_set_backend: {
    description: '切默认后端：managed（共享 Edge，干净）/ cdp（鲸娘自己那台正常 Edge）/ ext（主人平常那台浏览器）。',
    inputSchema: {
      type: 'object',
      properties: { backend: { type: 'string', enum: ['managed', 'cdp', 'ext'] } },
      required: ['backend'],
      additionalProperties: false,
    },
    async run(args) {
      backendName = String(args.backend);
      return { ok: true, current: backendName };
    },
  },

  // ── 登录（凭据永不过对话）──────────────────────────────────────

  login_sites: {
    description:
      '列出本地凭据库里已配置的站点（站点 key / 登录地址 / 是否已存账号密码 / 填表选择器是否齐备）。只报"有没有"，绝不返回账号密码本身。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      const v = readVault();
      const sites = Object.entries(v).map(([k, s]) => publicSite(k, s || {}));
      return {
        vault_file: VAULT_FILE,
        exists: fs.existsSync(VAULT_FILE),
        count: sites.length,
        sites,
        hint: '库里没有想要站点时：双击 mcp-browser/vault.cmd 用键盘目录界面录入（密码隐藏输入）；或 node mcp-browser/vault.mjs set <key> --url <登录页> --user <账号>。',
      };
    },
  },

  browse_login: {
    description:
      '用本地凭据库登录（在当前后端上）：打开登录页 → 按库里选择器填账号密码 → 提交。账密由进程自己读写，不出现在返回值/日志里。' +
      '撞滑块/验证码就**停手**并回报页面状态——主人在那个可见窗口里点一下即可，不重试、不绕过。',
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', description: '凭据库里的站点 key（先用 login_sites 看）' },
        submit: { type: 'boolean', description: '是否点提交（默认 true）' },
        code: { type: 'string', description: '短信/邮箱验证码（仅 mode=phone 时需要）' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    async run(args) {
      const v = readVault();
      const s = v[args.site];
      if (!s) throw new Error(`凭据库里没有站点 "${args.site}"；先调 login_sites 看已配置的 key`);
      if (!s.login_url) throw new Error(`站点 "${args.site}" 缺 login_url`);
      const sel = s.selectors || {};
      const mode = s.mode || (sel.pass ? 'password' : 'phone');
      const b = await backend();
      await b.navigate(s.login_url);
      await sleepMs(2000);
      const filled = [];
      if (sel.user && s.username) {
        await b.eval(exprOf(pageAct, { action: 'fill', target: 'css:' + sel.user, value: String(s.username) }));
        filled.push('user');
      }
      if (mode === 'password' && sel.pass && s.password) {
        await b.eval(exprOf(pageAct, { action: 'fill', target: 'css:' + sel.pass, value: String(s.password) }));
        filled.push('pass');
      }
      if (mode === 'phone') {
        if (sel.send_code && s.username && !args.code) {
          await b.eval(exprOf(pageAct, { action: 'click', target: 'css:' + sel.send_code })).catch(() => {});
          await sleepMs(1500);
        }
        if (args.code && sel.code) {
          await b.eval(exprOf(pageAct, { action: 'fill', target: 'css:' + sel.code, value: String(args.code) }));
          filled.push('code');
        }
      }
      let submitted = false;
      if (args.submit !== false && sel.submit && mode === 'password') {
        await b.eval(exprOf(pageAct, { action: 'click', target: 'css:' + sel.submit, real: true }));
        submitted = true;
        await sleepMs(4000);
      }
      const snap = await readPage(b, { maxChars: 1200 });
      const shot = await b.shot({ tag: 'login' });
      return withImage(
        {
          ok: true,
          site: args.site,
          backend: b.name,
          mode,
          filled,
          submitted,
          page: snap,
          screenshot: shot.file,
          note: snap.challenge
            ? '⚠ 停在人机校验/二次风控：请在那个可见窗口里自己点完（登录态会存进 profile）。不要反复重试。'
            : submitted
              ? '已提交。登录态留在浏览器 profile 里。'
              : '已按库中配置填写，未提交。',
        },
        shot.file,
      );
    },
  },

  // ── 旧工具（保留兼容；默认不再用它们拼流程）──────────────────

  browse: {
    description: '【旧】在共享浏览器打开 URL，返回标题/文本/截图路径。新代码请用 browse_open（自带摘要与序号）。',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const nav = await b.navigate(args.url);
      const snap = await readPage(b, { maxChars: 3000 });
      const shot = await b.shot({ tag: 'browse' });
      return { url: nav.url, title: nav.title, text: snap.text, screenshot: shot.file };
    },
  },

  get_text: {
    description: '【旧】返回当前页面全部可见文本（可截断）。新代码用 browse_read。',
    inputSchema: { type: 'object', properties: { maxChars: { type: 'number' } }, additionalProperties: false },
    async run(args) {
      const b = await backend();
      const text = await b.eval('document.body.innerText').catch(() => '');
      return { url: await b.url(), text: String(text).slice(0, args.maxChars ?? 20000), total: String(text).length };
    },
  },

  screenshot: {
    description: '【旧】截图存成文件并返回路径。新代码用 browse_see（直接给图）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      const b = await backend();
      const shot = await b.shot({ tag: 'shot' });
      return { url: await b.url(), screenshot: shot.file };
    },
  },

  click_text: {
    description: '【旧】点包含给定文本的第一个可点元素。新代码用 browse_act（target:"text:…"）。',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const r = await actPage(b, { action: 'click', target: 'text:' + args.text }, { receipt: true });
      return { url: r.page?.url || '', text: (r.page?.text || '').slice(0, 3000), page: r.page };
    },
  },

  fill_and_submit: {
    description: '【旧】在最后一个文本框里填内容回车。新代码用 browse_act fill + key。',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const idx = await b.eval(
        `(() => { const list = [...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2 }); const el = list[list.length - 1]; if (!el) return -1; document.querySelectorAll('[data-dsh-mark]').forEach((x) => { x.removeAttribute('data-bg'); x.removeAttribute('data-dsh-mark') }); el.setAttribute('data-bg', 'I0'); el.setAttribute('data-dsh-mark', '1'); return 0 })()`,
      );
      if (idx !== 0) throw new Error('页面上没有可见的输入框');
      await b.eval(exprOf(pageAct, { action: 'fill', target: 'I0', value: String(args.value) }));
      await b.keyPress('Enter');
      await sleepMs(1500);
      const snap = await readPage(b, { maxChars: 3000 });
      return { url: snap.url, text: snap.text, page: snap };
    },
  },

  press_key: {
    description: '【旧】按一个键（Enter / Escape / ArrowDown …）。新代码用 browse_act action=key。',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      await b.keyPress(args.key);
      await sleepMs(800);
      return { url: await b.url(), screenshot: (await b.shot({ tag: 'key' })).file };
    },
  },

  click: {
    description: '【旧】按 CSS 选择器点第一个元素。新代码用 browse_act（target:"css:…"）。',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' } }, required: ['selector'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const r = await actPage(b, { action: 'click', target: 'css:' + args.selector }, { receipt: true });
      return { url: r.page?.url || '', text: (r.page?.text || '').slice(0, 3000), page: r.page };
    },
  },

  fill_field: {
    description: '【旧】按 CSS 选择器往输入框填内容（不提交）。新代码用 browse_act fill。',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, value: { type: 'string' } }, required: ['selector', 'value'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const r = await b.eval(exprOf(pageAct, { action: 'fill', target: 'css:' + args.selector, value: String(args.value) }));
      if (r && r.error) throw new Error(r.error);
      return { url: await b.url(), ok: true };
    },
  },

  click_at: {
    description:
      '【旧】按视口坐标点击（真 CDP 鼠标：分步移动再按下抬起）。画在图里的目标（点选验证码）用它。' +
      '注意 DPR=1.5：从 2560 宽的截图量出来的坐标要 ÷1.5 才是这里的 CSS px。',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        steps: { type: 'number' },
        jitter: { type: 'number' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    async run(args) {
      const b = await backend();
      const jitter = Number.isFinite(args.jitter) ? Math.max(0, Math.min(8, args.jitter)) : 2;
      const jx = args.x + (Math.random() * 2 - 1) * jitter;
      const jy = args.y + (Math.random() * 2 - 1) * jitter;
      if (b.name === 'ext') {
        await extCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(jx), y: Math.round(jy), button: 'none' });
        await sleepMs(90);
        await extCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(jx), y: Math.round(jy), button: 'left', clickCount: 1 });
        await sleepMs(50);
        await extCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(jx), y: Math.round(jy), button: 'left', clickCount: 1 });
      } else {
        const steps = Number.isFinite(args.steps) && args.steps > 0 ? Math.min(60, Math.floor(args.steps)) : 14;
        await b.page.mouse.move(jx, jy, { steps });
        await sleepMs(120);
        await b.page.mouse.down();
        await sleepMs(50);
        await b.page.mouse.up();
      }
      return { clicked: [Math.round(jx), Math.round(jy)], backend: b.name };
    },
  },

  eval_js: {
    description: '【兜底】在页面里执行 JS 并返回结果（支持 async/await 与 fetch）。日常读取用 browse_read，别用它拼流程。',
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
    async run(args) {
      const b = await backend();
      const out = await b.eval(
        `(async () => { const r = await eval(${JSON.stringify(String(args.code))}); return typeof r === 'string' ? r : JSON.stringify(r) })()`,
      );
      return { url: await b.url(), backend: b.name, result: out };
    },
  },

  dl: {
    description: '通过 Node 直接下载任意 URL（二进制也支持）到工作区指定路径，返回文件大小。',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, path: { type: 'string' } }, required: ['url', 'path'], additionalProperties: false },
    async run(args) {
      const resp = await fetch(args.url, { redirect: 'follow', signal: AbortSignal.timeout(300000) });
      const buf = Buffer.from(await resp.arrayBuffer());
      const abs = path.resolve(args.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
      return { ok: true, status: resp.status, file: abs, bytes: buf.length, contentType: resp.headers.get('content-type') };
    },
  },

  http_get: {
    description: '通过 Node 直接发起 HTTP 请求（可带 headers/body/method），返回状态码与响应文本（用于调 JSON 接口）。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' }, headers: { type: 'object', description: '额外的请求头（键与值都是字符串）' }, body: { type: 'string' }, method: { type: 'string' } },
      required: ['url'],
      additionalProperties: false,
    },
    async run(args) {
      const resp = await fetch(args.url, {
        method: args.method ?? 'GET',
        headers: args.headers ?? {},
        body: args.body,
        signal: AbortSignal.timeout(60000),
      });
      const text = await resp.text();
      return { ok: resp.ok, status: resp.status, url: resp.url, body: text.slice(0, 200000) };
    },
  },

  set_headful: {
    description: '【managed 专用】切可见/无头窗口。下一次调用生效；登录态在持久 profile 里，不丢。',
    inputSchema: { type: 'object', properties: { headful: { type: 'boolean' } }, required: ['headful'], additionalProperties: false },
    async run(args) {
      headful = !!args.headful;
      try {
        if (context) await context.close();
      } catch {}
      context = null;
      page = null;
      return { mode: headful ? 'headful (visible window)' : 'headless (invisible)' };
    },
  },

  set_window: {
    description: '【managed 专用】调可见窗口大小/位置（重开生效，登录态不丢）。',
    inputSchema: {
      type: 'object',
      properties: { width: { type: 'number' }, height: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' } },
      additionalProperties: false,
    },
    async run(args) {
      if (args.width) winW = Math.max(400, Math.floor(args.width));
      if (args.height) winH = Math.max(300, Math.floor(args.height));
      winX = Math.max(0, Math.floor(args.x ?? winX));
      winY = Math.max(0, Math.floor(args.y ?? winY));
      if (headful && context) {
        try {
          await context.close();
        } catch {}
        context = null;
        page = null;
      }
      return { window: `${winW}×${winH} at (${winX},${winY})` };
    },
  },

  clear_profile: {
    description: '清空 managed 后端的持久化 profile（等于退出所有站点登录）。慎用：只有主人明确要求时才能调。',
    inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'], additionalProperties: false },
    async run(args) {
      if (args.confirm !== true) throw new Error('需要 confirm: true');
      try {
        if (context) await context.close();
      } catch {}
      context = null;
      page = null;
      fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
      return { ok: true, cleared: PROFILE_DIR };
    },
  },
};

// 旧工具名 autologin 保留（指向新的 browse_login 实现，行为一致）
tools.autologin = {
  description: '【旧】用本地凭据库自动登录。新代码用 browse_login（可指定后端，回执更全）。',
  inputSchema: tools.browse_login.inputSchema,
  run: (args) => tools.browse_login.run(args),
};

function biliPageFromUrl(url) {
  const m = String(url || '').match(/[?&]p=(\d+)/i);
  return m ? Math.max(1, Number(m[1])) : 1;
}

// ─────────────────────────────────────────────────────────── MCP 线路

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 1) }], isError: false };
}
function errResult(msg) {
  return { content: [{ type: 'text', text: `ERROR: ${msg}` }], isError: true };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'browser', version: '2.0.0' },
        },
      }) + '\n',
    );
  } else if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    // 无响应
  } else if (msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })),
        },
      }) + '\n',
    );
  } else if (msg.method === 'tools/call') {
    const { name, arguments: raw } = msg.params ?? {};
    const tool = tools[name];
    try {
      if (!tool) throw new Error(`unknown tool: ${name}`);
      const out = await tool.run(raw ?? {});
      const result = out && out.__mcpContent ? { content: out.__mcpContent, isError: false } : textResult(out);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: errResult(e.message) }) + '\n');
    }
  }
});

rl.on('close', async () => {
  try {
    if (context) await context.close();
  } catch {}
  process.exit(0);
});
