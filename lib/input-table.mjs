/**
 * mcp-browser · 录入表（INI）—— 模板 ＋ 宽松解析器
 * > 更新: 2026-10-20（从 `vault.mjs` 原样搬出，给 CLI 与 TUI 共用）
 *
 * 格式：`[站点key]` 起块，块内 `字段 = 值`；整行 `#` / `;` 是注释（**值里的 `#` `=` 不截断**）；
 * 空值不覆盖库里已有字段；未知字段只告警。
 */

/** 录入表模板：全部示例都注释着，直接导入不会塞进垃圾条目；把要用的块取消注释再改。 */
export const TEMPLATE = `# dsh 凭据录入表 —— 填完保存，然后跑 import 并进凭据库（导入成功后本文件会被删掉）
#
# 规则：
#   * 整行以 # 或 ; 开头 = 注释（值里可以正常出现 #，不截断）
#   * [站点key] 起一个块，key 就是 autologin 用的那个 site
#   * 块内写  字段 = 值   （等号两侧空格随意）
#   * 留空的字段不覆盖库里已有的值
# 字段：
#   label        显示名（随便写）
#   url          登录页地址
#   user         账号 / 手机号
#   pass         密码（只写密码型站点；留空则库里保持原样）
#   mode         password | phone（phone = 手机号 + 验证码）
#   sel-user     账号输入框选择器       sel-pass   密码输入框
#   sel-code     验证码输入框选择器     sel-send   发送验证码按钮
#   sel-submit   登录按钮
#
# 填完任选其一跑：
#   node mcp-browser/vault.mjs import "<本文件路径>" --dry-run     # 先看一眼解析对不对（不写入）
#   node mcp-browser/vault.mjs import "<本文件路径>"               # 正式导入并删除本文件
#   node mcp-browser/vault.mjs import "<本文件路径>" --keep        # 导入但保留本文件（不推荐）
#
# ---- 例子一：密码型站点（把下面每行前面的 # 去掉，再改成你的站点）----
# [example-password]
# label = 示例·密码登录
# url = https://example.com/login
# user = your-account
# pass = your-password
# mode = password
# sel-user = input[name="username"]
# sel-pass = input[name="password"]
# sel-submit = button[type="submit"]
#
# ---- 例子二：手机号 + 验证码站点（mode=phone；验证码后面用 autologin 的 code 参数补）----
# [example-phone]
# label = 示例·手机号登录
# url = https://example.com/login
# user = 13800000000
# mode = phone
# sel-user = input[placeholder="手机号"]
# sel-code = input[placeholder="验证码"]
# sel-send = span.code-button
# sel-submit = button.submit
#
# ---- 例子三：小红书（2026-09-18 在真登录页实测命中的选择器，只要把手机号换成你的）----
# [xiaohongshu]
# label = 小红书
# url = https://www.xiaohongshu.com/login
# user = 13800000000
# mode = phone
# sel-user = input[name='xhs-pc-web-phone']
# sel-code = input[placeholder='输入验证码']
# sel-send = span.code-button
# sel-submit = button.submit
`;

/**
 * 解析录入表（INI 风格，宽松）：`[站点key]` 起块、块内 `字段 = 值`。
 * @param {string} text 录入表正文。
 * @returns {{ sites: Record<string, any>, warnings: string[] }}
 */
export function parseInput(text) {
  const sites = {};
  const warnings = [];
  let cur = null;
  let lineNo = 0;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    lineNo++;
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const m = /^\[(.+)\]$/.exec(line);
    if (m) {
      cur = m[1].trim();
      if (!cur) { warnings.push(`第 ${lineNo} 行站点 key 为空，忽略`); cur = null; continue; }
      if (!sites[cur]) sites[cur] = {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) { warnings.push(`第 ${lineNo} 行既不是 [块] 也不是 字段=值，已忽略：${line.slice(0, 40)}`); continue; }
    if (!cur) { warnings.push(`第 ${lineNo} 行出现在任何 [站点key] 之前，已忽略`); continue; }
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    if (!v) continue;
    const block = sites[cur];
    if (k === 'url' || k === 'login_url' || k === 'login-url') block.login_url = v;
    else if (k === 'label') block.label = v;
    else if (k === 'user' || k === 'username') block.username = v;
    else if (k === 'pass' || k === 'password') block.password = v;
    else if (k === 'mode') block.mode = v;
    else if (k === 'sel-user' || k === 'sel_user') block.selectors = { ...(block.selectors || {}), user: v };
    else if (k === 'sel-pass' || k === 'sel_pass') block.selectors = { ...(block.selectors || {}), pass: v };
    else if (k === 'sel-submit' || k === 'sel_submit') block.selectors = { ...(block.selectors || {}), submit: v };
    else if (k === 'sel-code' || k === 'sel_code') block.selectors = { ...(block.selectors || {}), code: v };
    else if (k === 'sel-send' || k === 'sel_send') block.selectors = { ...(block.selectors || {}), send_code: v };
    else warnings.push(`第 ${lineNo} 行未知字段 "${k}"，已忽略`);
  }
  return { sites, warnings };
}
