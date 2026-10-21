/**
 * pagesnap.mjs — 「页面现在是什么」与「在页面上做一个动作」的唯一口径。
 *
 * 为什么 export 的是**两个自包含函数**（不用闭包、不 import 任何东西）：
 *  它们会被 `fn.toString()` 拼成一条表达式，然后分别走
 *   ① Playwright 的 `page.evaluate(expr)`
 *   ② 扩展/原生浏览器那条 CDP 的 `Runtime.evaluate`
 *  —— 两条路吃的是**同一份源码**，所以不会出现「共享浏览器里点得动、主人浏览器里点不动」这种漂。
 *
 * 序号标记（act 的红线）：
 *  read 时给可点元素打 `data-bg="L3" / "B1" / "I0"`；`act click target:"L3"` 就按这个标记点。
 *  页面一旦导航，标记随 DOM 一起没了 ⇒ act 返回里会提示「序号可能失效，重读一次」。
 */

/** 页面快照（read）。spec = { maxChars, linkLimit, btnLimit, selector } */
export function pageSnapshot(spec) {
  const s = spec || {};
  const maxChars = Math.max(200, Math.min(40000, Number(s.maxChars) || 2500));
  const linkLimit = Math.max(0, Math.min(80, Number.isFinite(Number(s.linkLimit)) ? Number(s.linkLimit) : 40));
  const btnLimit = Math.max(0, Math.min(40, Number.isFinite(Number(s.btnLimit)) ? Number(s.btnLimit) : 20));
  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const vis = (el) => {
    if (!el) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };

  // 清掉上一轮标记（同一个标签页跨调用会留着）
  try {
    for (const el of document.querySelectorAll('[data-dsh-mark]')) {
      el.removeAttribute('data-bg');
      el.removeAttribute('data-dsh-mark');
    }
  } catch {}

  const mark = (el, tag) => {
    el.setAttribute('data-bg', tag);
    el.setAttribute('data-dsh-mark', '1');
  };

  // 先定「这次要看哪一块」，再决定列表里给谁：给了 selector 就只列这一块里的元素
  // （序号仍是全页的 L/B/I，act 用同一个序号照样点得中）。
  let picked = null;
  if (s.selector) {
    try {
      picked = document.querySelector(String(s.selector));
    } catch {}
  }
  const scoped = !!s.selector;
  const node = picked || findMain();
  function findMain() {
    if (!picked) {
      for (const sel of ['main', 'article', '[role="main"]', '#app', '#content', '#main', '.content']) {
        const cand = document.querySelector(sel);
        if (cand && (cand.innerText || '').length > 400) return cand;
      }
    }
    return document.body;
  }
  const within = (el) => !scoped || (node && node !== document.body && node.contains(el));

  // 链接分「内容」与「站点外框」：首页/番剧/直播这类常驻导航也在 <a> 里，
  // 按 DOM 顺序排会把 10 条的额度全占了（2026-10-21 分身实测后提的）。
  // ⇒ 先收候选（最多 100），**内容优先**排一遍，再按这个顺序打序号：
  //   L0 开始就是正文里的链接；序号仍然是这次 read 稳定的，act 照样点得中。
  const CHROME = 'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"], [class*="header"], [class*="footer"], [class*="navbar"], [class*="nav-bar"], [class*="sidebar"], [class*="side-bar"]';
  const cands = [];
  const linkSeen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    if (cands.length >= 100) break;
    const href = a.href || '';
    if (!/^https?:/i.test(href)) continue;
    if (linkSeen.has(href)) continue;
    if (!vis(a)) continue;
    const text = clean(a.innerText || a.getAttribute('aria-label') || a.title);
    if (text === '' && !a.querySelector('img')) continue;
    linkSeen.add(href);
    let chrome = false;
    try {
      chrome = !!a.closest(CHROME);
    } catch {}
    cands.push({ el: a, text, href, chrome });
  }
  cands.sort((x, y) => (x.chrome === y.chrome ? 0 : x.chrome ? 1 : -1));

  const links = [];
  let marked = 0;
  let linksInScope = 0;
  for (const c of cands) {
    mark(c.el, 'L' + marked);
    if (within(c.el)) {
      linksInScope++;
      if (links.length < linkLimit) {
        const r = c.el.getBoundingClientRect();
        links.push({
          i: marked,
          text: c.text.slice(0, 90),
          href: c.href.slice(0, 220),
          y: Math.round(r.top + window.scrollY),
        });
      }
    }
    marked++;
  }

  const buttons = [];
  const btnSeen = new Set();
  let markedBtn = 0;
  let buttonsInScope = 0;
  for (const b of document.querySelectorAll(
    'button, [role="button"], input[type="submit"], input[type="button"], [class*="btn"], [class*="button"]',
  )) {
    if (markedBtn >= 60) break;
    if (!vis(b)) continue;
    if (b.querySelector('button, [role="button"]')) continue;
    const text = clean(b.innerText || b.value || b.getAttribute('aria-label') || b.title);
    if (text === '' || text.length > 40) continue;
    const key = text + '|' + Math.round(b.getBoundingClientRect().top);
    if (btnSeen.has(key)) continue;
    btnSeen.add(key);
    mark(b, 'B' + markedBtn);
    if (within(b)) {
      buttonsInScope++;
      if (buttons.length < btnLimit) buttons.push({ i: markedBtn, text: text.slice(0, 40) });
    }
    markedBtn++;
  }

  const inputs = [];
  for (const el of document.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable="true"]')) {
    if (inputs.length >= 12) break;
    if (!vis(el)) continue;
    if (!within(el)) continue;
    mark(el, 'I' + inputs.length);
    inputs.push({
      i: inputs.length,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      placeholder: clean(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').slice(0, 60),
      name: clean(el.getAttribute('name') || ''),
      filled: clean(el.value || '').length > 0,
    });
  }

  const headings = [];
  for (const h of document.querySelectorAll('h1, h2, h3')) {
    if (headings.length >= 10) break;
    if (!vis(h)) continue;
    if (!within(h)) continue;
    const text = clean(h.innerText).slice(0, 80);
    if (text) headings.push({ tag: h.tagName.toLowerCase(), text });
  }

  const raw = node ? node.innerText || '' : '';
  const text = raw
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let video = null;
  const v = document.querySelector('video');
  if (v) {
    const box = v.getBoundingClientRect();
    video = {
      src: String(v.currentSrc || v.src || '').slice(0, 160),
      t: Math.round((v.currentTime || 0) * 10) / 10,
      dur: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : 0,
      paused: !!v.paused,
      muted: !!v.muted,
      size: [v.videoWidth, v.videoHeight],
      box: [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)],
      title: clean(document.title),
    };
  }

  // 人机校验：出现了就把手停下来（不硬过）
  const challenge =
    document.querySelector(
      '.geetest_panel, .geetest_item_wrap, .geetest_slider, iframe[src*="captcha"], #captcha, .nc_wrapper, .nc-container, [class*="captcha"], [class*="riskVerify"]',
    ) !== null;

  let cookie = '';
  try {
    cookie = String(document.cookie || '');
  } catch {
    cookie = '';
  }

  return {
    title: document.title || '',
    url: location.href,
    desc: clean(document.querySelector('meta[name="description"]')?.content || '').slice(0, 200),
    text: text.slice(0, maxChars),
    textTotal: text.length,
    truncated: text.length > maxChars,
    links,
    linksTotal: document.querySelectorAll('a[href]').length,
    buttons,
    inputs,
    headings,
    forms: document.querySelectorAll('form').length,
    video,
    challenge,
    // B 站 / 淘宝看 cookie；GitHub / 知乎这类登录态在 httpOnly cookie 里，document.cookie 读不到
    // ⇒ 同时看页面上的"已登录标记"（user-login meta、右上角头像/设置入口、站点自己的昵称节点）。
    loggedIn:
      /DedeUserID=|SESSDATA=|c_user=|sessionid=|_tb_token_=|unb=|cookie2=|lgc=|tracknick=|sgcookie=|thw=cn/i.test(cookie) ||
      !!document.querySelector(
        'meta[name="user-login"], .header-avatar-wrap, .bili-avatar, .Header-link[href$="/settings"], img.avatar-user, .site-nav-user, .site-nav-nick, #J_SiteNavLogin .site-nav-user, .avatar-wrapper',
      ),
    scroll: {
      y: Math.round(window.scrollY),
      height: Math.round(document.documentElement.scrollHeight),
      view: window.innerHeight,
    },
    selection: clean(String(window.getSelection ? window.getSelection() : '')).slice(0, 300),
    marks: { links: marked, buttons: markedBtn, inputs: inputs.length },
    // 给了 selector 时，回执里的「链接 N/M」应该是**这一块里**的 M（不是全页的）
    linksScoped: s.selector ? linksInScope : undefined,
    buttonsScoped: s.selector ? buttonsInScope : undefined,
    // 给了 selector 却整页都没命中 ⇒ 唯一一句能自救的话在 receipt 里（别静默给整页）
    nodeFound: s.selector ? !!picked : undefined,
  };
}

