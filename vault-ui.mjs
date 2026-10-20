#!/usr/bin/env node
/**
 * mcp-browser · 凭据录入台（简易 TUI，零依赖）
 * > 更新: 2026-10-20 ｜ 双击 `vault.cmd` 打开
 *
 * 两个库一张台子上管：
 *   `sites`  站点登录库（账号 / 密码 / 填写选择器）—— `login_sites` / `autologin` 吃
 *   `tokens` API / 上传令牌（git 的 GIT_ASKPASS、`gh-*` 吃）
 *
 * ⛔ 硬规矩（跟 `AGENTS.md` 一致）：账号密码**不回显**、不进日志、不进错误消息；
 *   本文件只显示「有 / 无」与长度。令牌样子的值**不许**写进登录库（`TOKEN_SHAPED`）。
 *
 * 键盘：
 *   ↑↓ 选 / 换字段   Enter 进入 · 保存   Tab 下一字段   Esc 返回 · 取消
 *   n 新建   d 删除（再按一次 y 确认）   t 切令牌库 / 站点库   i 导入录入表
 *   g 生成录入表模板   o 打开库文件夹   r 重载   ? 帮助   q 退出
 *
 * 自检（不碰真库、不需要 TTY）：
 *   `node vault-ui.mjs --selftest`   存取层
 *   `node vault-ui.mjs --paint-test` 渲染面（宽 × 高 × 视图）
 *   `node vault-ui.mjs --flow-test`  键盘流程（新建 → 填写 → 保存 → 令牌样值被拒 → 删除）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SITES_FILE, TOKENS_FILE, TOKEN_SHAPED,
  readSites, readTokens, writeSites, writeTokens,
  describeSite, describeToken,
} from './lib/store.mjs';
import { TEMPLATE, parseInput } from './lib/input-table.mjs';

// ───────────────────────────────────────────── 屏上小工具
const CSI = '\u001b[';
const ALT_ON = `${CSI}?1049h`, ALT_OFF = `${CSI}?1049l`;
const CUR_OFF = `${CSI}?25l`, CUR_ON = `${CSI}?25h`;
//: 关掉自动折行：终端写到最后一列会自己换行 ⇒ 整帧错位、底栏被顶出画面（2026-10-20 现场）
const WRAP_OFF = `${CSI}?7l`, WRAP_ON = `${CSI}?7h`;

/** 显示宽度（CJK 算 2 列） */
function wcw(str) {
  let w = 0;
  for (const ch of String(str)) {
    const c = ch.codePointAt(0);
    if (
      (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) ||
      (c >= 0x1f900 && c <= 0x1f9ff)
    ) w += 2; else w += 1;
  }
  return w;
}
const pad = (s, w) => { const d = w - wcw(s); return d > 0 ? s + ' '.repeat(d) : s; };
/** 截到**不超过** w 列：放不下就先用 '…' 占掉最后一列（⛔ 不能返回 w+1，否则终端会折行） */
function clip(s, w) {
  const str = String(s);
  if (wcw(str) <= w) return str;
  let out = '', used = 0;
  for (const ch of str) {
    const cw = wcw(ch);
    if (used + cw > w - 1) return out + '…';
    out += ch; used += cw;
  }
  return out;
}
const mask = (n) => (n > 0 ? `*`.repeat(Math.min(n, 12)) + (n > 12 ? '…' : '') : '(空)');

// ───────────────────────────────────────────── 状态
const S = {
  view: 'sites',          // sites | tokens | edit | ask | help
  cursor: 0,
  offset: 0,
  msg: '',
  tone: 'dim',            // dim | ok | warn | bad
  confirm: null,          // { kind, key }
  ask: null,              // { prompt, value, done }
  edit: null,             // { kind, key, isNew, i, fields:[{k,label,value,secret,hint}] }
  sites: {},
  tokens: { version: 1, tokens: {} },
};

function load() {
  S.sites = readSites();
  S.tokens = readTokens();
  clampCursor();
}
function rows() {
  if (S.view === 'tokens') return Object.entries(S.tokens.tokens || {});
  return Object.entries(S.sites);
}
function clampCursor() {
  const n = rows().length;
  if (S.cursor >= n) S.cursor = Math.max(0, n - 1);
  if (S.cursor < 0) S.cursor = 0;
}
function say(text, tone = 'dim') { S.msg = text; S.tone = tone; }

