/**
 * util.mjs — mcp-browser 的公共底座（路径 / 依赖解析 / 落盘小工具）。
 *
 * 依赖解析为什么要自己扫 pnpm store：本项目没有 package.json（见 AGENTS.md），
 * 依赖只能从 D:/deepseek-harness/node_modules/.pnpm/ 按目录名找；写死版本号会在升级后炸，
 * 所以「按前缀扫、取最高版本」。环境变量可覆盖（DSH_BROWSER_PW / DSH_BROWSER_WS / DSH_BROWSER_SHARP）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 注意：不要用 new URL(import.meta.url).pathname —— Windows 上会得到 /D:/... 这种带前导斜杠的路径。
const require = createRequire(import.meta.url);

export const HOME = os.homedir();
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 截图 / 快照两个落点都可用环境变量改：
//   本体用默认；分身（QQ 车道）在 lane-core/tool-face.json 里指到她自己的房间 ⇒
//   两个进程不写同一个目录、也不互相覆盖（文件名带时间戳+进程内序号，同秒同序会撞）。
export const SHOTS = process.env.DSH_BROWSER_SHOTS || path.join(ROOT, 'shots');
export const DATA = process.env.DSH_BROWSER_DATA || path.join(ROOT, '.data');
export const SNAPS = process.env.DSH_BROWSER_SNAPS || path.join(DATA, 'snaps');
export const PNPM = 'D:/deepseek-harness/node_modules/.pnpm';
export const EDGE = process.env.DSH_BROWSER_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(SNAPS, { recursive: true });

/** 从 pnpm store 里按包名前缀找最高版本（名称里的 `@` 用 `+` 分隔，见 .pnpm 目录命名规则）。 */
function findInStore(pkgPrefix) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(PNPM).filter((d) => d.startsWith(pkgPrefix + '@'));
  } catch {
    return [];
  }
  // 版本号粗排：取目录名里第一个 x.y.z
  const ver = (d) => {
    const m = d.slice(pkgPrefix.length + 1).match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };
  return dirs
    .sort((a, b) => {
      const va = ver(a);
      const vb = ver(b);
      return vb[0] - va[0] || vb[1] - va[1] || vb[2] - va[2];
    })
    .map((d) => path.join(PNPM, d, 'node_modules', pkgPrefix));
}

function loadFirst(envKey, pkgPrefix) {
  const tried = [];
  const cands = [];
  if (process.env[envKey]) cands.push(process.env[envKey]);
  cands.push(pkgPrefix);
  cands.push(...findInStore(pkgPrefix));
  for (const c of cands) {
    try {
      return require(c);
    } catch (e) {
      tried.push(c);
    }
  }
  throw new Error(`找不到 ${pkgPrefix}（试过：${tried.slice(0, 4).join(' · ')}）；用 ${envKey} 指路径`);
}

export function loadPw() {
  return loadFirst('DSH_BROWSER_PW', 'playwright-core');
}
export function loadWs() {
  // ws 的 module.exports 就是 WebSocket 类本身，WebSocketServer 挂在它上面（不是 default）
  const m = loadFirst('DSH_BROWSER_WS', 'ws');
  const WebSocketServer = m.WebSocketServer || m.Server;
  if (!WebSocketServer) throw new Error('ws 里没有 WebSocketServer');
  return { WebSocket: m.WebSocket || m, WebSocketServer };
}
export function loadSharp() {
  const m = loadFirst('DSH_BROWSER_SHARP', 'sharp');
  return m.default || m;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
export const now = () => Date.now();

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

let shotSeq = 0;
/** 截图落盘路径：shots/<tag>-<时间戳>-<序号>.png|jpg（重启不覆盖）。 */
export function shotPath(tag = 'shot', ext = 'png') {
  return path.join(SHOTS, `${tag}-${stamp()}-${String(++shotSeq).padStart(2, '0')}.${ext}`).replace(/\\/g, '/');
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1), 'utf8');
  return value;
}

export function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8');
}

export function sha1(buf) {
  return createHash('sha1').update(buf).digest('hex');
}

/** mm:ss */
export function mmss(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(t / 60);
  return String(m).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}

/** 把函数 + 参数变成一条可在页面里直接求值的表达式（Playwright 与 CDP 共用同一条路）。 */
export function exprOf(fn, arg) {
  return `(${fn.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`;
}
