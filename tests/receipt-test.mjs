/**
 * receipt-test.mjs — 回执口径 + 工具面的单元自测（**不起浏览器、不 spawn 子进程**）。
 *
 * 为什么要有这一份：
 *  ① 回执是 2026-10-21 被反馈的核心（一页 1.5k–3.4k 字把上下文灌满）——截断/落盘/挑战页收缩
 *     这些行为必须当场能验，而不是等重启 dsh 之后靠真站点试；
 *  ② 工具面（29 → 22）与 schema 也要能量 —— 沙箱里 spawn 子进程会被挡（EPERM），
 *     所以 browser-mcp.mjs 现在**可以被 import**（只导出 tools，不起服务器）。
 *
 * 跑法：node tests\receipt-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 落点换到临时目录：别把测试快照写进项目的 .data/
const TMP = path.join(os.tmpdir(), 'mcp-browser-receipt-test-' + Date.now());
process.env.DSH_BROWSER_DATA = TMP;
process.env.DSH_BROWSER_SNAPS = path.join(TMP, 'snaps');

let pass = 0;
let fail = 0;
function ok(cond, label, extra = '') {
  if (cond) {
    pass++;
    console.log(`PASS ${label}${extra ? ' :: ' + extra : ''}`);
  } else {
    fail++;
    process.exitCode = 1;
    console.log(`FAIL ${label}${extra ? ' :: ' + extra : ''}`);
  }
}

const receipt = await import('../lib/receipt.mjs');
const pagesnap = await import('../lib/pagesnap.mjs');
const server = await import('../browser-mcp.mjs');

const LONG =
  '这是一段用来占位的中文正文，模拟真实新闻页那种一段接一段的长文本。' +
  '它的长度要明显超过默认的 800 字上限，这样才能验"默认只示前 800、被截断就落盘"。';

function makeSnap(over = {}) {
  const text = LONG.repeat(40); // ~2400+ 字
  const links = Array.from({ length: 87 }, (_, i) => ({
    i,
    text: '链接' + i,
    href: `https://example.com/p/${i}?from=test`,
    y: 100 + i,
  }));
  const buttons = Array.from({ length: 22 }, (_, i) => ({ i, text: '按钮' + i }));
  const inputs = Array.from({ length: 8 }, (_, i) => ({
    i,
    tag: 'input',
    type: i === 0 ? 'text' : 'text',
    placeholder: '框' + i,
    name: 'f' + i,
    filled: i === 0,
  }));
  return {
    backend: 'managed',
    url: 'https://example.com/news/1',
    title: '示例页',
    site: 'example.com',
    desc: '简介',
    text,
    textTotal: text.length,
    truncated: false,
    links,
    linksTotal: 130,
    buttons,
    inputs,
    headings: [{ tag: 'h1', text: '大标题' }],
    forms: 1,
    video: null,
    challenge: false,
    loggedIn: true,
    scroll: { y: 0, height: 4200, view: 800 },
    selection: '',
    marks: { links: 87, buttons: 22, inputs: 8 },
    ...over,
  };
}

// ① 默认瘦：800 字 / 10 链接 / 8 按钮 / 6 输入框
{
  const snap = makeSnap();
  const { view, out } = receipt.renderView(snap, {});
  ok(view.text.length === receipt.LEAN.maxChars, '默认正文截到 800 字', `${view.text.length}`);
  ok(view.links.length === 10, '默认只列 10 条链接', `${view.links.length}/${view.linksAvail}`);
  ok(view.buttons.length === 8, '默认只列 8 个按钮');
  ok(view.inputs.length === 6, '默认只列 6 个输入框');
  ok(view.truncated === true && view.cut === true, '被截断时标记 cut');
  ok(typeof out === 'string' && out.includes('正文'), '默认回文本回执（不是 JSON）', out.split('\n')[0].slice(0, 60));
  ok(out.includes('L0 链接0 → /p/0?from=test'), '链接行：同源只给路径（省字）', (out.match(/^L0 .*$/m) || [''])[0]);
  ok(out.includes('快照：'), '截断时回执里给快照路径', (out.match(/快照：.*/) || [''])[0]);
  const rel = (out.match(/快照：(.+)/) || [])[1] || '';
  const WS_ROOT = path.resolve(import.meta.dirname, '..', '..');
  const snapFile = path.isAbsolute(rel) ? rel : path.join(WS_ROOT, rel);
  ok(/snap-\d{8}-\d{6}-\d{2}\.json$/.test(rel), '快照文件名带时间戳', rel);
  ok(fs.existsSync(snapFile), '快照真的落盘了', snapFile);
  const saved = fs.existsSync(snapFile) ? JSON.parse(fs.readFileSync(snapFile, 'utf8')) : {};
  ok(String(saved.text || '').length === snap.text.length, '落盘的是整份正文（不是截断的 800）', `${String(saved.text || '').length} 字`);
}

// ② full：大份
{
  const snap = makeSnap();
  const { view } = receipt.renderView(snap, { full: true, save: false });
  ok(view.text.length === Math.min(snap.text.length, receipt.FULL.maxChars), 'full 正文上限 8000', `${view.text.length}`);
  ok(view.links.length === 40, 'full 列 40 条链接');
  ok(view.buttons.length === 20, 'full 列 20 个按钮');
  ok(view.headings.length === 1 && view.desc === '简介', 'full 带标题/简介');
}

