# mcp-browser — 浏览器 MCP 服务器

极简 MCP stdio 服务器：把「网页」暴露为 `mcp__browser__*` 工具，由 dsh 的
`@deepseek-ai/dsh-mcp-client` 挂载，注册在
`~/.dsh/profiles/web/cordis.patch.yml`（id: `mcp-browser`，serverName: `browser`）。

## ⭐ 2026-10-20：从「碎零件」变成「一次调用、一次回执」

以前上网是 `browse → read_image → 自己算坐标 → click → 再截图`，每一步都要自己拼。
现在默认用这五条：

| 工具 | 干什么 |
|---|---|
| `browse_open {url, backend?}` | 打开并直接回执：标题 / 正文 / **带序号的链接（L0…）与按钮（B0…）** / 视频状态 / 登录态 / 有没有人机校验 |
| `browse_read {}` | 读当前页（序号是"这次 read 的"；页面一导航就重读）；`selector` 只读某一块 |
| `browse_act {action, target, value}` | 点 / 填 / 按键 / 滚 / 悬停 / 视频控制 / 跳转 / 后退——**动作完自动回一份新回执** |
| `browse_see {}` | 截图**直接给图**（不用再 read_image），附一句说明 |
| `browse_frames {input}` | 一集压成 9 帧总览图（B 站走官方缩略图，纯 HTTP、几百毫秒） |

再加「一起逛」三条：`browse_focus`（我现在看这儿）· `browse_wait`（等人，最长 10 分钟）· `browse_say`（留句话）。
状态：`browse_session`（三个后端各能不能用）· `browse_service`（收/起中继、关鲸娘那台 Edge）·
`browse_set_backend`（切后端）。

## ⭐ 2026-10-21：回执瘦身 + 工具面 29 → 22

分身在我们那条 QQ 车道上实测后写了反馈（`qq-bridge/lane-home/outbox/2026-10-21-mcp-browser反馈.md`），
核心是「能干活，但每看一页付的代价太大」。这一轮按她的反馈改了三件事（设计/数字见
[`docs/2026-10-21-receipts-and-toolface.md`](docs/2026-10-21-receipts-and-toolface.md)）：

1. **默认回「文本回执」，不再回整页 JSON**：标题/URL 一行 + 统计一行 + 正文 **800 字** + **10 链接** +
   **8 按钮**（`json:true` 要结构化，`full:true` 要大份）。同样一页，回执从 11,164 字降到 **1,686 字**。
   被截断时**整份快照落 `.data/snaps/`**，回执里给工作区相对路径——要读全文用 `read` 看那个文件就行。
2. **工具面 29 → 22**：`click` / `click_text` / `fill_field` / `fill_and_submit` / `press_key` / `screenshot` /
   `autologin` 下线（全被新工具覆盖；`DSH_BROWSER_LEGACY=1` 可临时找回）。老名字被调用会回一句「已下线，改用 X」。
3. **登录流程重写**：协议弹窗自动识别、首页上的「登录」入口会自己点、填完回读校验；
   选择器对不上时直接报「差哪一只 + 双击 vault.cmd 怎么改」，不再是一句超时。

**不给她单独做分支版本**：一份代码、两边共用；真正的差异只有环境（各自的 browser profile、各自的截图目录，
后者用 `DSH_BROWSER_SHOTS` 指定，她的落在 `lane-home/media/browser-shots`）。

`browse` / `get_text` 两个旧名字**保留**（换成新实现的 JSON 薄别名），因为 bili-lens 的面板在用它们；
`eval_js` / `click_at` / `dl` / `http_get` / `set_headful` / `set_window` / `clear_profile` 也保留——它们是兜底。

## 三个后端（同一套工具，换的是连哪台浏览器）

