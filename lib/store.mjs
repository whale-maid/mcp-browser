/**
 * mcp-browser · 凭据库的存取层（**唯一碰盘的地方**）
 * > 更新: 2026-10-20
 *
 * 两个库分工（2026-10-20 拆开，血例见 `../AGENTS.md`）：
 *   · 站点登录库 `~/.dsh/secrets/sites.json`  —— 账号 + 密码 + 填写选择器（`login_sites` / `autologin` 吃）
 *   · API/令牌库 `~/.dsh/secrets/tokens.json`  —— `tools/token-set.mjs` 写，`tools/vault-get.mjs`（git 的 GIT_ASKPASS）与 `gh-*` 读
 *
 * ⛔ 这里**不打印**任何值、**不写日志**：本模块只回对象。上层想看什么自己决定（且只许看类型与长度）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SITES_FILE = process.env.DSH_SECRETS_FILE || path.join(os.homedir(), '.dsh', 'secrets', 'sites.json');
export const TOKENS_FILE = process.env.DSH_TOKENS_FILE || path.join(os.homedir(), '.dsh', 'secrets', 'tokens.json');

/** 令牌样子的串**不是网页登录密码** —— 写进登录库，autologin 会把它填进登录表单。 */
export const TOKEN_SHAPED = /^(gh[pousr]_|github_pat_|glpat-|sk-|xox[abps]-|AKIA[0-9A-Z]{16})/;

/** 读一个 JSON 库；缺文件 / 坏文件一律当空（⛔ 不回显文件内容）。 */
export function readJson(file, fallback = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : fallback;
  } catch { return fallback; }
}

/** 原子写（临时文件 + rename）＋ 收紧权限；失败抛错由调用方决定怎么报。 */
export function writeJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    if (process.platform === 'win32') {
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'ignore' });
    } else fs.chmodSync(file, 0o600);
  } catch { /* 权限收紧失败不影响可用性 */ }
}

export const readSites = () => readJson(SITES_FILE, {});
export const readTokens = () => {
  const t = readJson(TOKENS_FILE, { version: 1, tokens: {} });
  return t.tokens && typeof t.tokens === 'object' ? t : { version: 1, tokens: {} };
};
export const writeSites = (sites) => writeJson(SITES_FILE, sites);
export const writeTokens = (store) => writeJson(TOKENS_FILE, { version: store.version || 1, updated: new Date().toISOString().slice(0, 10), tokens: store.tokens || {} });

/** 只报「有什么」，绝不返回值本身。 */
export function describeSite(rec = {}) {
  const sel = rec.selectors || {};
  return {
    key: '',
    label: rec.label || '',
    mode: rec.mode || 'password',
    login_url: rec.login_url || '',
    has_user: typeof rec.username === 'string' && rec.username !== '',
    has_pass: typeof rec.password === 'string' && rec.password !== '',
    selectors: ['user', 'pass', 'submit', 'code', 'send_code'].filter((k) => sel[k]),
  };
}

export function describeToken(rec = {}) {
  return {
    key: '',
    label: rec.label || '',
    host: rec.host || '',
    account: rec.account || '',
    len: typeof rec.token === 'string' ? rec.token.length : 0,
  };
}