/**
 * 探一下"登录这一路走到哪了"：选择器还在不在、有没有填进去、要不要先点「登录」、有没有人机校验。
 * 与 pageSnapshot 同规矩：自包含、无 import、fn.toString() 之后能在任意后端求值。
 * spec = { selectors: {user, pass, submit, code, send_code}, findLoginEntry }
 */
export function pageProbe(spec) {
  const s = spec || {};
  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const vis = (el) => {
    if (!el) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };
  const fields = {};
  for (const name of ['user', 'pass', 'submit', 'code', 'send_code']) {
    const sel = s.selectors ? s.selectors[name] : '';
    if (!sel) {
      fields[name] = { configured: false, ok: false };
      continue;
    }
    let el = null;
    let err = '';
    try {
      el = document.querySelector(String(sel));
    } catch (e) {
      err = String((e && e.message) || e);
    }
    fields[name] = el
      ? {
          configured: true,
          ok: vis(el),
          found: true,
          valueLen: 'value' in el ? String(el.value || '').length : String(el.textContent || '').length,
        }
      : { configured: true, ok: false, found: false, error: err };
  }

  const challenge =
    document.querySelector(
      '.geetest_panel, .geetest_item_wrap, .geetest_slider, iframe[src*="captcha"], #captcha, .nc_wrapper, .nc-container, [class*="captcha"], [class*="riskVerify"]',
    ) !== null;

  // 页面上有没有「登录」入口（首页/详情页更常见：登录表单藏在弹层里，要人先点一下）
  let loginEntry = null;
  if (s.findLoginEntry) {
    const hit = [...document.querySelectorAll('a[href], button, [role="button"], span, div')].find((el) => {
      if (!vis(el)) return false;
      if (el.querySelector('a[href], button, [role="button"]')) return false;
      const t = clean(el.innerText || el.getAttribute('aria-label') || el.title);
      return /^(登录|立即登录|登录\s*\/\s*注册|登录\/注册|亲，请登录|请登录|sign\s*in|log\s*in)$/i.test(t) && t.length <= 12;
    });
    if (hit) {
      const r = hit.getBoundingClientRect();
      loginEntry = {
        text: clean(hit.innerText || hit.getAttribute('aria-label') || '').slice(0, 20),
        box: {
          x: Math.round(r.x + r.width / 2),
          y: Math.round(r.y + r.height / 2),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      };
    }
  }

  return { url: location.href, title: document.title || '', fields, challenge, loginEntry };
}

/**
 * 关掉挡路的协议/遮罩弹窗（淘宝登录前那块「同意协议」就是它）。
 * 只在"弹窗里 + 文案像同意 + 弹窗里有协议/隐私字样"三条同时成立时才点第一下 —— 宁可不点，别乱点。
 * spec = { texts: [...], except: '<选择器>' }   返回 { clicked: 文案 | null, candidates: [...] }
 */
export function pageDismiss(spec) {
  const s = spec || {};
  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return !(st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0);
  };
  const words = (Array.isArray(s.texts) && s.texts.length
    ? s.texts
    : ['同意并继续', '同意并登录', '同意', '我同意', '接受并继续', '接受', '知道了', '确定', 'OK', 'OKAY', 'AGREE', 'ACCEPT']
  ).map((w) => String(w).toLowerCase());
  const boxes =
    'dialog, [role="dialog"], [class*="dialog"], [class*="modal"], [class*="agreement"], [class*="consent"], [class*="overlay"], [class*="popup"]';
  const candidates = [];
  let clicked = null;
  let hitBox = null;

  const clickables = () => [
    ...document.querySelectorAll('button, a[href], [role="button"], input[type="button"], input[type="submit"]'),
    ...document.querySelectorAll('span, div'),
  ];
  for (const el of clickables()) {
    if (clicked) break;
    if (!vis(el)) continue;
    if (el.querySelector('button, a[href], [role="button"]')) continue;
    const t = clean(el.innerText || el.value || el.getAttribute('aria-label') || '').toLowerCase();
    if (!t || t.length > 16) continue;
    if (!words.includes(t)) continue;
    const box = el.closest(boxes);
    if (!box || !vis(box)) continue;
    const ctx = clean(box.innerText || '').slice(0, 400);
    if (!/协议|同意|隐私|条款|agreement|privacy|terms/i.test(ctx)) continue;
    if (s.except) {
      try {
        const except = document.querySelector(String(s.except));
        if (except && (except === el || except.contains(el) || el.contains(except))) continue;
      } catch {}
    }
    candidates.push({ text: t, box: box.className ? String(box.className).slice(0, 60) : box.tagName.toLowerCase() });
    clicked = t;
    hitBox = box;
  }

  if (clicked) {
    // 找 pool 里第一个匹配的那颗按钮并点它（按文案再找一次，比在下标上猜稳）
    const btn = [...document.querySelectorAll('button, a[href], [role="button"], input[type="button"], input[type="submit"], span, div')].find((el) => {
      if (!vis(el)) return false;
      if (hitBox && !hitBox.contains(el)) return false;
      const t = clean(el.innerText || el.value || el.getAttribute('aria-label') || '').toLowerCase();
      return t === clicked && !el.querySelector('button, a[href], [role="button"]');
    });
    if (btn) {
      try {
        btn.click();
        return { clicked, candidates, ok: true };
      } catch (e) {
        return { clicked: null, candidates, ok: false, error: String((e && e.message) || e) };
      }
    }
  }
  return { clicked: null, candidates, ok: false };
}

