# mcp-browser · 架构

> 状态: current ｜ 更新: 2026-10-21
> 本文档写当前的真实结构。与代码不一致时以代码为准并回写本文档。

## 1. 定位与目标

mcp-browser 是一个极简 MCP stdio 服务器，把 Edge（playwright-core）暴露为 `mcp__browser__*` 工具，由 dsh 的 `@deepseek-ai/dsh-mcp-client` 挂载，注册在 `~/.dsh/profiles/web/cordis.patch.yml`（id: `mcp-browser`，serverName: `browser`）。

服务器本体为单一文件 `browser-mcp.mjs`，通过 stdio transport 与 MCP 客户端通信，使用 JSON-RPC 2.0 协议（protocolVersion: `2024-11-05`，serverInfo.version `1.1.0`）。

v1.1（2026-09-18）加了两件事：**持久化 browser profile**（登录态跨重启保留）与**本地凭据库 + 自动登录**（账密不过 agent 的手）。

## 2. 目录与模块边界

| 模块 | 路径 | 职责 | 不负责 |
|---|---|---|---|
| 服务器本体 | `browser-mcp.mjs` | MCP stdio 服务器；浏览器生命周期（persistent context / page）；注册并分发工具；readline 解析 stdin 的 JSON-RPC 消息。**被 `import` 时只导出 `tools`、不起服务器**（`startServer()` 由直跑触发） | dsh 侧的 MCP 客户端挂载逻辑 |
| 页面口径 | `lib/pagesnap.mjs` | `pageSnapshot` / `pageAct` / `pageProbe` / `pageDismiss` —— **自包含函数**（`fn.toString()` 后同时喂 Playwright 与 CDP），三个后端共用一份 | 不决定"给模型看多少"（那是回执层） |
| 回执口径 | `lib/receipt.mjs` | 把快照裁成**文本回执**或 JSON；截断时整份落 `.data/snaps/`；人机校验页收缩；站点提示；同源链接省 origin | 不读页面、不做动作 |
| 凭据库 CLI | `vault.mjs` | 本机终端里增删查本地凭据库（`path`/`list`/`set`/`show`/`rm`）；**录入表通道**（`template` 出模板 / `import` 并库并默认删表，解析器 `parseInput`）；密码走隐藏输入；写入后收紧文件权限 | 不发起登录、不接触浏览器 |
| 存取层（唯一碰盘） | `lib/store.mjs` · `lib/input-table.mjs` | 两库路径（`sites.json` / `tokens.json`）、原子写 ＋ 权限收紧、`TOKEN_SHAPED` 判据；录入表模板与宽松解析器 | 不打印任何值、不写日志 |
| 录入台（双击入口） | `vault.cmd` → `vault-ui.mjs` | 简易 TUI（零依赖、raw stdin ＋ ANSI）：两库一张台子（站点登录 / 令牌），↑↓ 选、Enter 编辑/保存、`n` 新建、`d` 删除、`i` 导入、`g` 模板、`o` 开库文件夹；密码只显示星号；非 TTY 拒跑并退 2；自检 `--selftest` | 不含业务判断；CLI 半身仍是 `vault.mjs` |
| 自测靶页 | `tests/login-test.html` | 不联网的假登录页（账号框 / 密码框 / 提交按钮 / 结果区），给 `autologin` 做端到端回归 | 不参与运行时，服务器不加载它 |
| 截图输出目录 | `shots/` | 工具截图输出（`OUT_DIR`）；编号按进程内序，重启后从 `mcp-001` 重计 | 截图的清理或轮转 |
| 持久化 profile | `~/.dsh/browser-profile`（`DSH_BROWSER_PROFILE` 可覆盖） | 存放 Cookie/登录态，跨浏览器重启保留 | 不存放账密 |
| 本地登录凭据库 | `~/.dsh/secrets/sites.json`（`DSH_SECRETS_FILE` 可覆盖） | **只放站点登录**：登录页地址、填表选择器、账号、密码（`login_sites` / `autologin` 用） | 不放 API/上传令牌；不参与版本控制；不进对话/返回值/日志 |
| API / 上传令牌库 | `~/.dsh/secrets/tokens.json`（`DSH_TOKENS_FILE` 可覆盖） | `tools/token-set.mjs` 写；`tools/vault-get.mjs`（git 的 `GIT_ASKPASS`）与 `tools/gh-create-repo.mjs` / `gh-api-probe.mjs` 读 | 与登录库**互不复制、互不回落**；不进 mcp-browser 的 `login_sites` |
| 依赖（运行时解析） | `D:/deepseek-harness/node_modules/.pnpm/playwright-core@1.61.1/...` | 浏览器驱动 | — |
| 系统 Edge | `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe` | 浏览器可执行文件 | — |

