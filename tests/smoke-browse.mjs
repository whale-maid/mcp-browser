/**
 * smoke-browse.mjs — 端到端自测：高层 browse 工具（read / act / see / frames / 一起逛 / 后端口径）。
 *
 * 跑法：node tests\smoke-browse.mjs            # 只测 managed（会开一个可见 Edge 窗口）
 *       node tests\smoke-browse.mjs --all      # 连 cdp 后端一起测（会另起一台正常 Edge）
 *       node tests\smoke-browse.mjs --url <U>  # 换个靶页（默认 B 站首页）
 *
 * ⚠ 它跟 dsh 用的是同一个服务端进程代码，但**不是** dsh 里的工具（那要重启 dsh web）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcp, ok } from './rpc-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(__dirname, '..', 'browser-mcp.mjs');
const argv = process.argv.slice(2);
const all = argv.includes('--all');
const urlArg = argv.indexOf('--url') >= 0 ? argv[argv.indexOf('--url') + 1] : '';

const TARGET = urlArg || 'https://www.bilibili.com/';
const BV = 'BV1GJ411x7h7'; // 一个稳定的老视频（雪花屏那个），只用来测缩略图路线

const mcp = startMcp(ENTRY);
const t0 = Date.now();

try {
  await mcp.init();
  const list = await mcp.call('tools/list', {});
  const names = (list.result?.tools || []).map((t) => t.name);
  ok(names.includes('browse_open') && names.includes('browse_read') && names.includes('browse_act'), 'tools/list 里有高层工具', names.slice(0, 6).join(','));
  ok(names.includes('browse_see') && names.includes('browse_frames'), 'tools/list 里有 see / frames');
  ok(names.includes('browse_focus') && names.includes('browse_wait'), 'tools/list 里有一起逛（focus / wait）');
  ok(names.includes('browse') && names.includes('eval_js'), '程序接口 browse / 兜底 eval_js 保留');
  ok(!names.includes('screenshot') && !names.includes('click_text'), '旧六件已下线（不占注入）', `${names.length} 件`);

  // ① open：默认回文本回执（省上下文），json:true 才回结构化
  const openedText = await mcp.tool('browse_open', { url: TARGET });
  ok(!openedText.isError && openedText.json === null, 'browse_open 默认回文本回执（不是 JSON）', String(openedText.text || '').split('\n')[0]?.slice(0, 70));
  ok((openedText.text || '').length < 8000, '默认回执有上限（不整页搬回来）', `${(openedText.text || '').length} 字`);

  const opened = await mcp.tool('browse_open', { url: TARGET, json: true });
  ok(!opened.isError, 'browse_open 成功', opened.isError ? opened.text.slice(0, 200) : opened.json?.page?.title);
  const page = opened.json?.page || {};
  ok(!!page.url, 'open 回执里有 url', String(page.url).slice(0, 90));
  ok(typeof page.digest === 'string' && page.digest.length > 10, 'open 回执里有 digest', page.digest?.split('\n')[1]);
  ok(Array.isArray(page.links) && page.links.length > 0, 'open 回执里有带序号的链接', `${page.links?.length || 0}/${page.linksAvail || 0}`);
  ok(typeof page.text === 'string' && page.text.length > 0, 'open 回执里有正文', `${page.textTotal} 字`);
  ok(page.links.length <= 10 && (page.text || '').length <= 800, '默认上限：10 链接 / 800 字', `${page.links?.length} / ${page.text?.length}`);

  // ② read
  const read = await mcp.tool('browse_read', { maxChars: 1200, links: 12, buttons: 10, json: true });
  const r2 = read.json || {};
  ok(!read.isError && Array.isArray(r2.buttons), 'browse_read 成功', `${r2.links?.length} 链接 / ${r2.buttons?.length} 按钮`);

  // ③ act：按序号点一个链接（点完必须回新回执）
  if (Array.isArray(r2.links) && r2.links.length > 0) {
    const target = r2.links.find((l) => !/^(javascript|#)/i.test(l.href || '')) || r2.links[0];
    const act = await mcp.tool('browse_act', { action: 'click', target: 'L' + target.i, json: true }, 120000);
    const a = act.json || {};
    ok(!act.isError, `browse_act click L${target.i} 成功`, act.isError ? act.text.slice(0, 200) : a.page?.url);
    ok(!!a.page && typeof a.page.digest === 'string', 'act 自动回了新回执（不用再补 read）', a.page?.digest?.split('\n')[0]?.slice(0, 60));
    const actText = await mcp.tool('browse_act', { action: 'scroll', value: 300 }, 60000);
    ok(!actText.isError && actText.json === null && /^scroll/m.test(actText.text || ''), 'act 默认回文本回执（首行是动作）', String(actText.text || '').split('\n')[0]?.slice(0, 60));
  } else {
    ok(false, 'browse_act：页面上没拿到可点的链接');
  }

  // ④ see：必须回图（image 块）
  const see = await mcp.tool('browse_see', {});
  ok(!see.isError && see.images.length === 1, 'browse_see 回了 1 张图', `${(see.json?.bytes / 1024 || 0).toFixed(0)} KB · ${see.json?.screenshot || ''}`);
  ok(!!see.json?.note, 'browse_see 有一句说明', String(see.json?.note).slice(0, 80));

  // ⑤ 一起逛：广播 + 留言 + 等人（自己等自己不算事件 ⇒ 应该超时返回"没人动"）
  const focus = await mcp.tool('browse_focus', { who: 'selftest', note: 'selftest 广播' });
  ok(!focus.isError && !!focus.json?.focus?.url, 'browse_focus 广播成功', focus.json?.focus?.title || '');
  const said = await mcp.tool('browse_say', { who: 'selftest', text: '自测留一句' });
  ok(!said.isError && !!said.json?.note?.at, 'browse_say 留话成功');
  const waited = await mcp.tool('browse_wait', { timeoutSec: 3, who: 'selftest' }, 60000);
  ok(!waited.isError && waited.json?.event === 'timeout', 'browse_wait 到点返回"没人动"', waited.json?.event);

  // ⑥ 抽帧（雪碧图路线，纯 HTTP）
  const frames = await mcp.tool('browse_frames', { input: BV, count: 9, cols: 3 }, 180000);
  if (frames.isError) {
    ok(false, 'browse_frames 失败', frames.text.slice(0, 240));
  } else {
    ok(frames.images.length === 1, 'browse_frames 回了一张总览图', `${frames.json?.source} · ${(frames.json?.frames || []).length} 帧 · ${frames.json?.file || ''}`);
  }

  // ⑦ session / 后端盘点
  const sess = await mcp.tool('browse_session', {}, 120000);
  const s = sess.json || {};
  ok(!!s.backends?.managed, 'browse_session 报出三个后端', Object.keys(s.backends || {}).join(','));
  ok(!!s.focus, 'browse_session 带共用焦点');

  // ⑧ cdp 后端（另起一台正常 Edge + 独立 profile）
  if (all) {
    const cdp = await mcp.tool('browse_open', { url: 'https://www.bilibili.com/', backend: 'cdp' }, 180000);
    if (cdp.isError) ok(false, 'cdp 后端打开失败', cdp.text.slice(0, 240));
    else {
      ok(!!cdp.json?.page?.url, 'cdp 后端可用（正常 Edge + 独立 profile）', cdp.json?.page?.title);
      const cdpSee = await mcp.tool('browse_see', {}, 120000);
      ok(!cdpSee.isError && cdpSee.images.length === 1, 'cdp 后端能截图', `${(cdpSee.json?.bytes / 1024 || 0).toFixed(0)} KB`);
      await mcp.tool('browse_set_backend', { backend: 'managed' });
    }
  }

  // ⑨ ext 后端：没装扩展时必须给**能照着做**的错，而不是崩
  const ext = await mcp.tool('browse_open', { url: 'https://www.bilibili.com/', backend: 'ext' }, 60000);
  const extMsg = ext.text || '';
  ok(ext.isError ? /扩展|中继/.test(extMsg) : true, 'ext 后端未就绪时给可读提示', extMsg.slice(0, 120).replace(/\n/g, ' '));
  await mcp.tool('browse_set_backend', { backend: 'managed' });
} catch (e) {
  ok(false, '自测异常中断', String(e && e.message));
  const err = mcp.stderr.join('').trim();
  if (err) console.log('--- stderr ---\n' + err.slice(0, 3000));
} finally {
  const svc = await mcp.tool('browse_service', { action: 'close-cdp' }, 30000).catch(() => null);
  console.log('\n耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' + (svc ? ' · cdp: ' + JSON.stringify(svc.json?.note || '') : ''));
  mcp.stop();
}
