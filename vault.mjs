#!/usr/bin/env node
// vault.mjs — 本地凭据库 CLI（给"自动登录"用的站点账密）
//
// 为什么要有它：让 agent 能登录站点，但账密**不经过对话**。
// 主人在本机终端里把账密写进本地文件，agent 侧只用 autologin 工具去读去填。
//
// 用法：
//   node mcp-browser/vault.mjs path
//   node mcp-browser/vault.mjs list
//   node mcp-browser/vault.mjs template [输出路径]      # 写一份「录入表」模板（默认放库旁边）
//   node mcp-browser/vault.mjs import <录入表> [--dry-run] [--keep]   # 把录入表并进库，默认导入后删表
//   node mcp-browser/vault.mjs set xiaohongshu --label 小红书 --url https://www.xiaohongshu.com/login \
//        --user 13800000000 --mode phone --sel-user "input[placeholder*='手机号']" --sel-code "input[placeholder*='验证码']" \
//        --sel-send "text=获取验证码" --sel-submit "button:has-text('登录')"
//   node mcp-browser/vault.mjs set weibo --url https://weibo.com/login.php --user me@example.com   # 密码隐藏输入
//   node mcp-browser/vault.mjs show xiaohongshu
//   node mcp-browser/vault.mjs rm weibo
//
// ⚠ 本库只放**站点登录账密**（账号 + 密码 + 填写选择器），给 login_sites / autologin 用。
//   API / 上传令牌（GitHub PAT、sk-… 这类）**不是登录密码**，放另一个库：
//   ~/.dsh/secrets/tokens.json <- tools/token-set.mjs（git 的 GIT_ASKPASS 与 gh-* 脚本读它）。
//   2026-10-20 血例：两串 GitHub 上传令牌被当成登录密码写进了本库，autologin 会拿它们去填
//   github.com 的登录表单 —— 现已在 set / import 处拦下（TOKEN_SHAPED）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
// 存取层与录入表解析都搬进 lib/（2026-10-20，给 CLI 与 TUI 共用一份；别再在这儿各写一套）
import { SITES_FILE as VAULT_FILE, TOKEN_SHAPED, readSites, writeSites } from './lib/store.mjs';
import { TEMPLATE, parseInput } from './lib/input-table.mjs';

/**
 * API / 上传令牌的样子。这类串**不是网页登录密码** —— 写进登录库，autologin 就会把它
 * 填进登录表单（2026-10-20 血例：两串 GitHub PAT 被当成登录密码塞进来）。
 * 令牌的家是 ~/.dsh/secrets/tokens.json（tools/token-set.mjs）。判据本体在 `lib/store.mjs`。
 */
function refuseToken(key) {
  console.error(`× 「${key}」的值看起来是 API / 上传令牌（ghp_ / github_pat_ / sk- …），不是网页登录密码。`);
  console.error(`  令牌别塞登录库，用：node tools/token-set.mjs set ${key} --token <串>`);
  console.error('  登录库 sites.json 只放 autologin 用得上的：账号 + 密码 + 填写选择器。');
}

const readVault = readSites;
const writeVault = writeSites;

/** 隐藏输入读取密码（TTY）；非 TTY 时退回读一行 */
function askHidden(prompt) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { buf += c; });
      process.stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')));
      return;
    }
    process.stdout.write(prompt);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(wasRaw); stdin.pause(); stdin.removeListener('data', onData);
        process.stdout.write('\n'); resolve(buf);
      } else if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
      else if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); }
      else { buf += ch; }
    };
    stdin.on('data', onData);
  });
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { out[a.slice(2)] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true; }
    else out._.push(a);
  }
  return out;
}

/** 录入表模板：全部示例都注释着，直接导入不会塞进垃圾条目；把要用的块取消注释再改。 */
// 录入表模板与解析器在 ./lib/input-table.mjs（CLI 与 TUI 共用）

const [, , cmd, ...rest] = process.argv;
const a = parseArgs(rest);
const vault = readVault();