// ───────────────────────────────────────────── 字段表
const SITE_FIELDS = [
  { k: 'label', label: '名称' },
  { k: 'login_url', label: '登录页' },
  { k: 'username', label: '账号' },
  { k: 'password', label: '密码', secret: true },
  { k: 'mode', label: '模式', hint: 'password / phone' },
  { k: 'sel_user', label: '账号选择器' },
  { k: 'sel_pass', label: '密码选择器' },
  { k: 'sel_submit', label: '提交按钮' },
  { k: 'sel_code', label: '验证码框', hint: 'phone 模式用' },
  { k: 'sel_send', label: '发码按钮', hint: 'phone 模式用' },
];
const TOKEN_FIELDS = [
  { k: 'label', label: '名称' },
  { k: 'host', label: '主机' },
  { k: 'account', label: '账号' },
  { k: 'token', label: '令牌', secret: true },
];

function beginEdit(kind, key, isNew, rec) {
  const base = rec || {};
  const sel = base.selectors || {};
  const fields = (kind === 'site' ? SITE_FIELDS : TOKEN_FIELDS).map((f) => ({ ...f, value: '' }));
  if (kind === 'site') {
    const get = (k) => (k.startsWith('sel_') ? sel[k.slice(4)] || '' : base[k] ?? '');
    for (const f of fields) f.value = f.secret ? '' : String(get(f.k) ?? '');
    for (const f of fields) if (f.k === 'password' && base.password) f.hint = `已存 ${base.password.length} 位（留空＝不改）`;
    if (!fields.find((f) => f.k === 'mode').value) fields.find((f) => f.k === 'mode').value = sel.pass ? 'password' : 'phone';
  } else {
    for (const f of fields) f.value = f.secret ? '' : String(base[f.k] ?? '');
    if (base.token) fields.find((f) => f.k === 'token').hint = `已存 ${base.token.length} 位（留空＝不改）`;
    if (!fields.find((f) => f.k === 'host').value) fields.find((f) => f.k === 'host').value = 'github.com';
  }
  S.edit = { kind, key, isNew, i: 0, fields };
  S.view = 'edit';
  say(isNew ? '新建：填写后 Enter 保存，Esc 取消' : '编辑：Enter 保存，Esc 取消');
}

function saveEdit() {
  const e = S.edit;
  const v = Object.fromEntries(e.fields.map((f) => [f.k, f.value]));
  if (e.kind === 'site') {
    const key = String(e.key || '').trim();
    if (!key) { say('key 不能为空', 'bad'); return; }
    if (!v.login_url) { say('登录页不能为空（autologin 要打开它）', 'bad'); return; }
    if (v.password && TOKEN_SHAPED.test(v.password)) {
      say('这像 API/上传令牌，不是登录密码 —— 令牌请放令牌库（t 切换）', 'bad');
      return;
    }
    const cur = S.sites[key] || {};
    S.sites[key] = {
      label: v.label || cur.label || key,
      mode: v.mode || cur.mode || (v.sel_pass ? 'password' : 'phone'),
      login_url: v.login_url,
      selectors: {
        ...(cur.selectors || {}),
        ...(v.sel_user ? { user: v.sel_user } : {}),
        ...(v.sel_pass ? { pass: v.sel_pass } : {}),
        ...(v.sel_submit ? { submit: v.sel_submit } : {}),
        ...(v.sel_code ? { code: v.sel_code } : {}),
        ...(v.sel_send ? { send_code: v.sel_send } : {}),
      },
      username: v.username,
      ...(v.password ? { password: v.password } : (cur.password ? { password: cur.password } : {})),
    };
    writeSites(S.sites);
    S.view = 'sites';
    say(`已保存站点 ${key}（密码：${v.password ? '已更新' : (cur.password ? '未改' : '无')}）`, 'ok');
  } else {
    const key = String(e.key || '').trim();
    if (!key) { say('key 不能为空', 'bad'); return; }
    const cur = (S.tokens.tokens || {})[key] || {};
    const token = v.token || cur.token || '';
    if (!token) { say('令牌不能为空（留空表示不改，但库里原本也没有）', 'bad'); return; }
    S.tokens.tokens = S.tokens.tokens || {};
    S.tokens.tokens[key] = {
      label: v.label || cur.label || key,
      host: v.host || cur.host || 'github.com',
      account: v.account || cur.account,
      kind: 'token',
      token,
      note: cur.note || 'API/上传令牌，不是网页登录密码',
      updated: new Date().toISOString().slice(0, 10),
    };
    writeTokens(S.tokens);
    S.view = 'tokens';
    say(`已保存令牌 ${key}（${token.length} 字符，不回显）`, 'ok');
  }
}

