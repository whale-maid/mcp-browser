/**
 * dom-check.mjs — 用 happy-dom 在**真 DOM**里跑页面那一半（pageSnapshot / pageAct / pageProbe / pageDismiss）。
 *
 * 为什么不用真浏览器：沙箱里起不了浏览器（2026-10-21 实测：Edge 以低完整性级别起来，
 * 自己打不开 profile / 调试端口），而这三页逻辑是**这轮改动最集中的一处**（区域过滤、
 * 登录前探针、协议弹窗）。happy-dom 提供 DOM 与事件；`getBoundingClientRect` 按浏览器语义打桩
 * （display:none 的祖先 ⇒ 零矩形），就能把"可见性/序号/填充/点击"这些行为量出来。
 *
 * 跑法：node tests\dom-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const STORE = 'D:/deepseek-harness/node_modules/.pnpm';

function loadHappyDom() {
  const env = process.env.DSH_HAPPY_DOM;
  const cands = [];
  if (env) cands.push(env);
  try {
    for (const d of fs.readdirSync(STORE)) {
      if (!d.startsWith('happy-dom@')) continue;
      cands.push(path.join(STORE, d, 'node_modules', 'happy-dom', 'lib', 'index.js'));
    }
  } catch {}
  for (const c of cands) {
    try {
      return import('file:///' + c.replace(/\\/g, '/'));
    } catch {}
  }
  throw new Error('找不到 happy-dom（可用 DSH_HAPPY_DOM 指到 lib/index.js）');
}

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

const { Window } = await loadHappyDom();
const { pageSnapshot, pageAct, pageProbe, pageDismiss } = await import('../lib/pagesnap.mjs');

const ZERO = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };

/** 浏览器语义的矩形打桩：自己和祖先的 display/visibility/opacity 决定可见 ⇒ 不可见给零矩形。 */
function rectOf(w, el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (n.style && (n.style.display === 'none' || n.style.visibility === 'hidden')) return ZERO;
    const st = w.getComputedStyle(n);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return ZERO;
  }
  return { x: 0, y: 10, width: 120, height: 24, top: 10, left: 0, right: 120, bottom: 34 };
}

/**
 * happy-dom 的 getComputedStyle 对没写的属性回空串；而浏览器里 display 恒有值、opacity 恒是 '1'。
 * 页面口径靠 `Number(st.opacity) === 0` 判不可见 ⇒ 不补默认值会把所有元素判成"透明"。
 */
function patchComputedStyle(w) {
  const real = w.getComputedStyle.bind(w);
  w.getComputedStyle = (el) => {
    let st;
    try {
      st = real(el);
    } catch {
      st = {};
    }
    return new Proxy(st, {
      get(t, k) {
        const v = t[k];
        if (k === 'opacity') return v === '' || v === undefined ? '1' : v;
        if (k === 'display') return v === '' || v === undefined ? 'block' : v;
        if (k === 'visibility') return v === '' || v === undefined ? 'visible' : v;
        return v;
      },
    });
  };
}

function makePage(html, url = 'https://example.com/page') {
  const w = new Window({ url });
  patchComputedStyle(w);
  w.Element.prototype.getBoundingClientRect = function () {
    return rectOf(w, this);
  };
  w.document.body.innerHTML = html;
  return {
    w,
    run: (fn, arg) => w.eval(`(${fn.toString()})(${JSON.stringify(arg ?? null)})`),
  };
}

const PAGE = `
<header>
  <a id="home" href="https://example.com/">首页</a>
  <button id="login-btn">登录</button>
</header>
<main id="main">
  <h1>示例页</h1>
  <p>这是一段足够长的正文，用来验证 pageSnapshot 会从 main 里取文本。</p>
  <a href="/a1">链接A</a>
  <a href="/a2">链接B</a>
  <a href="/a1">链接A重复</a>
  <button id="go">提交</button>
  <form>
    <input id="username" placeholder="账号" />
    <input id="password" type="password" placeholder="密码" />
    <button id="submit-btn" type="submit">登 录</button>
  </form>
  <div id="list"><a href="/l1">列表1</a><a href="/l2">列表2</a><button id="list-act">列表操作</button></div>
  <div style="display:none"><a href="/hidden">看不见的链接</a><button>看不见的按钮</button></div>
  <div class="login-dialog-wrap" id="dlg" style="display:none">
    <p>请阅读并同意《用户协议》与隐私政策</p>
    <button id="agree">同意</button>
  </div>
</main>`;