| backend | 是什么 | 为什么用它 |
|---|---|---|
| `managed`（默认） | Playwright 拉起的 Edge，持久 profile `~/.dsh/browser-profile` | 干净、可无头；现在的共享 Edge 就登录着 B 站 |
| `cdp` | **正常 Edge + 调试端口 9333 + 独立 profile** `~/.dsh/browse-profile`（不是 Playwright 拉起） | 鲸娘自己的号、指纹更接近真浏览器；浏览器独立于 dsh 存活 |
| `ext` | **你平常那台浏览器**：扩展 + 本机中继 `:9334` | 淘宝这类强风控站、已有登录、滑块要你本人点 |

`ext` 需要装一次扩展（30 秒，见 [`extension/README.md`](extension/README.md)）。
原则不变：**凭据不过对话、扩展不读 cookie、只碰你交出去的那一个标签页、撞验证码就停手叫你点**。

## 布局

| 路径 | 说明 |
|---|---|
| `browser-mcp.mjs` | 服务器本体（工具表 + 三个后端） |
| `lib/pagesnap.mjs` | ⭐ 页面口径**唯一一份**：`pageSnapshot` / `pageAct`（自包含函数，Playwright 与 CDP 吃同一份源码） |
| `lib/frames.mjs` | 抽帧：B 站雪碧图（纯 HTTP）+ sharp 拼图；非 B 站走页面 seek |
| `lib/focus.mjs` | 一起逛：`.data/focus.json` / `focus.jsonl` / `notes.jsonl`（分身直接读得到） |
| `lib/util.mjs` | 依赖解析（从 pnpm store 按前缀扫最新版：playwright-core / ws / sharp）＋ 落盘小工具 |
| `ext-relay.mjs` | 本机中继（:9334）：WS 收扩展、HTTP 收命令；`/handoff` 是一键授权页 |
| `extension/` | 浏览器扩展（MV3，把 chrome.debugger 转发给中继）；**装法见它的 README** |
| `vault.cmd` → `vault-ui.mjs` | ⭐ **双击入口（2026-10-20 改成简易 TUI）**：键盘驱动的全屏凭据台 —— 两个库一张台子上管（站点登录 / 令牌），增删改查、导入录入表、生成模板、开库文件夹。`.cmd` 纯 ASCII 只做包装（`chcp 65001` ＋ 调 node） |
| `vault.mjs` | 本地凭据库 CLI（给 `browse_login` 用的站点账密，密码不进对话）；`vault-ui.mjs` 与它共用 `lib/` |
| `lib/store.mjs` · `lib/input-table.mjs` | 唯一碰盘的存取层（两库路径、原子写、权限收紧、`TOKEN_SHAPED`）＋ 录入表模板与宽松解析器 |
| `tests/` | `receipt-test.mjs` / `dom-check.mjs` / `schema-check.mjs`（沙箱里跑得动）· `smoke-browse.mjs`（managed/cdp）· `ext-e2e.mjs`（真扩展 + 临时 Edge）· `cdp-e2e.mjs`（本地靶页全链路）· `login-test.html`（不联网的假登录页） |
| `shots/` | 截图输出（时间戳 + 序号，重启不覆盖；`DSH_BROWSER_SHOTS` 可改） |

## 登录与凭据（v1.1，2026-09-18）

两件事配套：**登录态要活得下来**，**账密不要过 agent 的手**。

### 1. 持久化 profile

浏览器用 `chromium.launchPersistentContext` 启动，profile 落盘在
`~/.dsh/browser-profile`（可用环境变量 `DSH_BROWSER_PROFILE` 覆盖）。
因此 Cookie/登录态**跨浏览器重启保留**——`set_headful` / `set_window` 触发的重启不再掉登录。
扫码/人机校验只需人工过**一次**。

### 2. 本地凭据库 + 自动登录

账密存在**本机文件**里，不进对话、不进返回值、不进日志：

```
~/.dsh/secrets/sites.json          # 可用 DSH_SECRETS_FILE 覆盖；写入时自动收紧权限
```

主人用 CLI 写（**密码走隐藏输入，不落在命令行历史里**）：