function del(kind, key) {
  if (kind === 'site') {
    delete S.sites[key];
    writeSites(S.sites);
    say(`已删除站点 ${key}（原值不保留）`, 'warn');
  } else {
    delete (S.tokens.tokens || {})[key];
    writeTokens(S.tokens);
    say(`已删除令牌 ${key}`, 'warn');
  }
  clampCursor();
}

// ───────────────────────────────────────────── 录入表（导入 / 模板）
function doImport(file) {
  const p = file && file.trim() ? file.trim() : path.join(path.dirname(SITES_FILE), 'sites.input.ini');
  if (!fs.existsSync(p)) { say(`找不到录入表：${p}（按 g 生成模板）`, 'bad'); return; }
  let parsed;
  try { parsed = parseInput(fs.readFileSync(p, 'utf8')); } catch (e) { say(`读不动：${e.message}`, 'bad'); return; }
  const keys = Object.keys(parsed.sites);
  if (!keys.length) { say('录入表里没有解析到任何 [站点key] 块', 'bad'); return; }
  const bad = keys.filter((k) => TOKEN_SHAPED.test(parsed.sites[k].password || ''));
  if (bad.length) { say(`这些像令牌不是登录密码：${bad.join(', ')} —— 请放令牌库`, 'bad'); return; }
  for (const k of keys) {
    const cur = S.sites[k] || {};
    const sel = { ...(cur.selectors || {}), ...(parsed.sites[k].selectors || {}) };
    const pw = parsed.sites[k].password || cur.password;
    S.sites[k] = {
      label: parsed.sites[k].label || cur.label || k,
      mode: parsed.sites[k].mode || cur.mode || (sel.pass ? 'password' : 'phone'),
      login_url: parsed.sites[k].login_url || cur.login_url || '',
      selectors: sel,
      username: parsed.sites[k].username || cur.username,
      ...(pw ? { password: pw } : {}),
    };
  }
  writeSites(S.sites);
  try { fs.rmSync(p, { force: true }); } catch { /* 删不掉不影响导入 */ }
  say(`已导入 ${keys.length} 个站点（${keys.join(', ')}），录入表已删`, 'ok');
}

function doTemplate() {
  const out = path.join(path.dirname(SITES_FILE), 'sites.input.ini');
  if (fs.existsSync(out)) { say(`录入表已存在：${out}（先处理掉再生成）`, 'warn'); return; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, TEMPLATE, { encoding: 'utf8', mode: 0o600 });
  say(`已生成模板：${out}`, 'ok');
  openPath(out);
}

function openPath(p) {
  try {
    const dir = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p);
    spawn('explorer', [dir], { detached: true, stdio: 'ignore' }).unref();
  } catch { say('打不开文件夹（exporer 起不来）', 'warn'); }
}

// ───────────────────────────────────────────── 画面
/**
 * 画面尺寸。⚠ 终端里**永远留一列不写**（写到最后一列会自动折行 ⇒ 整帧错位、
 * 底栏被顶出画面 —— 2026-10-20 现场就是这么"被盖住"的）。
 * 另：`VAULT_TUI_COLS/ROWS` 只为自测（非 TTY 时 columns 是 undefined）。
 */
function size() {
  const cols = Number(process.env.VAULT_TUI_COLS) || process.stdout.columns || 80;
  const rows = Number(process.env.VAULT_TUI_ROWS) || process.stdout.rows || 30;
  return { w: Math.max(40, Math.min(cols, 160)), h: Math.max(12, rows) };
}

function header(w) {
  const tab = (name, on) => (on ? `\u001b[7m ${name} \u001b[27m` : ` ${name} `);
  const line1 = `${pad('凭据台', 8)}${tab('站点登录 ' + Object.keys(S.sites).length, S.view === 'sites')}${tab('令牌 ' + Object.keys(S.tokens.tokens || {}).length, S.view === 'tokens')}`;
  const line2 = `库：${clip(SITES_FILE.replace(os.homedir(), '~'), w - 4)}`;
  return [clip(line1, w - 1), clip(line2, w - 1), '─'.repeat(w - 1)];
}

