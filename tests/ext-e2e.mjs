/**
 * ext-e2e.mjs — 「主人平常那台浏览器」这条路的端到端自测。
 *
 * 它验证的是**真扩展 + 真 chrome.debugger + 真中继 + 真 MCP 工具**整条链：
 *   ① 另起一台 Edge（临时 profile + --load-extension 装本目录的扩展）
 *   ② 从调试端口认出扩展 id，打开扩展自己的 popup 页面，
 *      在扩展上下文里跑 `chrome.runtime.sendMessage({op:'auth'})` —— 等价于主人点那个按钮
 *   ③ 中继看到扩展连上、授权 1 个标签页
 *   ④ MCP 用 backend=ext 打开网页 / 读 / 动 / 截图
 *
 * 跑法：node tests\ext-e2e.mjs
 * ⚠ 会在桌面弹一台临时 Edge 窗口（约 30–60 秒），跑完自己关掉；**不动主人在用的浏览器**。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMcp, ok } from './rpc-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const ENTRY = path.join(ROOT, 'browser-mcp.mjs');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const TEST_CDP_PORT = 9335;
const TEST_CDP = `http://127.0.0.1:${TEST_CDP_PORT}`;
const RELAY = 'http://127.0.0.1:9334';
const PROFILE = path.join(os.tmpdir(), 'whale-ext-e2e-' + Date.now());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function j(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

let edge = null;
let mcp = null;

async function shutdownEdge() {
  try {
    const v = await j(TEST_CDP + '/json/version');
    if (v && v.webSocketDebuggerUrl) {
      // 直接连上去发 Browser.close
      const { loadPw } = await import('../lib/util.mjs');
      const { chromium } = loadPw();
      const b = await chromium.connectOverCDP(TEST_CDP, { timeout: 5000 });
      await b.close().catch(() => {});
    }
  } catch {}
  try {
    edge?.kill();
  } catch {}
  await sleep(800);
  try {
    fs.rmSync(PROFILE, { recursive: true, force: true });
  } catch {}
}

try {
  // 0) 中继必须在跑（MCP 也会自己起，但这里先起好方便看状态）
  let relay = await j(RELAY + '/status');
  if (!relay) {
    edge = spawn(process.execPath, [path.join(ROOT, 'ext-relay.mjs')], { detached: true, stdio: 'ignore' });
    edge.unref();
    edge = null;
    for (let i = 0; i < 24 && !relay; i++) {
      await sleep(300);
      relay = await j(RELAY + '/status');
    }
  }
  ok(!!relay, '本机中继在跑', relay ? RELAY : '起不来');

  // 1) 起一台带扩展的临时 Edge
  fs.mkdirSync(PROFILE, { recursive: true });
  edge = spawn(
    EDGE,
    [
      `--remote-debugging-port=${TEST_CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      `--load-extension=${EXT}`,
      `--disable-extensions-except=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--suppress-message-center-popups',
      '--window-size=1024,780',
      '--window-position=680,60',
      'https://www.bilibili.com/',
    ],
    { detached: true, stdio: 'ignore' },
  );
  edge.unref();

  // 2) 等扩展的 service worker 出现在调试端口上（extension id 就在它的 URL 里）
  let extId = '';
  for (let i = 0; i < 60 && !extId; i++) {
    await sleep(500);
    const list = await j(TEST_CDP + '/json/list');
    for (const t of list || []) {
      const m = String(t.url || '').match(/^chrome-extension:\/\/([a-p]{32})\//);
      if (m) {
        extId = m[1];
        break;
      }
    }
  }
  ok(!!extId, 'Edge 把扩展装起来了（认到扩展 id）', extId || '没认到 —— Edge 可能不允许命令行装扩展');

  if (extId) {
    const { loadPw } = await import('../lib/util.mjs');
    const { chromium } = loadPw();
    const browser = await chromium.connectOverCDP(TEST_CDP, { timeout: 15000 });
    const ctx = browser.contexts()[0];

    // 等扩展自己连上中继（自动配对拿了 token）
    let st = null;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      st = await j(RELAY + '/status');
      if (st?.extension?.connected) break;
    }
    ok(!!st?.extension?.connected, '扩展自动配上对并连上了中继', st?.extension?.connected ? `v${st.extension.version}` : '没连上');

    // 3) 用中继的「交接页」授权 = 主人在那个标签页里点一下（浏览器里最省事的那条路）
    const page0 = ctx.pages().find((p) => !/^chrome-extension:/i.test(p.url())) || (await ctx.newPage());
    await page0.goto(RELAY + '/handoff', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(500);
    const btnDisabled = await page0.$eval('#go', (el) => el.disabled).catch(() => true);
    ok(btnDisabled === false, '交接页认到了扩展（按钮可点）');
    await page0.click('#go').catch(() => {});
    await sleep(1800);
    const msgText = (await page0.textContent('#msg').catch(() => '')) || '';
    ok(/已交出去/.test(msgText), '交接页一键授权成功', msgText.replace(/\s+/g, ' ').trim().slice(0, 70));
    st = await j(RELAY + '/status');
    ok((st?.extension?.tabs || []).length >= 1, '中继看到 1 个已授权标签页', String(st?.extension?.tabs?.[0]?.url || '').slice(0, 80));
    // 4) 让 MCP 从 ext 后端走一遍高层动作
    mcp = startMcp(ENTRY);
    await mcp.init();
    const opened = await mcp.tool('browse_open', { url: 'https://www.bilibili.com/', backend: 'ext', json: true }, 120000);
    if (opened.isError) {
      ok(false, 'ext 后端 browse_open 失败', opened.text.slice(0, 300));
    } else {
      const p = opened.json?.page || {};
      ok(/bilibili\.com/.test(p.url || ''), 'ext 后端打开了真浏览器里的页面', String(p.url).slice(0, 70));
      ok(typeof p.digest === 'string', 'ext 后端能读页面（摘要）', p.digest?.split('\n')[1]?.slice(0, 70));

      const read = await mcp.tool('browse_read', { maxChars: 800, links: 10, json: true }, 60000);
      ok(!read.isError && (read.json?.links || []).length > 0, 'ext 后端能读带序号的链接', `${read.json?.links?.length} 条`);

      const see = await mcp.tool('browse_see', {}, 60000);
      ok(!see.isError && see.images.length === 1, 'ext 后端能截图（真浏览器截的）', `${((see.json?.bytes || 0) / 1024).toFixed(0)} KB`);

      const act = await mcp.tool('browse_act', { action: 'scroll', value: 400, json: true }, 60000);
      ok(!act.isError && act.json?.did === 'scroll', 'ext 后端能滚动');

      const key = await mcp.tool('browse_act', { action: 'key', value: 'Escape' }, 60000);
      ok(!key.isError, 'ext 后端能发按键（真 Input 事件）');

      // 危险的边界：没授权的标签页不能碰
      await mcp.tool('browse_set_backend', { backend: 'managed' }, 20000);
    }
    await browser.close().catch(() => {});
  }
} catch (e) {
  ok(false, '自测异常中断', String((e && e.stack) || e).slice(0, 800));
} finally {
  try {
    mcp?.stop();
  } catch {}
  await shutdownEdge();
  console.log('\n（临时 Edge 已关）');
}




