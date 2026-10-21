/**
 * receipt.mjs — 页面回执的**唯一口径**（2026-10-21）。
 *
 * 为什么单独一份：`browse_open` / `browse_read` / `browse_act` / `browse_login` 回的是同一页，
 * 从前每条各拼一份完整 JSON —— 一页 1.5k–3.4k 字（正文 + 40 条链接 + 按钮 + 输入框），
 * 连开几页就把上下文灌满，模型读完网页会「变笨」（分身 2026-10-21 的反馈）。
 *
 * 现在的口径：
 *  · **默认回文本回执**（标题/URL 一行 + 统计一行 + 正文截断 + 带序号列表），`json:true` 才给结构化；
 *  · 文本/列表被截断时，**整份快照落 `.data/snaps/`**，回执里只给一个工作区相对路径
 *    （用 `read` 或 `read_workspace_file` 再看全文，不占对话）；
 *  · 人机校验页不回正文（那种页面正文没意义，看到标志就该停手）；
 *  · 已知站点给一句人话提示（例：淘宝未登录时结果区不渲染）。
 *
 * ⛔ 别在工具里另拼回执：换行/截断/落盘/提示只改这一份。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SNAPS, stamp } from './util.mjs';

/** 默认真实上限（省上下文）。 */
export const LEAN = { maxChars: 800, links: 10, buttons: 8, inputs: 6 };
/** `full:true` 时的上限。 */
export const FULL = { maxChars: 8000, links: 40, buttons: 20, inputs: 12 };

const MAX = { maxChars: 40000, links: 80, buttons: 40, inputs: 12 };

/** 工作区根：mcp-browser 直接住在工作区下面（可用 DSH_BROWSER_WSROOT 覆盖）。 */
const WS_ROOT = process.env.DSH_BROWSER_WSROOT || path.resolve(ROOT, '..');