```sh
# 小红书：官方只提供 扫码 / 手机号+验证码，没有密码登录 → 用 phone 模式。
# 下面四条选择器 2026-09-18 在登录页实测命中；手机号换成主人自己的。
node mcp-browser/vault.mjs set xiaohongshu \
  --label 小红书 --url https://www.xiaohongshu.com/login \
  --user <主人手机号> --mode phone \
  --sel-user "input[name='xhs-pc-web-phone']" \
  --sel-code "input[placeholder='输入验证码']" \
  --sel-send "span.code-button" \
  --sel-submit "button.submit"

# 密码型站点：省略 --pass，会提示隐藏输入
node mcp-browser/vault.mjs set weibo --url https://weibo.com/login.php --user me@example.com
```

其他命令：`path` / `list` / `show <key>`（密码显示为 `******`）/ `rm <key>`。

agent 侧两个工具：

| 工具 | 作用 |
|---|---|
| `login_sites` | 列出库里已配置站点，只报「有没有账号/密码/选择器」，**不返回账密** |
| `browse_login` | `{site, code?, submit?, see?, json?}`：打开登录页 → 清协议弹窗/点「登录」入口 → 按选择器填表 → 回读校验 → 提交；账密由服务器自己读自己填，缺选择器时直接报「差哪一只 + 怎么改」 |

`mode` 两种：`password`（填账号+密码）、`phone`（填手机号 → 点 `send_code` 取码 → 用 `browse_login({site, code})` 补验证码）。
扫码登录的站点没有 `browse_login` 可用，靠持久化 profile 扫一次即可。
（旧名 `autologin` 已下线，`DSH_BROWSER_LEGACY=1` 可临时找回。）

#### 两类凭据别混（2026-10-20 拆开）

| 库 | 放什么 | 谁写 | 谁读 |
|---|---|---|---|
| `~/.dsh/secrets/sites.json` | **站点登录**：账号 + 密码 + 填写选择器（能喂给 `browse_login` 的） | 主人用 `vault.mjs` / 录入表 | `login_sites` · `browse_login` |
| `~/.dsh/secrets/tokens.json` | **API / 上传令牌**：GitHub PAT、`sk-…` 这类 | `node tools/token-set.mjs set <key>` | `tools/vault-get.mjs`（git 的 `GIT_ASKPASS`）· `tools/gh-create-repo.mjs` · `tools/gh-api-probe.mjs` |

血例：2026-10-20 之前两串 GitHub 上传令牌被写进了登录库的**密码位**（还带着 `#login_field` / `#password` 选择器），
于是 `login_sites` 把它们当「GitHub 登录密码」列出来，`browse_login github` 会把 token 往登录表单里填。
现已**机器拦**：`vault.mjs set` / `import` 见到令牌样子的值（`ghp_` / `github_pat_` / `sk-` / `glpat-` / `xox?-` / `AKIA…`）
直接**拒绝写入**并指向 `token-set.mjs`。两个库互不复制、也不互相回落 —— 一个键在哪个库，取决于它是哪一类。

**注意**：改完本目录的服务器代码后必须**重启一次 dsh web**，否则 MCP 子进程还是旧代码、看不到新工具。

### 3. 简单录入表：填个文件就能加站点（2026-09-24 增）

不想在终端里敲一长串参数时，用「录入表」——一个纯文本文件，填完一条命令并进库：

```sh
node mcp-browser/vault.mjs template                      # 写出模板（默认放库旁边：~/.dsh/secrets/sites.input.ini）
notepad "C:\Users\ZhuanZ1\.dsh\secrets\sites.input.ini"  # 打开填：把要用的块取消注释、改成自己的站点与账密
node mcp-browser/vault.mjs import "<该文件>" --dry-run    # 先看一眼解析对不对（不写入）
node mcp-browser/vault.mjs import "<该文件>"              # 正式导入（成功后自动删表）
```

- 格式：`[站点key]` 起块，块内 `字段 = 值`；整行 `#` / `;` 是注释，**值里可以正常写 `#` 和 `=`**（不截断）；留空的字段不覆盖库里已有的值。
- 字段：`label` / `url` / `user` / `pass` / `mode` / `sel-user` / `sel-pass` / `sel-submit` / `sel-code` / `sel-send`。
- **导入成功后录入表自动删除**——账密只留在 `sites.json` 一处（加 `--keep` 可保留，但那意味着明文账密存在两处）。
- 模板里的示例全部是注释状态，**没改就导入会被拦下**（不会塞进垃圾条目）。
- 也可以把这活交给 agent：填好表说一声，它跑 `import`——输出只报「有没有账号/密码/选择器」，不打印账密，导入完文件即消失。