// ③ json：结构化且字段名与旧版对齐
{
  const snap = makeSnap();
  const out = receipt.renderSnap(snap, { json: true, save: false });
  ok(out && typeof out === 'object', 'json:true 回对象');
  ok(out.url && out.title && Array.isArray(out.links) && out.links.length === 10, 'json 里有 url/title/links');
  ok(out.textTotal === snap.textTotal && out.truncated === true, 'json 里带 volume 与截断标记');
  ok(typeof out.digest === 'string' && out.digest.includes('\n'), 'json 里保留 digest（旧接口兼容）');
  ok(out.snapshot === undefined, 'save:false 时不留快照指针');
}

// ④ 人机校验：不吐正文/列表，只叫人停手
{
  const snap = makeSnap({ challenge: true });
  const { view, out } = receipt.renderView(snap, {});
  ok(out.startsWith('⚠ 人机校验'), '挑战页回执以警告开头', out.split('\n')[0]);
  ok(!out.includes('L0 ') && !out.includes(LONG.slice(0, 20)), '挑战页不吐正文与序号列表');
  ok(view.hints.length === 1, '挑战页只留一条提示');
}

// ⑤ 站点提示 + selector 没命中
{
  const tb = makeSnap({ url: 'https://s.taobao.com/search?q=x', site: '淘宝', loggedIn: false });
  const r1 = receipt.receiptOf(receipt.viewOf(tb, { save: false }));
  ok(r1.includes('淘宝未登录时搜索结果区不渲染'), '淘宝未登录给一句为什么没内容');

  const miss = makeSnap({ nodeFound: false });
  const r2 = receipt.receiptOf(receipt.viewOf(miss, { save: false }));
  ok(r2.includes('selector 没命中'), 'selector 没命中会说清楚');
}

// ⑥ 正文很少的提示：真页面才报；登录页/本地文件本来就字少，不报
{
  const tiny = makeSnap({ text: '加载中', textTotal: 3, truncated: false });
  const r = receipt.receiptOf(receipt.viewOf(tiny, { save: false }));
  ok(r.includes('正文很少'), '正文很少时提示可能没加载/需登录');

  const loginForm = makeSnap({
    url: 'https://github.com/login',
    site: 'GitHub',
    loggedIn: false,
    text: 'Sign in',
    textTotal: 7,
    inputs: [{ i: 0, tag: 'input', type: 'password', placeholder: 'Password', name: 'password', filled: false }],
  });
  ok(!receipt.receiptOf(receipt.viewOf(loginForm, { save: false })).includes('正文很少'), '登录页字少不报警（表单本来没正文）');

  const local = makeSnap({ url: 'file:///D:/x/login-test.html', site: '本地文件', text: 'hi', textTotal: 2 });
  const rl = receipt.receiptOf(receipt.viewOf(local, { save: false }));
  ok(!rl.includes('正文很少'), '本地文件字少不报警');
  ok(rl.split('\n')[1].startsWith('本地文件 · '), '站名在统计行开头（不留前导分隔符）', rl.split('\n')[1]);
}

// ⑦ 工具面：22 件、旧六件下线、程序接口还在
{
  const names = Object.keys(server.tools);
  ok(names.length === 22, '默认工具面 22 件', `${names.length}: ${names.join(',')}`);
  for (const gone of ['click', 'click_text', 'fill_field', 'fill_and_submit', 'press_key', 'screenshot', 'autologin']) {
    ok(!names.includes(gone), `已下线：${gone}`);
    ok(!!server.RETIRED[gone], `下线说明里有：${gone}`);
  }
  ok(names.includes('browse') && names.includes('get_text'), '程序接口 browse / get_text 保留（bili-lens 在用）');
  ok(names.includes('browse_open') && names.includes('browse_act') && names.includes('browse_see'), '高层三件套还在');
}

// ⑧ legacy 开关能把旧六件找回来（另起一个模块实例）
{
  process.env.DSH_BROWSER_LEGACY = '1';
  const legacy = await import('../browser-mcp.mjs?legacy=1');
  const names = Object.keys(legacy.tools);
  ok(names.includes('click') && names.includes('screenshot') && names.includes('autologin'), 'DSH_BROWSER_LEGACY=1 找回旧工具', `${names.length} 件`);
  delete process.env.DSH_BROWSER_LEGACY;
}

// ⑨ schema：用 dsh 自己的尺子量（与 tests/schema-check.mjs 同一把）
{
  const APP = 'C:/Users/ZhuanZ1/AppData/Local/Programs/DSH Desktop/resources/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
  const { assertSupportedJsonSchema } = await import(pathToFileURL(APP).href);
  const bad = [];
  for (const [name, t] of Object.entries(server.tools)) {
    try {
      assertSupportedJsonSchema(t.inputSchema);
    } catch (e) {
      bad.push(`${name}: ${e.message}`);
    }
  }
  ok(bad.length === 0, '每个 inputSchema 都过 dsh 的校验', bad.slice(0, 3).join(' | ') || `${Object.keys(server.tools).length} 个全过`);
}

// ⑩ 页面里的自包含函数：能被拼成表达式（不依赖 import/闭包）
{
  for (const [name, fn] of Object.entries({
    pageSnapshot: pagesnap.pageSnapshot,
    pageAct: pagesnap.pageAct,
    pageProbe: pagesnap.pageProbe,
    pageDismiss: pagesnap.pageDismiss,
  })) {
    let parsed = false;
    try {
      // eslint-disable-next-line no-new-func
      parsed = typeof new Function('return (' + fn.toString() + ')')() === 'function';
    } catch (e) {
      parsed = false;
    }
    ok(parsed, `${name} 可以 toString 后单独求值（三个后端共用一份源码）`);
    ok(fn.toString().includes('document.'), `${name} 只在页面里读 document`, '');
  }
}

// 收尾：清临时落点
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