function footer(w) {
  const hint = S.view === 'edit'
    ? '↑↓/Tab 换字段 · Enter 保存 · Esc 取消 · Ctrl+U 清空本格'
    : S.view === 'ask'
      ? (S.ask && S.ask.kind === 'import'
        ? 'Enter 导入（用上面的路径）· 可先改路径 · Esc 取消'
        : '敲 key 后 Enter 进入字段表 · Esc 取消')
      : S.view === 'tokens'
        ? '↑↓ 选 · Enter 编辑 · n 新建 · d 删除 · t 切站点库 · r 重载 · ? 帮助 · q 退出'
        : '↑↓ 选 · Enter 编辑 · n 新建 · d 删除 · t 切令牌库 · i 导入 · g 模板 · o 开文件夹 · r 重载 · q 退出';
  const color = { ok: '\u001b[32m', warn: '\u001b[33m', bad: '\u001b[31m', dim: '\u001b[2m' }[S.tone] || '';
  return ['─'.repeat(w - 1), color + clip(S.msg || ' ', w - 2) + '\u001b[0m', '\u001b[2m' + clip(hint, w - 2) + '\u001b[0m'];
}

function listLines(w, h) {
  const all = rows();
  const bodyH = Math.max(3, h - 6);
  // 滚动窗口
  if (S.cursor < S.offset) S.offset = S.cursor;
  if (S.cursor >= S.offset + bodyH) S.offset = S.cursor - bodyH + 1;
  const out = [];
  if (!all.length) {
    out.push(clip('  (空 —— 按 n 新建，或按 i 导入录入表)', w - 1));
    return out;
  }
  // 窄窗自适应：先砍"选择器"那一列，再砍模式，最后只留 key ＋ 名称 ＋ 有无
  const narrow = w < 96;
  const veryNarrow = w < 72;
  const keyW = Math.min(22, Math.max(6, ...all.map(([k]) => wcw(k))));
  for (let i = S.offset; i < Math.min(all.length, S.offset + bodyH); i++) {
    const [key, rec] = all[i];
    const on = i === S.cursor;
    const cand = S.confirm && S.confirm.kind === (S.view === 'tokens' ? 'token' : 'site') && S.confirm.key === key;
    let line;
    if (S.view === 'tokens') {
      const d = describeToken(rec);
      line = veryNarrow
        ? `${pad(key, keyW)}  ${clip(d.label, Math.max(6, w - keyW - 8))} ${d.len}`
        : `${pad(key, keyW)}  ${pad(clip(d.label, 18), 18)} ${narrow ? '' : pad(d.host || '-', 14) + ' '}${pad(d.account || '-', 12)} ${d.len} 字符`;
    } else {
      const d = describeSite(rec);
      const flags = `账号${d.has_user ? '有' : '无'} 密码${d.has_pass ? '有' : '无'}`;
      line = veryNarrow
        ? `${pad(key, keyW)}  ${clip(d.label, Math.max(6, w - keyW - 12))} ${d.has_pass ? '密' : '-'}`
        : narrow
          ? `${pad(key, keyW)}  ${pad(clip(d.label, 14), 14)} ${pad(d.mode, 8)} ${flags}`
          : `${pad(key, keyW)}  ${pad(clip(d.label, 16), 16)} ${pad(d.mode, 8)} ${flags} 选择器 ${d.selectors.join(',') || '-'}`;
    }
    if (cand) line = `${line}  ← 再按 y 删除`;
    out.push((on ? '\u001b[7m' : '') + clip(' ' + line, w - 1) + '\u001b[27m');
  }
  return out;
}

function editLines(w, h) {
  const e = S.edit;
  const out = [clip(`${e.isNew ? '新建' : '编辑'}${e.kind === 'site' ? '站点登录' : '令牌'}　key = ${e.key || '(输入)'}`, w - 1)];
  if (e.isNew) out.push(clip(' key 用英文/数字/短横（如 weibo、github-classic）', w - 1));
  out.push('');
  for (let i = 0; i < e.fields.length; i++) {
    const f = e.fields[i];
    const on = i === e.i;
    const shown = f.secret ? mask((f.value || '').length) : (f.value || '');
    const val = f.secret ? (f.value ? shown : (f.hint || '(空)')) : (f.value || f.hint || '');
    const line = `${pad(clip(f.label, 10), 10)} ${f.secret ? '[' + clip(val, Math.max(6, w - 16)) + ']' : clip(val, Math.max(6, w - 12))}`;
    out.push((on ? '\u001b[7m ' + clip(line, w - 2) + ' \u001b[27m' : ' ' + clip(line, w - 1)));
  }
  out.push('');
  out.push('\u001b[2m' + clip(' ' + S.msg, w - 2) + '\u001b[0m');
  return out;
}