## 3. 数据与控制流

```
┌──────────────────────────────┐       stdio (JSON-RPC 2.0)        ┌─────────────────────────────────┐
│  dsh (@deepseek-ai/          │ ────────────────────────────────► │  browser-mcp.mjs                │
│  dsh-mcp-client)              │  stdin: initialize/tools/list/   │  readline 解析 → 方法分发        │
│  cordis.patch.yml 注册        │         tools/call/ping           │                                 │
│  id: mcp-browser              │ ◄──────────────────────────────── │  stdout: JSON-RPC result        │
│  serverName: browser          │                                   │                                 │
└──────────────────────────────┘                                   └──────────┬──────────────────────┘
                                                                              │
                                                     ensurePage() / relaunch()│
                                                                              ▼
                                                                   ┌─────────────────────────────────┐
                                                                   │  playwright-core (chromium)      │
                                                                   │  launchPersistentContext         │
                                                                   │  → Edge (executablePath)         │
                                                                   │  profile: ~/.dsh/browser-profile │
                                                                   │  headful 默认 true；单 page 模式   │
                                                                   └─────────────────────────────────┘
                                                                              ▲
                                                         readVault()          │
                                                                   ┌──────────┴──────────────────────┐
                                                                   │ ~/.dsh/secrets/sites.json        │
                                                                   │ ← 主人用 vault.mjs 在本机终端写入  │
                                                                   └─────────────────────────────────┘
```

控制流（来自 `browser-mcp.mjs`）：

1. **stdin 读取**：`readline` 逐行解析 JSON-RPC 消息。
2. **方法分发**：`initialize`（返回协议版本与能力）、`notifications/*`（无响应）、`ping`、`tools/list`（枚举 `tools` 对象）、`tools/call`（按 name 查表执行 `tool.run()`）。
3. **浏览器生命周期**：`ensurePage()` 惰性启动 `launchPersistentContext(PROFILE_DIR, …)`（headful 时用 `--window-size` / `--window-position`，headless 时给 1440×900 视口），复用 profile 中已有页面或新建；`relaunch()` 关闭 context 并置空（**profile 目录保留**，故登录态不丢）；stdin 关闭时关闭 context 并 `process.exit(0)`。
4. **凭据读取**：`readVault()` 读 `VAULT_FILE`，文件缺失或损坏一律返回空对象、不抛错；`publicSite()` 把站点配置投影成「有没有账号/密码/选择器」的对外视图，**不返回账密字段**。
5. **截图**：`shot()` 自增进程内序号，写入 `OUT_DIR/mcp-NNN.png`。
6. **结果封装**：`textResult()` 将返回值 JSON 序列化为 `content[0].text`；`errResult()` 把异常消息封装为 `isError: true`。

## 4. 工具清单

> 2026-10-21：**默认 22 件**（29 → 22）。旧六件 `click` / `click_text` / `fill_field` / `fill_and_submit` /
> `press_key` / `screenshot` 与旧名 `autologin` 下线（`DSH_BROWSER_LEGACY=1` 可临时找回；被调用时回「改用 X」）。

