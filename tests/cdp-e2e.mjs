/**
 * cdp-e2e.mjs — 用**真浏览器**跑一遍高层工具，但**不 spawn MCP 子进程**。
 *
 * 为什么要有这一份（2026-10-21）：
 *  ① 沙箱里 `spawn`（管道 stdio）会 EPERM ⇒ 原来的 smoke-browse 只有在主人控制台跑得动；
 *  ② 但 `cdp` 后端连的是**已经开着调试端口的正常 Edge**（WebSocket，不是管道）⇒
 *     把 browser-mcp.mjs 直接 import 进来，在**同一个进程**里调工具，就能在沙箱里验真页面。
 *  ③ 验的是这轮改动的核心：回执瘦身 / 序号动作 / 登录流程（含失败诊断）/ 截图。
 *
 * 跑法：node tests\cdp-e2e.mjs
 * ⚠ 会在桌面弹一台临时 Edge（独立 profile + 端口 9339），跑完自己关掉；不动主人正在用的浏览器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURE = 'file:///' + path.join(ROOT, 'tests', 'login-test.html').replace(/\\/g, '/').replace(/ /g, '%20');
const TMP = path.join(os.tmpdir(), 'mcp-browser-cdp-e2e-' + Date.now());
const PORT = Number(process.env.DSH_E2E_CDP_PORT || 9339);

// 环境先定，再 import（模块在 import 时读这些）
process.env.DSH_BROWSER_PROFILE = path.join(TMP, 'managed-profile');
process.env.DSH_BROWSE_PROFILE = path.join(TMP, 'cdp-profile');
process.env.DSH_BROWSE_CDP_PORT = String(PORT);
process.env.DSH_BROWSER_SHOTS = path.join(TMP, 'shots');
process.env.DSH_BROWSER_DATA = path.join(TMP, 'data');
process.env.DSH_BROWSER_SNAPS = path.join(TMP, 'data', 'snaps');
process.env.DSH_SECRETS_FILE = path.join(TMP, 'sites.json');
process.env.DSH_RELAY_PORT = String(PORT + 1);

fs.mkdirSync(TMP, { recursive: true });
fs.writeFileSync(
  process.env.DSH_SECRETS_FILE,
  JSON.stringify(
    {
      _selftest: {
        label: '自测靶页',
        mode: 'password',
        login_url: FIXTURE,
        username: 'demo',
        password: 'demo123',
        selectors: { user: '#username', pass: '#password', submit: '#submit-btn' },
      },
      _broken: {
        label: '选择器故意写错',
        mode: 'password',
        login_url: FIXTURE,
        username: 'demo',
        password: 'demo123',
        selectors: { user: '#nope-user', pass: '#nope-pass', submit: '#nope-submit' },
      },
    },
    null,
    1,
  ),
);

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

const textOf = (out) => (out?.__mcpContent || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const jsonIn = (out) => {
  try {
    return JSON.parse(textOf(out));
  } catch {
    return null;
  }
};
const imagesIn = (out) => (out?.__mcpContent || []).filter((b) => b.type === 'image');

const { tools } = await import('../browser-mcp.mjs');

try {
  // ① 打开（cdp 后端会自己起一台正常 Edge：独立 profile + :port）
  const opened = await tools.browse_open.run({ url: FIXTURE, backend: 'cdp', json: true });
  const page = jsonIn(opened)?.page || {};
  ok(!!page.url && /login-test\.html$/.test(page.url), 'cdp 后端打开本地靶页', String(page.url).slice(-60));
  ok(String(page.title).includes('自测靶页'), '读到标题', page.title);
  ok(Array.isArray(page.inputs) && page.inputs.length === 2, '读到两个输入框', JSON.stringify((page.inputs || []).map((i) => i.placeholder)));
  ok((page.links || []).every((l) => typeof l.i === 'number'), '链接带序号');

  // ② 默认文本回执：省、有上限、带序号
  const openedText = textOf(await tools.browse_open.run({ url: FIXTURE, backend: 'cdp' }));
  ok(openedText.startsWith('登录（自测靶页）'), '默认回执首行是「标题 — URL」', openedText.split('\n')[0]);
  ok(/正文 \d+ 字/.test(openedText), '回执带正文统计', (openedText.match(/正文 [^\n]*/) || [''])[0]);
  ok(/^I0 /m.test(openedText) && /^B0 /m.test(openedText), '回执带输入框与按钮的序号行');

  // ③ selector 只读一块
  const readSel = await tools.browse_read.run({ selector: '#result', json: true });
  const rsel = jsonIn(readSel) || {};
  ok(String(rsel.text || '').includes('等待提交'), 'selector 只读目标区块', String(rsel.text || '').slice(0, 40));
  ok((rsel.links || []).length === 0, 'selector 模式下区域外的链接不再列出');
  const missSel = await tools.browse_read.run({ selector: '#no-such-node' });
  ok(String(textOf(missSel)).includes('selector 没命中'), 'selector 没命中会提示（不静默给整页）');

  // ④ 按序号填表 + 动作回执
  const filled = await tools.browse_act.run({ action: 'fill', target: 'I0', value: 'demo', receipt: false, json: true });
  ok(jsonIn(filled)?.ok === true, 'browse_act fill I0 成功');
  const typed = await tools.browse_act.run({ action: 'click', target: 'css:#submit-btn', json: true });
  const tpage = jsonIn(typed)?.page || {};
  ok(String(tpage.text || '').includes('登录失败'), '点了提交但密码空 ⇒ 页面给失败（动作回执带新页面）');

  // ⑤ 截图：直接给图
  const see = await tools.browse_see.run({});
  const seeJson = JSON.parse((see.__mcpContent || []).find((b) => b.type === 'text').text);
  ok(imagesIn(see).length === 1, 'browse_see 回了一张图');
  ok(fs.existsSync(seeJson.screenshot), '截图真落盘（SHOTS 指到临时目录）', seeJson.screenshot);

  // ⑥ 登录流程（假账密 + 本地靶页）
  const logged = await tools.browse_login.run({ site: '_selftest', json: true });
  const lj = jsonIn(logged) || {};
  ok(lj.submitted === true, '登录：提交了');
  ok(Array.isArray(lj.filled) && lj.filled.includes('user') && lj.filled.includes('pass'), '登录：账号密码都填进去了', JSON.stringify(lj.filled));
  ok(String(lj.page?.text || '').includes('登录成功'), '登录：页面回到「登录成功」', String(lj.page?.text || '').slice(0, 40));
  ok(String(lj.note || '').includes('已提交'), '登录：回执有结果说明', lj.note);

  // ⑦ 登录失败：选择器不在页面上 ⇒ 明确说差哪一只 + 怎么改（不是一句超时）
  let diag = '';
  try {
    await tools.browse_login.run({ site: '_broken', json: true });
    ok(false, '错误选择器应当报错');
  } catch (e) {
    diag = String((e && e.message) || e);
    ok(diag.includes('登录没走通') && diag.includes('#nope-user'), '登录失败给「差哪一只」诊断', diag.split('\n')[0].slice(0, 80));
    ok(diag.includes('login_url') && diag.includes('vault.cmd'), '登录失败给「怎么改」的下一步', diag.split('\n').slice(-1)[0]);
  }

  // ⑧ 旧工具已下线：直接调 tools 层不存在（协议层会回可读提示，见 RETIRED）
  ok(!tools.screenshot && !tools.click_text, '旧六件不在默认工具表里');
} catch (e) {
  ok(false, '自测异常中断', String((e && e.stack) || e).slice(0, 600));
} finally {
  try {
    const closed = await tools.browse_service.run({ action: 'close-cdp' });
    console.log('关闭 cdp:', JSON.stringify(closed).slice(0, 160));
  } catch (e) {
    console.log('关闭 cdp 失败（手动收一下 :' + PORT + '）:', String(e && e.message));
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