const SPEC = { maxChars: 40000, linkLimit: 80, btnLimit: 40 };

// ① 基础快照：正文、去重、序号、隐藏元素被滤掉
{
  const p = makePage(PAGE);
  const s = p.run(pageSnapshot, SPEC);
  ok(!!s.url && s.title !== undefined, '快照带回 url/title', s.url);
  ok(String(s.text).includes('足够长的正文'), '正文取自 main', String(s.text).slice(0, 30));
  ok(s.links.some((l) => l.href.endsWith('/a1')) && s.links.filter((l) => l.href.endsWith('/a1')).length === 1, '同 URL 链接去重');
  ok(!s.links.some((l) => l.href.endsWith('/hidden')), 'display:none 里的链接被滤掉');
  ok(!s.buttons.some((b) => b.text.includes('看不见')), '隐藏按钮被滤掉');
  ok(s.inputs.length === 2 && s.inputs[0].tag === 'input' && s.inputs[1].type === 'password', '读到两个输入框（含 password 类型）', JSON.stringify(s.inputs.map((i) => i.type)));
  ok(s.marks.links >= 5, 'marks.links 记录"标了多少个"（不是列了多少）', String(s.marks.links));
  ok(s.nodeFound === undefined, '没给 selector 时不报 nodeFound');
  ok(s.links[0].text === '链接A', '内容链接排在站点导航前面', s.links.map((l) => l.text).join(','));
  ok(s.links.some((l) => l.text === '首页'), '导航链接仍在列表里（只是排后面）');
}

// ② 区域模式：只读一块，序号仍是全页的
{
  const p = makePage(PAGE);
  const all = p.run(pageSnapshot, SPEC);
  const scoped = p.run(pageSnapshot, { ...SPEC, selector: '#list' });
  ok(scoped.nodeFound === true, 'selector 命中时 nodeFound=true');
  ok(String(scoped.text).includes('列表1') && !String(scoped.text).includes('足够长的正文'), 'selector 模式下正文只取那一块');
  ok(scoped.links.length === 2 && scoped.links.every((l) => /\/l[12]$/.test(l.href)), 'selector 模式下只列区域内的链接', scoped.links.map((l) => l.href).join(','));
  ok(scoped.linksScoped === 2 && scoped.buttonsScoped === 1, '区域模式下「N/M」的 M 用区域内的数', `${scoped.linksScoped} / ${scoped.buttonsScoped}`);
  ok(scoped.marks.links === all.marks.links, '区域模式下全页仍然照样打标（序号不变）', `${scoped.marks.links} / ${all.marks.links}`);

  const miss = p.run(pageSnapshot, { ...SPEC, selector: '#no-such-node' });
  ok(miss.nodeFound === false, 'selector 没命中时 nodeFound=false');
  ok(String(miss.text).includes('足够长的正文'), '没命中时退回整页正文（由回执层去提示）');
}

// ③ 登录态 / 人机校验
{
  const p = makePage('<main><p>x</p></main>', 'https://s.taobao.com/search?q=x');
  p.w.document.cookie = '_tb_token_=abc123';
  const s = p.run(pageSnapshot, SPEC);
  ok(s.loggedIn === true, '淘宝 cookie 认得已验证的登录态');

  const c = makePage('<main><div class="geetest_panel"></div><p>校验</p></main>');
  ok(c.run(pageSnapshot, SPEC).challenge === true, '认得人机校验面板（geetest）');
}

