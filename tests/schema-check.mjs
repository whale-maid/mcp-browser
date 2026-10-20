/**
 * schema-check.mjs — 用 **dsh 自己那把尺子**量我们两个 MCP 的工具 schema。
 *
 * 为什么必须单独量一次：dsh 的 MCP 客户端在挂载时会对每个 inputSchema 跑
 * `assertSupportedJsonSchema`（只认 type/oneOf/properties/required/additionalProperties/
 * items/enum/const + 注释）。**不支持的写法会让整个工具注册失败**，而且那件事只有在
 * 重启 dsh 之后才会炸——所以改完 schema 先在这儿量，别等重启。
 *
 * 跑法：node tests\schema-check.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startMcp, ok } from './rpc-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = 'C:/Users/ZhuanZ1/AppData/Local/Programs/DSH Desktop/resources/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
const { assertSupportedJsonSchema } = await import(pathToFileURL(APP).href);

const TARGETS = [
  ['browser', path.resolve(__dirname, '..', 'browser-mcp.mjs')],
  ['desk', path.resolve(__dirname, '..', '..', 'mcp-desktop', 'desktop-mcp.mjs')],
];

for (const [label, entry] of TARGETS) {
  const mcp = startMcp(entry);
  try {
    await mcp.init();
    const list = await mcp.call('tools/list', {});
    const tools = list.result?.tools || [];
    ok(tools.length > 0, `[${label}] tools/list 有工具`, `${tools.length} 个`);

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
  } catch (e) {
    ok(false, `[${label}] 检查失败`, String(e && e.message).slice(0, 300));
  } finally {
    mcp.stop();
  }
}
