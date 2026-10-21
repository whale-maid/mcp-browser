/**
 * schema-check.mjs — 用 **dsh 自己那把尺子**量浏览器的工具 schema（外加桌面那只手的对照）。
 *
 * 为什么必须单独量一次：dsh 的 MCP 客户端在挂载时会对每个 inputSchema 跑
 * `assertSupportedJsonSchema`（只认 type/oneOf/properties/required/additionalProperties/
 * items/enum/const + 注释）。**不支持的写法会让整个工具注册失败**，而且那件事只有在
 * 重启 dsh 之后才会炸——所以改完 schema 先在这儿量，别等重启。
 *
 * 2026-10-21：浏览器这半改成**直接 import**（browser-mcp.mjs 只在被 `node` 直跑时起服务器），
 * 不 spawn 子进程 ⇒ 沙箱里也量得了；桌面那只手仍走 spawn（它没有这个导出），
 * spawn 被沙箱挡住时报 SKIP 而不是 FAIL。
 *
 * 跑法：node tests\schema-check.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { startMcp } from './rpc-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = 'C:/Users/ZhuanZ1/AppData/Local/Programs/DSH Desktop/resources/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
const { assertSupportedJsonSchema } = await import(pathToFileURL(APP).href);

let pass = 0;
let fail = 0;
let skip = 0;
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
function skipped(label, why) {
  skip++;
  console.log(`SKIP ${label} :: ${why}`);
}

function checkTools(label, tools) {
  ok(tools.length > 0, `[${label}] 有工具`, `${tools.length} 个`);
  const names = tools.map((t) => t.name);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  ok(dup.length === 0, `[${label}] 工具名不重复`, dup.join(','));

  const bad = [];
  const noDesc = [];
  for (const t of tools) {
    if (!t.description || t.description.trim().length < 10) noDesc.push(t.name);
    try {
      assertSupportedJsonSchema(t.inputSchema);
    } catch (e) {
      bad.push(`${t.name}: ${e.message}`);
    }
  }
  ok(bad.length === 0, `[${label}] 每个 inputSchema 都过 dsh 的校验`, bad.slice(0, 4).join(' | ') || `${tools.length} 个全过`);
  ok(noDesc.length === 0, `[${label}] 每个工具都有像样的 description`, noDesc.join(',') || 'ok');
}

// ① 浏览器：直接 import（不 spawn）
try {
  const mod = await import(pathToFileURL(path.resolve(__dirname, '..', 'browser-mcp.mjs')).href);
  const tools = Object.entries(mod.tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema }));
  checkTools('browser', tools);
} catch (e) {
  ok(false, '[browser] 导入失败', String(e && e.message).slice(0, 300));
}

// ② 桌面：走 spawn（沙箱挡住就 SKIP）
{
  const entry = path.resolve(__dirname, '..', '..', 'mcp-desktop', 'desktop-mcp.mjs');
  let mcp = null;
  try {
    mcp = startMcp(entry);
    await mcp.init();
    const list = await mcp.call('tools/list', {});
    checkTools('desk', list.result?.tools || []);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/EPERM|spawn/i.test(msg)) {
      skipped('[desk] tools/list', '沙箱不让 spawn 子进程（EPERM）；请在主人控制台跑一次');
    } else {
      ok(false, '[desk] 检查失败', msg.slice(0, 300));
    }
  } finally {
    if (mcp) mcp.stop();
  }
}

console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail ? 1 : 0);