if (cmd === 'path') {
  console.log(VAULT_FILE);
  console.log(fs.existsSync(VAULT_FILE) ? '（已存在）' : '（尚未创建）');
} else if (cmd === 'list' || cmd === undefined) {
  const keys = Object.keys(vault);
  console.log(`凭据库: ${VAULT_FILE}`);
  if (!keys.length) { console.log('（空）'); process.exit(0); }
  for (const k of keys) {
    const s = vault[k] || {};
    const sel = s.selectors || {};
    console.log(`- ${k}  ${s.label || ''}  mode=${s.mode || 'password'}  url=${s.login_url || '(缺)'}  账号=${s.username ? '有' : '无'}  密码=${s.password ? '有' : '无'}  选择器=${['user', 'pass', 'submit', 'code', 'send_code'].filter((x) => sel[x]).join(',') || '无'}`);
  }
} else if (cmd === 'set') {
  const key = a._[0];
  if (!key) { console.error('用法: vault.mjs set <key> [--label 名] [--url 登录页] [--user 账号] [--mode password|phone] [--pass 密码] [--sel-user ..] [--sel-pass ..] [--sel-submit ..] [--sel-code ..] [--sel-send ..]'); process.exit(1); }
  const cur = vault[key] || {};
  const sel = { ...(cur.selectors || {}) };
  if (a['sel-user']) sel.user = a['sel-user'];
  if (a['sel-pass']) sel.pass = a['sel-pass'];
  if (a['sel-submit']) sel.submit = a['sel-submit'];
  if (a['sel-code']) sel.code = a['sel-code'];
  if (a['sel-send']) sel.send_code = a['sel-send'];

  let password = typeof a.pass === 'string' ? a.pass : cur.password;
  if (typeof a.pass !== 'string' && !cur.password && (a.mode || cur.mode) !== 'phone') {
    password = await askHidden(`输入 ${key} 的密码（不回显，直接回车=跳过）: `);
    if (!password) password = undefined;
  }
  if (password && TOKEN_SHAPED.test(password)) { refuseToken(key); process.exit(1); }

  vault[key] = {
    label: a.label || cur.label || key,
    mode: a.mode || cur.mode || (sel.pass ? 'password' : 'phone'),
    login_url: a.url || cur.login_url || '',
    selectors: sel,
    username: typeof a.user === 'string' ? a.user : cur.username,
    ...(password ? { password } : {}),
  };
  writeVault(vault);
  console.log(`已写入 ${key}（密码：${password ? '已保存' : '未保存'}）`);
  console.log(VAULT_FILE);
} else if (cmd === 'show') {
  const key = a._[0];
  if (!key || !vault[key]) { console.error('没有这个站点'); process.exit(1); }
  const s = vault[key];
  console.log(JSON.stringify({ ...s, password: s.password ? '******（已保存，不显示）' : undefined }, null, 1));
} else if (cmd === 'rm') {
  const key = a._[0];
  if (!key) { console.error('用法: vault.mjs rm <key>'); process.exit(1); }
  delete vault[key];
  writeVault(vault);
  console.log(`已删除 ${key}`);
} else if (cmd === 'template') {
  const out = typeof a._[0] === 'string' ? a._[0] : path.join(path.dirname(VAULT_FILE), 'sites.input.ini');
  if (fs.existsSync(out) && a.force !== true) {
    console.error(`录入表已存在：${out}`);
    console.error('要覆盖它请加 --force（已填的内容会丢）。');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, TEMPLATE, { encoding: 'utf8', mode: 0o600 });
  console.log(`已写出录入表模板：${out}`);
  console.log('用记事本打开，把要用的块取消注释、改成你的站点与账号密码，保存后跑：');
  console.log(`  notepad "${out}"`);
  console.log(`  node "${fileURLToPath(import.meta.url)}" import "${out}"`);
} else if (cmd === 'import') {
  const src = a._[0];
  if (!src) { console.error('用法: vault.mjs import <录入表路径> [--dry-run] [--keep]'); process.exit(1); }
  if (!fs.existsSync(src)) { console.error(`找不到录入表：${src}`); process.exit(1); }
  const { sites, warnings } = parseInput(fs.readFileSync(src, 'utf8'));
  const keys = Object.keys(sites);
  const describe = (s) => `url=${s.login_url || '(缺)'}  账号=${s.username ? '有' : '无'}  密码=${s.password ? '有' : '无'}  选择器=${Object.keys(s.selectors || {}).join(',') || '无'}`;
  if (!keys.length) {
    console.error('录入表里没有解析到任何 [站点key] 块（示例块是不是还整行注释着？）');
    for (const w of warnings) console.error(`[!] ${w}`);
    process.exit(1);
  }
  const tokenKeys = keys.filter((k) => TOKEN_SHAPED.test(sites[k].password || (vault[k] || {}).password || ''));
  if (tokenKeys.length) {
    for (const k of tokenKeys) refuseToken(k);
    console.error('导入已中止（一条都没写）。令牌请改用 tools/token-set.mjs。');
    process.exit(1);
  }
  if (a['dry-run'] === true) {
    console.log(`--dry-run：解析到 ${keys.length} 个站点，未写入凭据库`);
    for (const k of keys) console.log(`- ${k}  ${describe(sites[k])}`);
  } else {
    for (const k of keys) {
      const cur = vault[k] || {};
      const selectors = { ...(cur.selectors || {}), ...(sites[k].selectors || {}) };
      const password = sites[k].password || cur.password;
      vault[k] = {
        label: sites[k].label || cur.label || k,
        mode: sites[k].mode || cur.mode || (selectors.pass ? 'password' : 'phone'),
        login_url: sites[k].login_url || cur.login_url || '',
        selectors,
        username: sites[k].username || cur.username,
        ...(password ? { password } : {}),
      };
    }
    writeVault(vault);
    console.log(`已导入 ${keys.length} 个站点：${keys.join(', ')}`);
    for (const k of keys) console.log(`- ${k}  ${describe(vault[k])}`);
    console.log(`凭据库：${VAULT_FILE}`);
    if (a.keep === true) {
      console.log(`录入表保留（--keep）：${src}`);
      console.log('注意：它里面是明文账密，跟凭据库一样要看好。');
    } else {
      fs.rmSync(src, { force: true });
      console.log(`录入表已删除（账密现在只存在凭据库里）：${src}`);
    }
  }
  for (const w of warnings) console.error(`[!] ${w}`);
} else {
  console.error('未知命令。可用: path | list | template | import | set | show | rm');
  process.exit(1);
}