function askLines(w) {
  const a = S.ask || { prompt: '?', hint: '', value: '' };
  return [
    clip(a.prompt, w - 1),
    ...(a.hint ? [''].concat(a.hint.split('\n').map((l) => '\u001b[2m' + clip(' ' + l, w - 2) + '\u001b[0m')) : []),
    '',
    `> ${clip(a.value || '', Math.max(6, w - 6))}\u001b[7m \u001b[27m`,
    '',
    '\u001b[2m' + clip(' ' + S.msg, w - 2) + '\u001b[0m',
  ];
}

/** 组装一帧（不写屏）—— 自测拿它量宽度 */
function buildFrame(w, h) {
  let body;
  if (S.view === 'help') {
    body = HELP.map((l) => clip(l, w - 1));
  } else if (S.view === 'edit') {
    body = editLines(w, h);
  } else if (S.view === 'ask') {
    body = askLines(w);
  } else {
    body = listLines(w, h);
  }
  const lines = [...header(w), ...body];
  const foot = footer(w);
  const avail = Math.max(1, h - foot.length);
  const frame = [...lines.slice(0, avail)];
  while (frame.length < avail) frame.push('');
  return [...frame, ...foot];
}

function paint() {
  const { w, h } = size();
  const frame = buildFrame(w, h);
  process.stdout.write(`${CSI}H` + frame.map((l) => l + '\u001b[K').join('\r\n') + `${CSI}J`);
}

const HELP = [
  '凭据台 · 帮助',
  '',
  '  这个台子只管两件事：站点登录账密（autologin 用）、API/上传令牌（git push / 接口用）。',
  '  两类不混：令牌样子的值（ghp_ / github_pat_ / sk- …）不许写进登录库。',
  '',
  '  站点库  sites.json ：label · 登录页 · 账号 · 密码 · 模式 · 五个选择器',
  '  令牌库  tokens.json：label · 主机 · 账号 · 令牌',
  '',
  '  键位：',
  '    ↑↓      选项 / 换字段            Enter   进入编辑 · 保存',
  '    Tab     下一个字段                Esc     返回 · 取消',
  '    n       新建                     d       删除（再按 y 确认）',
  '    t       站点库 ↔ 令牌库           i       从录入表导入',
  '    g       生成录入表模板            o       打开库文件夹',
  '    r       重新读盘                  q       退出',
  '',
  '  密码在屏幕上永远只显示星号；保存后也看不到原值（要换就整条重填）。',
  '  命令行等价：node mcp-browser/vault.mjs set|list|show|rm|import|template',
  '',
  '  按任意键返回',
];