### 4. 自测（2026-09-24 实测通过）

不想用真站点验证时，用靶页 `tests/login-test.html` + 一条**假账密**记录走完整链路：

```sh
# 1) 写自测记录（假账密；必须是真库路径——MCP 子进程只认 VAULT_FILE）
node mcp-browser/vault.mjs set _selftest --label 自测靶页 \
  --url "file:///D:/deepseek-harness/work%20space/mcp-browser/tests/login-test.html" \
  --user demo --pass demo123 \
  --sel-user "#username" --sel-pass "#password" --sel-submit "#submit-btn"

# 2) 调工具 browse_login { "site": "_selftest" }
# 3) 清理
node mcp-browser/vault.mjs rm _selftest
```

实测：`filled: ["user","pass"]`、`submitted: true`、标题变「已登录（自测靶页）」、正文含「登录成功：欢迎 demo」，**返回值里没有密码**。
CLI 半身另有影子库离线验法：把 `DSH_SECRETS_FILE` 指到临时目录再跑 `path/set/list/show/rm`。

## 注意事项

- 搬迁后必须**重启一次 dsh web**（加载新 `cordis.patch.yml` 路径与新的 `OUT_DIR`）；
  重启前若浏览器 MCP 断线重连，会按旧路径 `work space/browser-mcp.mjs` 查找而失败。
- 依赖（运行时解析）：`D:/deepseek-harness/node_modules/.pnpm/playwright-core@1.61.1/...`、
  系统 Edge。均不在本目录内。
- 旧探测脚本与 RikkaHub 搜索服务脚本已归档到 `../_archive/rikka/`。

## 网络通道差异（2026-09-10 实测，很关键）

同一台机器上，本 MCP 的**两类工具走的是不同网络栈**——这决定了能不能访问被 hosts 劫持的站点（如 GitHub）：

| 工具 | 走谁的网络栈 | 受限情况 |
|---|---|---|
| `browse_open` / `browse_read` / `browse_act` / `browse_see` / `browse_login` / `eval_js`（旧名 `browse` / `get_text` 仍在） | **Chromium（系统 Edge）** | 走宿主正常网络 → **能打开 `github.com`**（`raw.githubusercontent.com` 仍被 hosts 挡） |
| `dl` / `http_get` | **Node（= dsh 进程）** | 与 dsh 同级受限 → **被 hosts 挡死**（GitHub 报 `fetch failed`），尽管名字看着像浏览器 |

要下载 GitHub 上的文件，别用 `dl`：改用 Chromium 侧 `browse_open` 打开 **jsDelivr CDN** 地址
（`https://cdn.jsdelivr.net/gh/<owner>/<repo>@<branch>/<path>`），或用宿主页 `../tools/fetch-file.html?u=<CDN 地址>` 把文本取出来。
完整结论与排查命令见 `../tools/AGENTS.md` 第七节「网络通道与 GitHub 取用」。

## 实测边界（2026-09-18）

本机网络下各站点可达性（决定素材从哪来）：

| 站点 | 结果 |
|---|---|
| 小红书 | 站可达，但**搜索需登录**（用持久化 profile 登一次即可） |
| 花瓣 huaban | 腾讯云 EdgeOne 人机验证，验证码在跨域 iframe 内，脚本点不进去 |
| 微博 m.weibo.cn | 可达；图片搜索接口 `containerid=100103type=2&q=<kw>` 返回 JSON |
| Pinterest / Instagram / i.pinimg.com | **网络不可达**（直连超时） |
| WEAR(403) / ZOZO | 不可用 |
| 得物 / 堆糖 / 抖音 / Vogue | 首页可达，未深入验证 |