| 工具 | 走谁的网络栈 | 说明 |
|---|---|---|
| `browse_open` / `browse_read` / `browse_act` | Chromium | 高层三件套：打开 / 读 / 动作；默认回**文本回执**，`json:true` 结构化，`full:true` 大份 |
| `browse_see` / `browse_frames` | Chromium | 截图直接给图；一集抽帧成联系表 |
| `browse_focus` / `browse_wait` / `browse_say` | — | 一起逛：广播焦点 / 等人 / 留话（文件 `.data/focus.json`） |
| `browse_session` / `browse_service` / `browse_set_backend` | — | 三后端状态 / 起收中继与 cdp / 切后端 |
| `login_sites` / `browse_login` | — / Chromium | 列凭据库站点（只报「有没有」）/ 登录（清协议弹窗 → 登录入口 → 填 → 回读 → 提交，失败给诊断） |
| `browse` / `get_text` | Chromium | **程序接口**（JSON 薄别名，bili-lens 在用）；模型用 `browse_open` / `browse_read` |
| `click_at` | Chromium | **按视口坐标点击**（真 CDP 鼠标：分步移动 + down/up + 微抖动）。用于画在图片/canvas 里的目标（点选验证码） |
| `eval_js` | Chromium | 页面上下文执行 JS（兜底） |
| `dl` / `http_get` | Node | 直连下载/取文本（受 hosts 限制） |
| `set_headful` / `set_window` | — | 切换可见性/窗口尺寸（重开 context，登录态不受影响） |
| `clear_profile` | — | `{confirm:true}` 清空持久化 profile（等于全站登出） |

## 5. 扩展点

| 扩展点 | 接入方式 | 约束 |
|---|---|---|
| 新增工具 | 在 `tools` 对象中添加 `{ description, inputSchema, async run(args) }`；`tools/list` 自动枚举 | inputSchema 必须为合法 JSON Schema（type: object）；返回值走 `textResult()`，要带图就返回 `{ __mcpContent }`；**下线**要登记进 `RETIRED` |
| 新增页面能力 | 往 `lib/pagesnap.mjs` 加**自包含函数**（不 import / 不用闭包），再在工具里 `exprOf(fn, arg)` | 三个后端吃同一份源码，⛔ 别在工具里另写 DOM 逻辑 |
| 新增可自动登录站点 | 用 `vault.mjs set <key>` 写一条：`login_url` + `selectors`（`user`/`pass`/`submit`/`code`/`send_code`）+ `mode`；无需改服务器代码 | 选择器必须能在该站登录页命中；账密只写本地文件 |
| dsh 侧挂载配置 | `~/.dsh/profiles/web/cordis.patch.yml` 中 `id: mcp-browser`、`serverName: browser` | 改动本目录代码后必须重启 dsh web |

## 6. 关键约束

- **单页模式**：全局 `context` 与 `page` 各持一个实例；多工具调用共享同一页面。
- **回执分层**：`readPage` 一次拿全（正文到 40k / 链接 80 / 按钮 40），`lib/receipt.mjs` 裁成
  默认 800 字 / 10 链接 / 8 按钮的文本回执；`json:true` 结构化、`full:true` 大份；
  被裁掉时整份快照落 `.data/snaps/`（只留最近 300 份，运行产物）。
- **凭据不外泄**：`login_sites` / `browse_login` 的返回值、错误消息、日志中一律不含账号密码；`vault.mjs show` 把密码显示为 `******`。库文件写入后以 0600（Windows 用 `icacls` 断继承、只授当前用户）保护，失败不阻塞但会少一层保护。
- **登录态存续**：登录态只在持久化 profile 里，`clear_profile` 会清空它；`set_headful` / `set_window` 重开 context 不会。
- **人机校验不可代过**：扫码、图形/滑块验证码落在跨域 iframe 内，脚本点不进去；`browse_login` 遇到这类页面只是把状态回报给人，由主人在可见窗口完成。
- **截图编号进程内序**：`shotSeq` 从 0 自增，重启后可能与既有文件同名覆盖（多进程用 `DSH_BROWSER_SHOTS` 分开落点）。
- **依赖与路径硬编码**：playwright-core 路径、Edge 路径为硬编码；profile / 凭据库 / 截图 / 快照 / 数据目录支持环境变量覆盖。
- **默认 headful**：`headful` 默认 `true`，默认 1280×800 @(40,40)。
- **错误处理**：未知工具或 `run` 抛异常返回 `isError: true`（已下线工具会附新用法）；stdin 的 JSON 解析失败静默忽略。

## 7. 已知限制