// ───────────────────────────────────────────── 键盘
function onKey(key) {
  if (S.view === 'help') { S.view = S.lastView || 'sites'; return; }
  if (S.view === 'ask') {
    if (key === 'ESC') { S.view = S.lastView || 'sites'; say('已取消', 'dim'); return; }
    if (key === 'ENTER') { const a = S.ask; S.ask = null; S.view = S.lastView || 'sites'; a && a.done(a.value); return; }
    if (key === 'BACKSPACE') { S.ask.value = (S.ask.value || '').slice(0, -1); return; }
    if (key.length === 1) { S.ask.value = (S.ask.value || '') + key; return; }
    return;
  }
  if (S.view === 'edit') {
    const e = S.edit;
    const f = e.fields[e.i];
    if (key === 'ESC') { S.view = e.kind === 'site' ? 'sites' : 'tokens'; say('已取消', 'dim'); return; }
    if (key === 'ENTER') { saveEdit(); return; }
    if (key === 'TAB' || key === 'DOWN') { e.i = (e.i + 1) % e.fields.length; return; }
    if (key === 'UP') { e.i = (e.i - 1 + e.fields.length) % e.fields.length; return; }
    if (key === 'BACKSPACE') { f.value = (f.value || '').slice(0, -1); return; }
    if (key === 'CTRL_U') { f.value = ''; return; }
    if (key.length === 1) { f.value = (f.value || '') + key; return; }
    return;
  }

  // 列表 / 帮助
  const n = rows().length;
  if (key === 'UP') { S.cursor = Math.max(0, S.cursor - 1); S.confirm = null; return; }
  if (key === 'DOWN') { S.cursor = Math.min(Math.max(0, n - 1), S.cursor + 1); S.confirm = null; return; }
  if (key === 'q' || key === 'CTRL_C') { quit(0); return; }
  if (key === '?') { S.lastView = S.view; S.view = 'help'; return; }
  if (key === 'r') { load(); say('已重新读盘', 'ok'); return; }
  if (key === 't') { S.view = S.view === 'tokens' ? 'sites' : 'tokens'; S.cursor = 0; S.offset = 0; S.confirm = null; return; }
  if (key === 'o') { openPath(SITES_FILE); say('已开库文件夹', 'dim'); return; }
  if (key === 'g') { doTemplate(); return; }
  if (key === 'i') {
    const p = path.join(path.dirname(SITES_FILE), 'sites.input.ini');
    beginAsk({
      kind: 'import',
      prompt: '从录入表导入 —— 给文件路径',
      hint: `默认就在库里旁边：${p}\n（没有录入表？先按 g 生成模板；Enter 直接导入，Esc 取消）`,
      value: p,
      done: (v) => { doImport(v); },
    });
    return;
  }
  if (key === 'n') {
    beginAsk({
      kind: 'key',
      prompt: S.view === 'tokens' ? '建令牌 —— 先给这个令牌起个 key' : '建站点 —— 先给这个站点起个 key',
      hint: '英文 / 数字 / 短横，例如 weibo、github-classic、_selftest\n敲完按 Enter 进入字段表（名称 / 登录页 / 账号 / 密码 / 选择器）',
      value: '',
      done: (keyName) => {
        const k = (keyName || '').trim();
        if (!k) { say('没输入 key，已取消', 'dim'); return; }
        const kind = S.view === 'tokens' ? 'token' : 'site';
        const rec = kind === 'site' ? S.sites[k] : (S.tokens.tokens || {})[k];
        if (rec) say(`${k} 已存在 —— 是在改它（要新建就换个 key）`, 'warn');
        beginEdit(kind, k, !rec, rec);
      },
    });
    return;
  }
  if (S.confirm && (key === 'y' || key === 'Y')) {
    del(S.confirm.kind, S.confirm.key);
    S.confirm = null;
    return;
  }
  if (key === 'd') {
    if (!n) { say('没有可删的', 'warn'); return; }
    const [k] = rows()[S.cursor];
    S.confirm = { kind: S.view === 'tokens' ? 'token' : 'site', key: k };
    say(`再按一次 y 删除 ${k}`, 'warn');
    return;
  }
  if (key === 'ENTER') {
    if (!n) { S.msg = '空库 —— 按 n 新建'; return; }
    const [k, rec] = rows()[S.cursor];
    S.lastView = S.view;
    beginEdit(S.view === 'tokens' ? 'token' : 'site', k, false, rec);
    return;
  }
  S.confirm = null;
}

function beginAsk({ kind = 'key', prompt, hint = '', value = '', done }) {
  S.lastView = S.view;
  S.msg = '';
  S.tone = 'dim';
  S.ask = { kind, prompt, hint, value, done };
  S.view = 'ask';
}

// ───────────────────────────────────────────── 主循环
let restored = false;
function restore() {
  if (restored) return;
  restored = true;
  try { process.stdout.write(WRAP_ON + CUR_ON + ALT_OFF); } catch { /* ignore */ }
  try { process.stdin.setRawMode(false); } catch { /* ignore */ }
  try { process.stdin.pause(); } catch { /* ignore */ }
}
function quit(code) { restore(); process.exit(code); }

function keyOf(buf) {
  const s = buf.toString('utf8');
  if (s === '\u001b[A') return 'UP';
  if (s === '\u001b[B') return 'DOWN';
  if (s === '\u001b[C') return 'RIGHT';
  if (s === '\u001b[D') return 'LEFT';
  if (s === '\u001b') return 'ESC';
  if (s === '\r' || s === '\n') return 'ENTER';
  if (s === '\t') return 'TAB';
  if (s === '\u0003') return 'CTRL_C';
  if (s === '\u0015') return 'CTRL_U';
  if (s === '\u007f' || s === '\b') return 'BACKSPACE';
  return s;
}