// ④ pageAct：按序号点、按 CSS 填、按文字点
{
  const p = makePage(PAGE);
  const fired = [];
  p.w.eval(`document.getElementById('home').addEventListener('click', () => { window.__hit = 'home' })`);
  p.w.eval(`document.getElementById('go').addEventListener('click', () => { window.__hit = 'go' })`);
  p.w.eval(`document.getElementById('username').addEventListener('input', (e) => { window.__typed = e.target.value })`);

  const snap = p.run(pageSnapshot, SPEC);
  const homeIdx = snap.links.find((l) => l.href.endsWith('/')).i;
  const clicked = p.run(pageAct, { action: 'click', target: 'L' + homeIdx });
  ok(clicked.ok === true && clicked.did === 'click', '按序号点击成功', `L${homeIdx}`);
  ok(p.w.eval('window.__hit') === 'home', '点击真的触发事件');
  void fired;

  const byText = p.run(pageAct, { action: 'click', target: 'text:提交' });
  ok(byText.ok === true && p.w.eval('window.__hit') === 'go', '按文字点击成功');

  const filled = p.run(pageAct, { action: 'fill', target: 'css:#username', value: 'demo' });
  ok(filled.ok === true && p.w.document.querySelector('#username').value === 'demo', '按选择器填表');
  ok(p.w.eval('window.__typed') === 'demo', '填表派发了 input 事件（框架能收到）');

  const missing = p.run(pageAct, { action: 'click', target: 'css:#nope' });
  ok(missing.ok === false && /找不到/.test(missing.error), '点不存在的选择器给可读错误');

  const stale = p.run(pageAct, { action: 'click', target: 'L99' });
  ok(stale.ok === false && /序号/.test(stale.error), '拿失效序号点 ⇒ 提示重读', stale.error?.slice(0, 40));
}

// ⑤ pageProbe：登录这一路走到哪
{
  const p = makePage(PAGE);
  p.run(pageAct, { action: 'fill', target: 'css:#username', value: 'demo' });
  const pr = p.run(pageProbe, {
    selectors: { user: '#username', pass: '#password', submit: '#submit-btn' },
    findLoginEntry: true,
  });
  ok(pr.fields.user.ok === true && pr.fields.pass.ok === true, '探针：账号/密码框都在');
  ok(pr.fields.user.valueLen === 4, '探针：填过几个字数得出来（不回显值）', String(pr.fields.user.valueLen));
  ok(pr.fields.code.configured === false, '探针：没配的选择器标成未配置');
  ok(!!pr.loginEntry && pr.loginEntry.text === '登录', '探针：找得到「登录」入口', pr.loginEntry?.text);
  ok(pr.challenge === false, '探针：没校验时 challenge=false');

  const broken = p.run(pageProbe, { selectors: { user: '#nope' }, findLoginEntry: false });
  ok(broken.fields.user.ok === false && broken.fields.user.found === false, '探针：选择器不在页面上 ⇒ found=false');
  ok(broken.loginEntry === null, '探针：不找入口时不给入口');
}

// ⑥ pageDismiss：只在"弹窗 + 同意文案 + 有协议字样"三条都成立时点
{
  const p = makePage(PAGE);
  p.w.eval(`document.getElementById('dlg').style.display = 'block'`);
  p.w.eval(`document.getElementById('agree').addEventListener('click', () => { window.__agreed = true })`);
  const d = p.run(pageDismiss, { except: '#submit-btn' });
  ok(d.clicked === '同意' && p.w.eval('window.__agreed') === true, '协议弹窗被关掉', JSON.stringify(d.candidates));

  const q = makePage('<main><div class="modal"><p>确定要删除吗</p><button id="ok">确定</button></div></main>');
  q.w.eval(`document.getElementById('ok').addEventListener('click', () => { window.__oops = true })`);
  const d2 = q.run(pageDismiss, {});
  ok(d2.clicked === null && !q.w.eval('window.__oops'), '没有协议字样的弹窗不乱点');
}

// ⑦ 自包含：不引用 import/闭包变量（真浏览器里只给全局）
{
  const src = [pageSnapshot, pageAct, pageProbe, pageDismiss].map((f) => f.toString()).join('\n');
  ok(!/\bimport\b|\brequire\(/.test(src), '页面函数里没有 import/require');
  ok(!/\\bmodule\\b/.test(src), '页面函数里没有 module');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