- **无 package.json / lockfile**：依赖在运行时从外部路径解析。
- **无并发保护**：`readline` 的 `line` 回调未做请求串行化；客户端在上一条 `tools/call` 未返回前发下一条时，响应顺序可能错乱。
- **凭据库为明文 JSON**：靠文件权限与「不过对话」控制暴露面，未做加密；若需更强保护应改为接系统凭据管理器。
- **`phone` 模式依赖站点选择器**：验证码框/发送按钮的 DOM 一变，`browse_login` 就会打偏，需要更新库里的选择器。
- **快照只留 300 份**：`.data/snaps/` 是运行产物，按文件名（时间戳）滚动清；需要长期留的页面请另存。

## 8. 自测与验证状态

**沙箱里跑得动的三条（2026-10-21 新增/改造）**：

```powershell
node tests\receipt-test.mjs   # 53 项：回执截断/落盘/json/挑战页/提示/工具面/legacy/schema
node tests\dom-check.mjs      # 34 项：happy-dom 里跑 pageSnapshot/pageAct/pageProbe/pageDismiss
node tests\schema-check.mjs   # dsh 自己的 schema 尺子（浏览器这半直接 import，不 spawn；desk 被挡则 SKIP）
```

**真浏览器（必须在主人控制台跑）**：`smoke-browse.mjs`（managed/cdp）· `ext-e2e.mjs`（真扩展）·
`cdp-e2e.mjs`（本地靶页：回执 / 序号动作 / 登录 / 失败诊断 / 截图）。
⚠ 沙箱里起不了浏览器（Edge 以低完整性级别启动、打不开 profile 与调试端口），这不是代码坏了。

**端到端登录（2026-09-24 实测通过，2026-10-21 改用 `browse_login`）**：不必用真站点——靶页 `tests/login-test.html` +
一条**假账密**记录即可走完整链路。

```powershell
# 1) 写一条自测记录（假账密）。必须是真库路径：MCP 子进程只认 VAULT_FILE，不吃临时环境变量
node mcp-browser\vault.mjs set _selftest --label 自测靶页 `
  --url "file:///D:/deepseek-harness/work%20space/mcp-browser/tests/login-test.html" `
  --user demo --pass demo123 `
  --sel-user "#username" --sel-pass "#password" --sel-submit "#submit-btn"

# 2) 让 MCP 真跑一次：调用工具 browse_login { "site": "_selftest" }

# 3) 清理：删记录；若库文件原本就不存在，连文件一并删掉以恢复原状
node mcp-browser\vault.mjs rm _selftest
```

- 实测返回：`filled: ["user","pass"]`、`submitted: true`、页面正文含「登录成功：欢迎 demo」；**返回值里没有任何密码**（页面只回报「已收到 7 位」）。
- CLI 半身已在**影子库**离线验过（`DSH_SECRETS_FILE` 指向临时目录）：`path` / `set` / `list` / `show`（密码打码）/ `rm` 全通，落盘权限 0600 + `icacls` 断继承只授当前用户。
- 加真站点仍不需要改代码：`vault.mjs set <key>` 写 `login_url` + 选择器即可。
- **录入表（2026-09-24 增，已自测）**：`vault.mjs template` 在库旁写出 `sites.input.ini`（示例全为注释态，直接 import 会被拦下），主人填好后 `vault.mjs import <表> [--dry-run] [--keep]` 并库；成功默认删表（账密只留库一份）。解析规则：`[key]` 起块、`字段 = 值`、整行 `#`/`;` 为注释且**不截断值内的 `#`/`=`**、空值不覆盖已有字段、未知字段只告警。已验：两站点并库、mode/选择器正确、密码含 `#`/`=` 原样落盘、dry-run 不写、未改模板被安全拒绝。


---

## 2026-10-20 结构变更：三后端 + 高层工具

**为什么要改**：旧结构只有一台 Playwright 拉起的 Edge，工具全是碎零件（browse / eval_js / screenshot），
调用方要自己 read_image、自己算坐标、自己再截一次确认。参考书（`docs/discussions/2026-10-20-browse-and-bodies.md`）
定的方向是 **在现有实现上加高层工具、不另起一套**（`_archive/browse-gate` 是反面教材：另起了一套被否）。