function main() {
  if (!process.stdin.isTTY) {
    console.error('这是交互式界面，要在真终端里跑（双击 vault.cmd）。自检用 --selftest。');
    process.exit(2);
  }
  process.stdout.write(ALT_ON + CUR_OFF + WRAP_OFF + `${CSI}2J`);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  load();
  paint();
  process.stdin.on('data', (buf) => {
    for (const key of splitKeys(buf)) { onKey(key); }
    paint();
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => quit(0));
  process.on('uncaughtException', (e) => { restore(); console.error(e); process.exit(1); });
  process.stdout.on('resize', paint);
}

/** 一次读到的字节可能是好几个键 */
function splitKeys(buf) {
  const s = buf.toString('utf8');
  const out = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\u001b' && s[i + 1] === '[' && i + 2 < s.length) {
      out.push(keyOf(Buffer.from(s.slice(i, i + 3), 'utf8')));
      i += 3;
      continue;
    }
    const ch = s[i];
    out.push(keyOf(Buffer.from(ch, 'utf8')));
    i += 1;
  }
  return out;
}

// ───────────────────────────────────────────── 自检（不碰真库 · 不需要 TTY）
/** 自检：设置临时库后**重新求值**一份 store（带查询串 = 新模块实例），不碰真库、不需要 TTY。 */
async function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultui-'));
  process.env.DSH_SECRETS_FILE = path.join(dir, 'sites.json');
  process.env.DSH_TOKENS_FILE = path.join(dir, 'tokens.json');
  const st = await import(`./lib/store.mjs?selftest=${Date.now()}`);
  const results = [];
  const t = (name, ok, extra = '') => results.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);

  t('空库读得动', Object.keys(st.readSites()).length === 0);
  st.writeSites({ demo: { label: '演示', mode: 'password', login_url: 'https://e.x/login', selectors: { user: '#u', pass: '#p' }, username: 'u1' } });
  const s = st.readSites();
  t('写入落盘', s.demo && s.demo.username === 'u1');
  t('只报有无不回显', st.describeSite(s.demo).has_pass === false && st.describeSite(s.demo).has_user === true);
  t('令牌样值识别', st.TOKEN_SHAPED.test('ghp_abc') && st.TOKEN_SHAPED.test('github_pat_abc') && st.TOKEN_SHAPED.test('sk-1') && !st.TOKEN_SHAPED.test('normal-pass'));
  st.writeTokens({ version: 1, tokens: { github: { label: 'gh', host: 'github.com', account: 'a', token: 'x'.repeat(40) } } });
  t('令牌库读写', st.readTokens().tokens.github.token.length === 40);
  t('令牌只报长度', st.describeToken(st.readTokens().tokens.github).len === 40 && !('token' in st.describeToken(st.readTokens().tokens.github)));
  const parsed = parseInput('[weibo]\nlabel = 微博\nurl = https://weibo.com/login.php\nuser = me\npass = pa#ss=word\nsel-user = #u\n');
  t('录入表解析（含 # 与 = 的值）', parsed.sites.weibo && parsed.sites.weibo.password === 'pa#ss=word' && parsed.sites.weibo.selectors.user === '#u');
  t('写入权限收紧（非 Windows 才有意义）', process.platform === 'win32' || (fs.statSync(process.env.DSH_SECRETS_FILE).mode & 0o777) === 0o600);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join('\n'));
  const bad = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(bad ? `\n${bad} 项没对上` : `\n全过（${results.length} 项）`);
  process.exit(bad ? 1 : 0);
}