/**
 * 在页面上做一个动作（act）。参数 a = { action, target, value, real, timeoutMs }
 * 只做 DOM 层的事；「真鼠标」那条（trusted 事件）由调用方按 box 走 CDP/Playwright 注入。
 */
export function pageAct(a) {
  const arg = a || {};
  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const out = { ok: false, action: arg.action || '', url: location.href, title: document.title || '' };

  const byMark = (t) => {
    const m = String(t || '').match(/^([LBI])(\d+)$/i);
    if (!m) return null;
    const sel = '[data-bg="' + m[1].toUpperCase() + m[2] + '"]';
    const el = document.querySelector(sel);
    return el || { __missing: sel };
  };

  const byText = (t) => {
    const want = String(t || '').toLowerCase();
    if (!want) return null;
    const cands = document.querySelectorAll(
      'a[href], button, [role="button"], input[type="submit"], input[type="button"], [data-bg]',
    );
    let best = null;
    for (const el of cands) {
      const txt = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title).toLowerCase();
      if (!txt) continue;
      if (txt === want) return el;
      if (!best && txt.includes(want)) best = el;
    }
    return best;
  };

  const resolve = (t) => {
    const raw = String(t || '');
    if (raw === '') return null;
    const m = byMark(raw);
    if (m) return m.__missing ? { __missing: m.__missing } : m;
    if (raw.startsWith('css:')) {
      try {
        return document.querySelector(raw.slice(4));
      } catch {
        return null;
      }
    }
    if (raw.startsWith('text:')) return byText(raw.slice(5));
    const guess = byText(raw);
    return guess;
  };

  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      left: Math.round(r.x),
      top: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
      scrollY: Math.round(window.scrollY),
    };
  };

  const action = String(arg.action || '').toLowerCase();

  try {
    if (action === 'box') {
      const el = resolve(arg.target);
      if (!el) {
        out.error = '找不到目标：' + String(arg.target || '');
        return out;
      }
      if (el.__missing) {
        out.error = '页面上没有这个序号（' + el.__missing + '）——序号在导航后就失效了，请重新 read。';
        return out;
      }
      el.scrollIntoView({ block: 'center', inline: 'center' });
      out.ok = true;
      out.box = boxOf(el);
      out.text = clean(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 80);
      return out;
    }

    if (action === 'click') {
      if (arg.target && /^\d+$/.test(String(arg.target)) && arg.at) {
        // 由调用方给绝对 CSS 坐标（{x,y}）时走这里
      }
      if (arg.at && typeof arg.at.x === 'number') {
        const el = document.elementFromPoint(arg.at.x, arg.at.y);
        if (!el) {
          out.error = '这个坐标上没有元素：' + JSON.stringify(arg.at);
          return out;
        }
        el.click();
        out.did = 'click-at';
        out.at = arg.at;
        out.hit = clean(el.innerText || el.tagName).slice(0, 60);
        out.ok = true;
        return out;
      }
      const el = resolve(arg.target);
      if (!el) {
        out.error = '找不到要点的东西：' + String(arg.target || '');
        return out;
      }
      if (el.__missing) {
        out.error = '页面上没有这个序号（' + el.__missing + '）——序号在导航后就失效了，请重新 read。';
        return out;
      }
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (arg.real) {
        out.ok = true;
        out.needRealClick = true;
        out.box = boxOf(el);
        out.text = clean(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 60);
        return out;
      }
      el.click();
      out.did = 'click';
      out.text = clean(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 60);
      out.ok = true;
      return out;
    }

    if (action === 'fill') {
      const el = resolve(arg.target);
      if (!el || el.__missing) {
        out.error = '找不到输入框：' + String(arg.target || '');
        return out;
      }
      el.scrollIntoView({ block: 'center' });
      if (typeof el.focus === 'function') el.focus();
      const value = String(arg.value == null ? '' : arg.value);
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') {
        const proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      } else {
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      out.did = 'fill';
      out.valueLength = value.length;
      out.ok = true;
      return out;
    }

    if (action === 'focus') {
      const el = resolve(arg.target);
      if (!el || el.__missing) {
        out.error = '找不到元素：' + String(arg.target || '');
        return out;
      }
      el.scrollIntoView({ block: 'center' });
      el.focus();
      out.ok = true;
      out.did = 'focus';
      return out;
    }

    if (action === 'hover') {
      const el = resolve(arg.target);
      if (!el || el.__missing) {
        out.error = '找不到元素：' + String(arg.target || '');
        return out;
      }
      el.scrollIntoView({ block: 'center' });
      const b = boxOf(el);
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: b.x, clientY: b.y }));
      el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: b.x, clientY: b.y }));
      out.ok = true;
      out.did = 'hover';
      out.box = b;
      return out;
    }

    if (action === 'select') {
      const el = resolve(arg.target);
      if (!el || el.__missing) {
        out.error = '找不到下拉框：' + String(arg.target || '');
        return out;
      }
      el.value = String(arg.value == null ? '' : arg.value);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      out.ok = true;
      out.did = 'select';
      out.value = el.value;
      return out;
    }

    if (action === 'scroll') {
      const by = Number(arg.value || 0) || 900;
      window.scrollBy({ top: by, behavior: 'instant' });
      out.ok = true;
      out.did = 'scroll';
      out.scrollY = Math.round(window.scrollY);
      return out;
    }

    if (action === 'video') {
      const v = document.querySelector('video');
      if (!v) {
        out.error = '页面上没有 <video>';
        return out;
      }
      const what = String(arg.value || 'pause');
      if (what === 'play') v.play().catch(() => {});
      else if (what === 'pause') v.pause();
      else if (what === 'mute') v.muted = true;
      else if (what === 'unmute') v.muted = false;
      else if (what === 'seek') {
        const t = Number(arg.at);
        if (Number.isFinite(t)) v.currentTime = t;
      }
      out.ok = true;
      out.did = 'video:' + what;
      out.video = { t: Math.round(v.currentTime * 10) / 10, paused: !!v.paused, muted: !!v.muted };
      return out;
    }

    if (action === 'eval') {
      out.ok = true;
      out.did = 'eval';
      out.result = String(arg.value == null ? '' : arg.value);
      return out;
    }

    out.error = '不认识的动作：' + action;
    return out;
  } catch (e) {
    out.error = String((e && e.message) || e);
    return out;
  }
}