**现在**：

- 服务器 `browser-mcp.mjs` 里只有「后端适配 + 工具表」；页面逻辑在 `lib/pagesnap.mjs`。
- 后端三选一，同一套工具：`managed`（Playwright 持久 context）/ `cdp`（connectOverCDP 到一台**正常 Edge**，
  自带独立 profile `~/.dsh/browse-profile`）/ `ext`（扩展 + 本机中继 :9334，走 `chrome.debugger`）。
- **页面口径只有一份**：`pageSnapshot` / `pageAct` 是自包含函数，`fn.toString()` 拼成表达式，
  一边走 Playwright 的 `page.evaluate(string)`、一边走 CDP 的 `Runtime.evaluate` ⇒ 三个后端不会漂。
- 图片回执：工具返回 MCP `image` 块（base64）+ 一段 JSON 文本。dsh 的 MCP 客户端会把 image 块存成
  attachment（模型 Image 能力不足时自动降级成一行说明）——所以我们同时给路径，两条路都能用。
- 抽帧用 `sharp`（pnpm store 0.35.3）拼联系表，不再靠「开一个页面渲染 HTML 再截图」。
- 一起逛用文件（`.data/focus.json` 等）而不是进程内状态：本体与分身是两个进程，文件是唯一两边都够得着的公共面。
- schema 约束（血例预备）：dsh 的 MCP 客户端只认 `type/oneOf/properties/required/additionalProperties/items/enum/const`，
  **`type` 不能写成数组**。`tests/schema-check.mjs` 用 dsh 自己的 `assertSupportedJsonSchema` 提前量。

**回滚**：`git revert` 这个提交即可。

---

## 2026-10-21 结构变更：回执瘦身 + 工具面收缩

**为什么要改**：分身（QQ 车道）连夜用 `browse_*` 查站点后反馈——能干活，但**每看一页的代价太大**：
一次回执 1.5k–3.4k 字（正文 + 40 条链接 + 按钮 + 输入框），连开六七页就把上下文灌满，模型跟着变笨；
另外浏览器类工具 29 件、老六件已被完全覆盖却在每轮注入里收费。设计/数字见
[`2026-10-21-receipts-and-toolface.md`](2026-10-21-receipts-and-toolface.md)。

**改了什么**：

- **回执层独立**：`lib/receipt.mjs` 成为唯一口径——读页面仍一次拿全（正文 40k / 链接 80 / 按钮 40），
  但默认只回 800 字 / 10 链接 / 8 按钮的**文本回执**；`json:true` 给结构化、`full:true` 给大份。
  被裁掉的整份快照落 `.data/snaps/`（只留 300 份），回执里只给工作区相对路径。
- **挑战页收缩**：识别人机校验时不再复述整页，只留一行警告 + 让主人点。
- **工具面 29 → 22**：下线 `click` / `click_text` / `fill_field` / `fill_and_submit` / `press_key` /
  `screenshot` / `autologin`（`DSH_BROWSER_LEGACY=1` 可找回；`RETIRED` 表让老名字被调时回「改用 X」）。
  `browse` / `get_text` 保留为**程序接口**（JSON 薄别名，bili-lens 在用）。
- **登录重写**：`pageProbe`（选择器在不在/填了几个字/有没有登录入口/有没有校验）+ `pageDismiss`
  （只在「弹窗 + 同意文案 + 协议字样」三条都成立时点）+ 填完回读校验 + 「差哪一只 + 怎么改」诊断。
- **多进程落点**：`DSH_BROWSER_SHOTS` / `DSH_BROWSER_DATA` / `DSH_BROWSER_SNAPS` 可分别指定；
  分身的声明在 `lane-core/tool-face.json`（截图落她房间 `media/browser-shots`）。**不分支版本**——差异只在环境。
- **可 import**：`browser-mcp.mjs` 只在被 `node` 直跑时起服务器；被 import 时导出 `tools`，
  测试与工具面量尺不必 spawn（沙箱里也能跑）。

**回滚**：`git revert` 这一笔即可（旧六件仍在 `legacyTools` 里，回滚不会丢实现）。