/** 键盘流程自测：走真实的 onKey / saveEdit 路径（跑在 `--flow-test` 起的子进程里，库已指到临时路径） */
function flowTest() {
  const results = [];
  const t = (name, ok, extra = '') => results.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
  load();
  t('起步是空库', Object.keys(S.sites).length === 0);

  // ① n → 敲 key → Enter → 进字段表
  onKey('n');
  t('按 n 进「起 key」那一屏', S.view === 'ask' && S.ask.kind === 'key');
  for (const ch of 'weibo') onKey(ch);
  onKey('ENTER');
  t('敲 weibo + Enter 进字段表', S.view === 'edit' && S.edit.key === 'weibo' && S.edit.isNew === true);

  // ② 填字段 → 保存
  const set = (k, v) => { const f = S.edit.fields.find((x) => x.k === k); if (f) f.value = v; };
  set('label', '微博'); set('login_url', 'https://weibo.com/login.php'); set('username', 'me');
  set('password', 'pa#ss=word'); set('sel_user', '#u'); set('sel_pass', '#p'); set('sel_submit', 'button');
  onKey('ENTER');
  const rec = S.sites.weibo;
  t('保存回列表', S.view === 'sites');
  t('字段落对了', rec && rec.login_url === 'https://weibo.com/login.php' && rec.username === 'me'
    && rec.password === 'pa#ss=word' && rec.selectors.user === '#u' && rec.selectors.submit === 'button');
  t('重读盘也在（真写进去了）', readSites().weibo && readSites().weibo.password === 'pa#ss=word');

  // ③ 令牌样值不许进登录库
  onKey('n');
  for (const ch of 'gh-test') onKey(ch);
  onKey('ENTER');
  set('label', 'x'); set('login_url', 'https://github.com/login'); set('password', 'ghp_FAKEFAKEFAKE');
  onKey('ENTER');
  t('令牌样值被拒、仍停在编辑态', S.view === 'edit' && !S.sites['gh-test']);
  onKey('ESC');

  // ④ 令牌库：新建 → 保存
  onKey('t');
  t('切到令牌库', S.view === 'tokens');
  onKey('n');
  for (const ch of 'gh') onKey(ch);
  onKey('ENTER');
  t('令牌新建进字段表', S.view === 'edit' && S.edit.kind === 'token');
  set('label', 'gh'); set('token', 'x'.repeat(40));
  onKey('ENTER');
  t('令牌保存（只报长度）', S.view === 'tokens' && (S.tokens.tokens.gh || {}).token === 'x'.repeat(40));

  // ⑤ 删除要按两下：d 之后还得 y
  onKey('t');
  onKey('d');
  t('d 只是挂起确认', S.view === 'sites' && S.sites.weibo && S.confirm && S.confirm.key === 'weibo');
  onKey('y');
  t('再按 y 才真删', S.view === 'sites' && !S.sites.weibo && S.confirm === null);

  console.log(results.join('\n'));
  const bad = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(bad ? `\n${bad} 项没对上` : `\n全过（${results.length} 项）`);
  process.exit(bad ? 1 : 0);
}

const args = process.argv.slice(2);
if (args.includes('--selftest')) { await selftest(); }
else if (args.includes('--paint-test')) {
  // 渲染面自测：四种视图 × 四种窗宽，**每一行都必须塞得进 w-1 列**（否则终端会折行、底栏被顶出去）
  load();
  const strip = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const results = [];
  const widths = [40, 60, 80, 120];
  const heights = [12, 24, 30, 50];
  for (const w of widths) {
    for (const h of heights) {
      for (const view of ['sites', 'tokens', 'help', 'edit', 'ask']) {
        S.view = view;
        if (view === 'edit') beginEdit('site', 'demo', true, { label: '演示站点', login_url: 'https://example.com/login', selectors: { user: '#u', pass: '#p', submit: 'button' } });
        if (view === 'ask') beginAsk({ kind: 'key', prompt: '建站点 —— 先给这个站点起个 key', hint: '英文 / 数字 / 短横，例如 weibo\na-very-long-default-value-for-testing', value: 'a-very-long-default-value-for-testing', done: () => {} });
        const frame = buildFrame(w, h);
        const over = frame.filter((l) => wcw(strip(l)) > w - 1);
        const tall = frame.length > h;
        results.push([`${w}x${h} ${view}`, over.length === 0 && !tall, over.length ? `超宽 ${over.length} 行（最多 ${Math.max(...over.map((l) => wcw(strip(l))))}）` : (tall ? `行数 ${frame.length} > ${h}` : '')]);
      }
    }
  }
  S.view = 'sites'; S.msg = ''; S.tone = 'dim';
  paint();
  for (const [name, ok, extra] of results) if (!ok) console.log(`FAIL ${name}  ${extra}`);
  const bad = results.filter((r) => !r[1]).length;
  console.log(`\n-- paint ${bad ? 'FAIL' : 'ok'}：${results.length} 组合（4 宽 × 4 高 × 5 视图），超宽/超行 ${bad} 处 --`);
  process.exit(bad ? 1 : 0);
} else if (args.includes('--flow-test')) {
  // 交互流程自测：把 store 指到临时库，再**用同一套键盘处理**把「新建 / 保存 / 拒绝 / 删除」走一遍
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultflow-'));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--flow-test-run'], {
    env: { ...process.env, DSH_SECRETS_FILE: path.join(dir, 'sites.json'), DSH_TOKENS_FILE: path.join(dir, 'tokens.json') },
    stdio: 'inherit',
  });
  child.on('exit', (code) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } process.exit(code ?? 1); });
} else if (args.includes('--flow-test-run')) {
  flowTest();
} else main();