function num(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

/** 绝对路径 → 工作区相对路径（给模型的指针短一点、两边都点得开）。 */
export function wsPath(file) {
  const rel = path.relative(WS_ROOT, file);
  const ok = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return (ok ? rel : file).replace(/\\/g, '/');
}

function briefHref(href, base) {
  const s = String(href || '');
  try {
    const u = new URL(s);
    const b = new URL(base);
    if (u.origin === b.origin) return (u.pathname + u.search + u.hash).slice(0, 120);
  } catch {
    /* 不是绝对 URL 就原样截 */
  }
  return s.slice(0, 140);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** 已知站点的「为什么看起来没内容」提示（只放实测过的）。 */
const SITE_HINTS = [
  [
    'taobao.com',
    '淘宝未登录时搜索结果区不渲染（看起来一直"加载中"）：先 browse_login（或请主人登录），别一直往下滚。',
  ],
  ['tmall.com', '天猫未登录时部分区块不渲染：先 browse_login（或请主人登录）。'],
];

/**
 * 裁一份「给模型看的视图」。snap 是 pagesnap 的原始结果（已含全量正文与全量列表）。
 * opts: { maxChars, links, buttons, inputs, full }
 */
export function viewOf(snap, opts = {}) {
  const base = opts.full ? FULL : LEAN;
  const maxChars = num(opts.maxChars, base.maxChars, 0, MAX.maxChars);
  const linkLimit = num(opts.links ?? opts.linkLimit, base.links, 0, MAX.links);
  const btnLimit = num(opts.buttons ?? opts.btnLimit, base.buttons, 0, MAX.buttons);
  const inputLimit = num(opts.inputs, base.inputs, 0, MAX.inputs);
  const text = String(snap.text || '');
  const allLinks = (snap.links || []).map((l) => ({ i: l.i, text: l.text, href: l.href }));
  const allButtons = snap.buttons || [];
  const allInputs = snap.inputs || [];

  const v = {
    url: String(snap.url || ''),
    title: String(snap.title || ''),
    site: String(snap.site || ''),
    loggedIn: !!snap.loggedIn,
    challenge: !!snap.challenge,
    text: text.slice(0, maxChars),
    textTotal: Number(snap.textTotal) || text.length,
    truncated: text.length > maxChars,
    links: allLinks.slice(0, linkLimit),
    linksAvail: Number(snap.linksScoped ?? snap.marks?.links ?? allLinks.length),
    linksTotal: Number(snap.linksTotal) || allLinks.length,
    buttons: allButtons.slice(0, btnLimit),
    buttonsAvail: Number(snap.buttonsScoped ?? snap.marks?.buttons ?? allButtons.length),
    inputs: allInputs.slice(0, inputLimit),
    headings: opts.full ? snap.headings || [] : [],
    desc: opts.full ? String(snap.desc || '') : '',
    video: snap.video || null,
    scroll: snap.scroll || null,
    selection: String(snap.selection || ''),
    nodeFound: snap.nodeFound,
  };
  v.cut =
    v.truncated ||
    v.linksAvail > v.links.length ||
    v.buttonsAvail > v.buttons.length ||
    allInputs.length > v.inputs.length;
  v.hints = hintsOf(v);
  return v;
}

function hintsOf(v) {
  const out = [];
  if (v.challenge) {
    out.push('有人机校验：停手，请主人在那个可见窗口里点完（滑块/点选），别重试、别绕过。');
    return out;
  }
  if (v.nodeFound === false) out.push('selector 没命中：下面是整页的回执，换个选择器或直接 browse_read。');
  let siteHinted = false;
  if (!v.loggedIn) {
    for (const [host, text] of SITE_HINTS) {
      if (String(v.url).includes(host)) {
        out.push(text);
        siteHinted = true;
        break;
      }
    }
  }
  // 本地文件与登录页本来就字少（表单没有正文），别把"正文很少"当异常报
  const localOrForm = /^file:/i.test(v.url) || (v.inputs || []).some((i) => i.type === 'password');
  if (!siteHinted && !localOrForm && v.textTotal < 120) {
    out.push('正文很少：可能还在加载、需要登录，或被站点拦了（稍后 browse_read 再看一次）。');
  }
  return out;
}

function statsLine(v) {
  const bits = [];
  bits.push(`正文 ${v.textTotal} 字` + (v.truncated ? `（示前 ${v.text.length}）` : ''));
  if (v.linksAvail > 0) bits.push(`链接 ${v.links.length}/${v.linksAvail}`);
  if (v.buttonsAvail > 0) bits.push(`按钮 ${v.buttons.length}/${v.buttonsAvail}`);
  if (v.inputs.length > 0) bits.push(`输入框 ${v.inputs.length}`);
  if (v.video) {
    bits.push(`视频 ${v.video.t}/${v.video.dur}s${v.video.paused ? ' 暂停' : ' 播放中'}`);
  }
  if (v.scroll && Number(v.scroll.height) > Number(v.scroll.view || 800) * 1.5) {
    bits.push(`位置 ${v.scroll.y}/${v.scroll.height}`);
  }
  return bits.join(' · ');
}

function inputLine(input) {
  const what = input.placeholder || input.name || input.type || input.tag || '';
  return `I${input.i} ${String(what).slice(0, 40)}${input.filled ? '（有值）' : '（空）'}`;
}

/** 文本回执（默认）。 */
export function receiptOf(v) {
  const name = v.site || hostOf(v.url);
  if (v.challenge) {
    const out = [`⚠ 人机校验 · ${name} · ${v.url}`];
    if (v.title) out.push(v.title);
    out.push('停手：请主人在那个可见窗口里点完（滑块/点选），别重试、别绕过。点完 browse_read 再看结果。');
    if (v.snapshot) out.push('快照：' + v.snapshot);
    return out.join('\n');
  }

  const out = [`${v.title || '(无标题)'} — ${v.url}`];
  const head = [name, v.loggedIn ? '已登录' : ''].filter(Boolean);
  out.push((head.length ? head.join(' · ') + ' · ' : '') + statsLine(v));
  if (v.desc) out.push('简介：' + v.desc);
  if (v.selection) out.push('选中：' + v.selection);
  for (const h of v.hints) out.push('⚠ ' + h);

  if (v.text) {
    out.push('---');
    out.push(v.text);
  }
  if (v.links.length || v.buttons.length || v.inputs.length) {
    out.push('---');
    for (const l of v.links) out.push(`L${l.i} ${String(l.text || '(无字)').slice(0, 60)} → ${briefHref(l.href, v.url)}`);
    for (const b of v.buttons) out.push(`B${b.i} ${String(b.text).slice(0, 40)}`);
    for (const i of v.inputs) out.push(inputLine(i));
  }
  if (v.snapshot) out.push('快照：' + v.snapshot);
  return out.join('\n');
}

/** JSON 视图（`json:true` 时用）：字段名与 2026-10-20 那版尽量对齐，别让程序接口跟着改。 */
export function jsonOf(v) {
  const out = {
    url: v.url,
    title: v.title,
    site: v.site,
    loggedIn: v.loggedIn,
    challenge: v.challenge,
    text: v.text,
    textTotal: v.textTotal,
    truncated: v.truncated,
    links: v.links,
    linksAvail: v.linksAvail,
    linksTotal: v.linksTotal,
    buttons: v.buttons,
    buttonsAvail: v.buttonsAvail,
    inputs: v.inputs,
    video: v.video,
    scroll: v.scroll,
    digest: `${v.title || '(无标题)'} — ${v.url}\n${statsLine(v)}`,
  };
  if (v.desc) out.desc = v.desc;
  if (v.headings.length) out.headings = v.headings;
  if (v.selection) out.selection = v.selection;
  if (v.hints.length) out.hint = v.hints.join(' ');
  if (v.snapshot) out.snapshot = v.snapshot;
  return out;
}

let snapSeq = 0;
let snapWrites = 0;

/** 快照是**运行产物**（`.data/snaps/`，不入库）：只留最近 300 份，免得一年攒出几万个小文件。 */
function pruneSnaps(max = 300) {
  try {
    const names = fs
      .readdirSync(SNAPS)
      .filter((n) => /^snap-\d{8}-\d{6}-\d{2}\.json$/.test(n))
      .sort();
    for (const n of names.slice(0, Math.max(0, names.length - max))) {
      try {
        fs.unlinkSync(path.join(SNAPS, n));
      } catch {}
    }
  } catch {}
}

/** 整份快照落盘（截断时才有必要）；返回工作区相对路径，失败返回空串。 */
export function saveSnapshot(snap) {
  try {
    fs.mkdirSync(SNAPS, { recursive: true });
    const file = path.join(SNAPS, `snap-${stamp()}-${String(++snapSeq).padStart(2, '0')}.json`);
    const body = { at: new Date().toISOString(), ...snap };
    fs.writeFileSync(file, JSON.stringify(body, null, 1), 'utf8');
    if (++snapWrites % 20 === 0) pruneSnaps();
    return wsPath(file);
  } catch {
    return '';
  }
}

/**
 * 一句话渲染：返回 { view, out }。
 * `save !== false` 时，被截断就顺手落快照并写进回执（回执里只留路径）。
 */
export function renderView(snap, opts = {}) {
  const v = viewOf(snap, opts);
  if (v.cut && opts.save !== false) {
    const file = saveSnapshot(snap);
    if (file) v.snapshot = file;
  }
  return { view: v, out: opts.json ? jsonOf(v) : receiptOf(v) };
}

/** 只要结果（字符串或对象）。 */
export function renderSnap(snap, opts = {}) {
  return renderView(snap, opts).out;
}
