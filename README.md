# Magpie Codex 自动重登

[![GitHub release](https://img.shields.io/github/v/release/wtiaw/magpie-codex-autologin)](https://github.com/wtiaw/magpie-codex-autologin/releases/latest)
[![GitHub license](https://img.shields.io/github/license/wtiaw/magpie-codex-autologin)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-blue)

当 [magpie](https://github.com/yetone/magpie) 里的 Codex（ChatGPT）账号 refresh token 失效、提示 `sign-in has expired` 时，用这个工具一键自动重新登录。

它把“点 magpie 登录 → 在浏览器里输邮箱密码 2FA → 跳转 localhost → 把地址粘回 magpie”这套流程完全自动化，并提供原生桌面 GUI 与账号管理。**全程不控制你的鼠标/键盘，也不会弹出系统默认浏览器。**

![界面截图](docs/screenshot.png)

## 特性

- **单文件桌面 GUI**：Windows 原生窗口（WinForms + WebView2），内嵌 Node 运行时、Playwright 依赖与 .NET 运行时，下载一个 exe 即可运行。
- **显示账号到期时间**：自动从 magpie 保存的登录令牌（JWT）解析 ChatGPT 订阅有效期 `chatgpt_subscription_active_until`，在账号卡片显示「到期 YYYY-MM-DD」（7 天内到期变橙色、已过期变红色），CLI `list` 也会显示「到期」列。
- **完全不显示浏览器窗口**：默认通过 Playwright 驱动无头 Chrome（真实 UA + 基础反检测初始化脚本以通过 Cloudflare），不弹出窗口、不显示任务栏图标，也不控制系统鼠标。
- **不弹默认浏览器**：`magpie accounts add codex` 默认会用 `BROWSER`/系统默认浏览器打开登录页；工具把它重定向到一个静默占位程序，登录页只在屏幕外的自动化 Chrome 中打开。
- **自动捕获回调**：在浏览器发起 `http://localhost:1455/auth/callback?code=...` 请求时直接截获完整地址并自动回填给 magpie CLI，无需手动复制粘贴（规避 Windows 1455 端口被 Hyper-V/WSL/Docker 保留的问题）。
- **GUI 账号管理**：在界面里直接 **添加 / 编辑 / 移除** 账号，填写邮箱、密码和 2FA 即可，无需编辑配置文件，也无需短信接码；`2fa.run` 链接和 Base32 密钥本质都是 TOTP，界面统一显示为 `2FA`。
- **精准检测失效**：调用 `magpie accounts refresh` 验证真实登录态，而不是只看缓存配额。
- **自动 2FA**：
  - `2fa.run/2fa/xxx` 链接中的 token 本身就是 Base32 TOTP 密钥，工具直接本地按 RFC 6238 生成 6 位验证码（无需访问 2fa.run 网络）；非 Base32 的 token 会自动回退到 2fa.run 页面并自动完成滑块验证；
  - 16 位以上的 Base32 密钥、裸 token 均可直接识别；
  - 验证码输错会自动刷新重试（最多 4 次）。
- **临时失败自动重试**：密码页提交后未跳转会再次提交一次；若整轮登录仍因页面超时、Cloudflare 或网络问题失败，会自动重新发起整轮登录（默认最多 2 次尝试，可在 `config.json` 中用 `loginMaxAttempts` 调整，范围 1–5）。明确的密码错误、需要邮箱验证码等确定性失败不会重复提交。
- **邮箱验证码**：登录遇到 `Check your inbox` 时不再直接失败：
  - 如果页面提供 **「继续使用密码 / Continue with password」** 选项，会自动点击改走密码登录，不再需要邮箱验证码；
  - **默认自动模式**：自动打开 Gmail 登录页，使用账号登录密码（或账号里单独填写的「邮箱密码」）登录邮箱，自动勾选“我不是机器人”、处理可用的 TOTP/短信二次验证，然后从最近的 OpenAI 邮件中提取 6 位验证码并回填；iCloud 邮箱使用「邮箱密码」或邮箱库中的 Apple ID **App 专用密码**通过 IMAP（`imap.mail.me.com:993`）自动读取验证码；
  - 在账号里配置了「邮箱验证码链接」时，优先自动轮询该链接并提取验证码（支持纯文本、HTML、JSON 响应）；
  - 自动登录邮箱失败时（例如该 Gmail 密码与登录密码不同、Google 要求图片验证码、iCloud 未提供 App 专用密码或其他不支持的邮箱），自动回退为手动输入：任务横幅显示验证码输入框，填入邮箱收到的 6 位验证码即可继续（命令行模式会在终端提示输入）。
- **账号导入 / 导出**：账号卡片右上角提供「导入」「导出」。导出的 JSON 包含全部账号字段（含明文密码、邮箱密码、2FA 与邮箱验证码链接，请妥善保管）；导入支持导出的 JSON 或旧版 `GPT.md` 文本，按邮箱合并：新邮箱新增，同邮箱覆盖更新，无效记录会跳过并写入日志。桌面版点击「导出」后会静默保存到系统「下载」文件夹，不再显示 WebView2 下载弹层。
- **GPT 账号粘贴导入**：账号卡片右上角新增「粘贴导入」，可直接粘贴一整串/多行 GPT 账号凭据（`邮箱----密码----2FA----手机号|短信接码链接` 或 `邮箱---密码---2FA---邮箱取件链接`，支持 `---`/`----`/`|` 分隔和旧版 `GPT.md` 文本），自动解析并批量添加/更新账号；`icapi.oaibx.com` 等邮箱取件链接会自动写入「邮箱验证码链接」，链接中的 `--` 不会被误当作分隔符。
- **邮箱库**：页面新增「邮箱库」卡片，用于保存个人邮箱的收信凭据，格式为 `账号----密码----clientid----刷新令牌`（前两项必填，后两项可选，支持 `----`、`|`、Tab 分隔）。支持直接粘贴一整串/多行自动解析，同一邮箱再次导入会更新配置；Gmail 使用密码登录读取收件箱，Outlook/Hotmail 使用 clientid + 刷新令牌自动读取邮件和验证码（按刷新令牌授予的权限自动选择 Microsoft Graph 或 Outlook REST API v2.0，兼容只授权 `outlook.office.com` / IMAP 权限的令牌），iCloud/me.com/mac.com 使用 Apple ID 的 App 专用密码通过 IMAP 自动读取邮件和验证码。换绑成功后会在邮箱库记录「已绑定 → 原账号」，已绑定邮箱不能再次用于其他账号换绑。所有邮箱（包括已绑定的）都可以点「移除」：移除时会二次确认；已绑定邮箱移除后会在 `mailboxes.json` 的 `boundHistory` 中保留「已使用」记录，仍不能再次用于换绑，重新导入该邮箱时也会恢复绑定标记。
- **一键换绑邮箱**：账号卡片提供「换绑邮箱」按钮。换绑前会**先验证新邮箱能够正常登录/收信**，通过后再向 OpenAI 发送换绑验证码；Outlook OAuth、Gmail 或 iCloud 新邮箱会自动读取验证码并完成换绑（读取失败才回退手动输入）。弹窗内会实时显示换绑进度（验证新邮箱收信 → 发送换绑验证码 → 自动读取验证码 → 确认换绑并同步账号）与已用时间。成功后同步更新本工具账号配置与 Magpie 登录记录（旧邮箱的取件凭据会清空），并在邮箱库把该邮箱标记为「已绑定 → 原账号」。**换绑只更改该 OpenAI 账号的登录/绑定邮箱，OpenAI 账号本身、聊天记录、密码与 2FA 都保持不变**。需要该账号在 Magpie 中有有效登录令牌且满足 OpenAI 自助换绑条件。
- **验证收信**：账号卡片提供「验证收信」按钮，用来确认当前账号邮箱配置是否真的可用：配置了「邮箱验证码链接」时会实时请求该取件接口并检查返回内容；Gmail 账号会实际自动登录 Gmail 并确认能访问收件箱；iCloud 账号会用 App 专用密码通过 IMAP 验证收件箱；其他不支持自动登录的邮箱会提示改用邮箱验证码链接。验证结果会显示在提示和运行日志中。
- **账号封禁提示**：登录过程中遇到 `account_deactivated`、账号停用/封禁/删除等认证错误页时立即停止并提示「账号已被封禁或停用」，账号卡片显示「账号已封禁」，一键重登会自动跳过被封禁账号。
- **版本显示与检查更新**：界面右上角显示当前软件版本号；点击「检查更新」会查询 GitHub 最新 Release 并比较版本。有新版本时会显示下载按钮和发布页链接（在系统浏览器中打开），已是最新版本时会给出提示。
- **可选短信兜底**：新账号不需要短信；旧格式里若带有手机号和接码链接，遇到短信验证时会自动轮询并填入。
- **命令行模式**：适合写进脚本或计划任务。

## 下载安装

1. 打开 [Releases](https://github.com/wtiaw/magpie-codex-autologin/releases/latest)，下载最新的 `MagpieCodexAutoLogin.exe`（约 100MB，已包含全部运行时）。
2. 双击运行即可，不需要安装。
3. 首次启动会在 `%LOCALAPPDATA%\MagpieCodexAutoLogin` 解压内置组件（约 2 秒），之后启动更快。

### 运行环境

- Windows 10 / 11 x64
- Microsoft Edge WebView2 Runtime（Windows 11 一般自带；Win10 如缺失请安装）
- Google Chrome 或 Microsoft Edge（用于自动登录；优先使用本机 Chrome）
- 已安装并运行中的 [magpie](https://github.com/yetone/magpie) 客户端（自动登录依赖其 `magpie accounts` CLI）

> 登录时如果遇到 Cloudflare 人机验证一直无法通过，可勾选界面右上角「显示登录浏览器」后重试。

## 使用说明

### 桌面 GUI（推荐）

1. 启动后会自动读取账号配置并运行一次 `magpie accounts refresh` 检测登录状态；
2. 点击 **一键重登失效账号**，或某个账号右侧的 **重新登录**；
3. 等待日志显示 `登录成功` 即可，无需任何手动粘贴；
4. 账号管理：
   - **添加账号**：点击账号列表右上角「＋ 添加账号」，填写邮箱、密码、2FA；
   - **编辑账号**：点击账号右侧「编辑」，可修改邮箱、密码、2FA；密码与 2FA 留空表示保持原值；
   - **移除账号**：点击账号右侧「移除」，仅从本工具的账号配置中移除，不会删除 magpie 中已经登录的账号。
   - **邮箱密码（可选）**：用于自动登录 Gmail 读取验证码；留空默认使用上面的登录密码。Gmail 密码与登录密码不同时需在此单独填写。iCloud 账号请填写 Apple ID 的「App 专用密码」（在 appleid.apple.com 的「登录与安全」中生成），否则无法通过 IMAP 自动取码。
   - **邮箱验证码链接（可选）**：邮箱取件 API 链接；配置后优先于自动登录邮箱使用。自动登录邮箱失败时会回退到页面手动输入验证码。
   - **换绑邮箱**：点击账号右侧「换绑邮箱」，可以从邮箱库选择新邮箱，或手动填写新邮箱、邮箱密码以及可选的 Client ID / 刷新令牌；点击「验证邮箱并发送验证码」后，弹窗内会实时显示换绑进度与耗时，并先验证新邮箱收信是否正常，再发送换绑验证码并尝试自动读码完成换绑；未能自动读码时再手动输入新邮箱收到的 6 位验证码。成功后账号配置的邮箱会更新为新邮箱（OpenAI 账号本身、密码与 2FA 不变）；若提示需要重新登录或登录已失效，请先用原账号完成一次登录后再试。
   - **验证收信**：点击账号右侧「验证收信」可检查当前邮箱是否可访问/收信：Gmail 会用「邮箱密码」或登录密码实际登录并打开收件箱；iCloud 会用邮箱库或账号「邮箱密码」中的 App 专用密码通过 IMAP 验证收件箱；配置了邮箱验证码链接的会直接请求取件接口。
   - **导入 / 导出**：点击账号卡片右上角的「导出」下载 JSON 备份；点击「导入」选择 JSON 或 `GPT.md` 文本合并账号。
   - **粘贴导入**：点击「粘贴导入」直接粘贴 GPT 账号凭据，自动解析邮箱、密码、2FA、手机号/短信链接。
   - **邮箱库**：在「邮箱库」卡片点击「粘贴添加邮箱」，粘贴 `账号----密码----clientid----刷新令牌`（一行一个，前两项必填）；可对库中邮箱执行「验证收信」或「移除」。已绑定邮箱也可以移除，移除前会弹出确认提示；移除后保留已使用记录，仍不能用于其他账号换绑。

首次启动如果还没有 GUI 账号配置，会自动从旧凭据文件（默认 `~/Documents/GPT.md`）导入已有账号。

2FA 输入支持以下任意一种写法：

- `https://2fa.run/2fa/<token>` 或 `http://2fa.run/2fa/<token>` 链接
- 裸 2fa.run token
- 16 位以上的 Base32 密钥（如 `JBSWY3DPEHPK3PXP`）

### 命令行（从源码运行）

需要 Node.js 20+：

```powershell
npm install

# 查看账号与状态
node autologin.mjs list

# 调用 magpie accounts refresh 做一次真实检测
node autologin.mjs check

# 自动重登所有失效 / 未添加的账号
node autologin.mjs login expired

# 登录指定账号
node autologin.mjs login user@example.com

# 登录账号配置里的全部账号
node autologin.mjs login all

# 运行内置自检测试
node autologin.mjs test
```

启动浏览器版界面（打开 `http://127.0.0.1:18321`）：

```powershell
node autologin.mjs gui
```

## 配置与数据文件

exe 版数据位于 `%LOCALAPPDATA%\MagpieCodexAutoLogin\`；Node 源码版位于项目根目录。`config.json`、`accounts.json`、`mailboxes.json` 与日志默认已加入 `.gitignore`，不会提交到仓库。

| 文件 | 说明 |
| --- | --- |
| `config.json` | 程序设置（首次运行自动生成；可从 `config.example.json` 复制修改） |
| `accounts.json` | GUI 管理的账号配置（含邮箱、密码、2FA，明文保存在本机） |
| `mailboxes.json` | 邮箱库配置（含邮箱、密码、clientid、刷新令牌，明文保存在本机） |
| `server.log` | exe 内置服务日志，排查启动问题用 |

`config.json` 字段：

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `credentialsPath` | 旧凭据文件路径（仅首次迁移到 `accounts.json` 时作为导入来源） | `~/Documents/GPT.md` |
| `magpieExe` | magpie 可执行文件路径（留空自动从常见路径 / `PATH` 查找） | `""` |
| `port` | GUI 本地服务端口 | `18321` |
| `showBrowser` | 登录时是否显示浏览器窗口（`false` = 无头运行，不显示任何窗口） | `false` |
| `proxy` | 代理地址，留空自动读取环境变量 / Windows 系统代理 | `""` |
| `loginTimeoutSec` | 单个账号登录超时（秒） | `120` |
| `loginMaxAttempts` | 单个账号最多尝试登录次数（临时失败会自动重试） | `2` |
| `smsTimeoutSec` | 等待短信验证码超时（秒） | `120` |
| `emailCodeTimeoutSec` | 等待邮箱验证码超时（秒），包含自动登录邮箱与手动输入等待时间 | `180` |
| `autoReadEmailCode` | 默认自动登录 Gmail 邮箱读取验证码；设为 `false` 则直接用邮箱验证码链接或手动输入 | `true` |

可选环境变量：

- `CODEX_AUTOLOGIN_CONFIG`：指定 `config.json` 路径
- `CODEX_AUTOLOGIN_ACCOUNTS`：指定 `accounts.json` 路径
- `CODEX_AUTOLOGIN_MAILBOXES`：指定 `mailboxes.json` 路径
- `MAGPIE_EXE` / `MAGPIE_CONFIG_DIR`：指定 magpie 可执行文件 / magpie 数据目录

### 旧凭据文件格式（首次导入用）

`accounts.json` 不存在时会自动从 `credentialsPath` 导入，支持两种常见格式，一行一个账号：

```text
邮箱----密码----https://2fa.run/2fa/<token>----+手机号｜https://sms.example.com/sms?token=xxxx
邮箱|密码|BASE32_TOTP_SECRET
邮箱---密码---BASE32_TOTP_SECRET---https://icapi.oaibx.com/api?token=xxxx
```

- 2FA 字段：`2fa.run` 链接、裸 token 或 Base32 密钥；
- 短信字段可选，GUI 中不需要填写短信接码；
- 第 4 个字段为邮箱取件链接时（例如 `icapi.oaibx.com`），会自动保存为账号的「邮箱验证码链接」，用于登录/换绑时自动读取验证码；iCloud 账号无需提供 Apple App 专用密码也可使用该链接取码；
- 以 `#` 开头的行和空行会被忽略。

## 工作原理

1. 调用 `magpie accounts add codex`（通过 `BROWSER` 占位程序阻止 magpie 弹出系统浏览器）获取 OpenAI OAuth 登录 URL；
2. 启动无头 Chrome，打开授权页，依次自动填写邮箱、密码、本地计算的 TOTP 验证码；
3. 监听浏览器请求，捕获 `http://localhost:1455/auth/callback?code=...&state=...` 完整回调地址；
4. 把回调地址写入 `magpie accounts add codex` 的 stdin，由 magpie 完成换取令牌并将账号写入其 `logins.json`；
5. 通过 `magpie accounts refresh` 与 `magpie accounts codex --json` 检测失效状态与配额并展示在界面上。

已验证环境：Windows 11、Chrome 159、WebView2 Runtime 159、magpie 0.1.x。

## 从源码构建 exe

需要：

- Node.js 20+
- .NET 8 SDK（`dotnet` 命令可用）
- 首次执行 `npm install`

一键脚本（会重新生成 `desktop/Resources/payload.zip` 并执行 `dotnet publish`）：

```powershell
npm install
pwsh -File scripts/build-exe.ps1
```

输出位于 `dist/MagpieCodexAutoLogin.exe`（自包含 win-x64 单文件 exe）。

<details>
<summary>手动构建步骤</summary>

1. 将以下文件按目录结构放入 `desktop/obj/payload-stage/`：
   - `node.exe`（来自你的 Node.js 安装目录）
   - `app/server.mjs`、`app/package.json`
   - `app/src/*.mjs`、`app/public/*`
   - `app/node_modules/playwright-core/`（来自 `npm install`）
2. 压缩为 `desktop/Resources/payload.zip`（zip 根目录下直接是 `node.exe` 与 `app/`）；
3. 执行：

```powershell
dotnet publish desktop\MagpieCodexAutoLogin.csproj -c Release -r win-x64 `
  --self-contained true -p:PublishSingleFile=true `
  -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
  -p:DebugType=None -p:DebugSymbols=false -p:PublishReadyToRun=false -o dist
```

</details>

## 目录结构

```text
magpie-codex-autologin/
├─ autologin.mjs              Node CLI 入口（gui / list / check / login / test）
├─ server.mjs                 本地 GUI 服务（127.0.0.1:18321）
├─ public/                    GUI 页面（index.html / app.js / style.css）
├─ src/
│  ├─ config.mjs              配置、magpie 路径/代理自动识别
│  ├─ credentials.mjs         账号配置读写、旧凭据解析、校验
│  ├─ totp.mjs                RFC 6238 TOTP + 2fa.run 回退获取
│  ├─ sms.mjs                 短信接码轮询（可选兜底）
│  ├─ magpie.mjs              magpie CLI 封装、失效检测
│  └─ login.mjs               Playwright 登录状态机
├─ desktop/                   桌面 exe 的 C# WinForms + WebView2 源码
│  ├─ Program.cs / MainForm.cs / BackendManager.cs
│  ├─ MagpieCodexAutoLogin.csproj
│  ├─ Resources/app.ico       应用图标
│  └─ tools/make-icon.py      图标生成脚本
├─ scripts/build-exe.ps1     一键构建单文件 exe
├─ test/unit.mjs              单元测试
├─ docs/screenshot.png        README 界面截图（演示数据）
├─ config.example.json        配置示例
├─ LICENSE                    MIT
└─ README.md
```

## 常见问题

- **未检测到 magpie**：先启动 magpie 客户端。自动登录通过 `magpie accounts add codex` 完成，检测依赖 magpie 的登录记录。
- **为什么登录时看不到浏览器？**：默认使用无头 Chrome，不会显示任何窗口或任务栏图标；勾选「显示登录浏览器」可显示窗口，便于人工处理 Cloudflare 或短信验证。
- **一直在 Cloudflare 验证**：勾选右上角「显示登录浏览器」重试，或更换网络/代理后再试。
- **要求邮箱验证码（Check your inbox）**：Gmail 默认会自动登录读取验证码；如果该 Gmail 的密码与账号登录密码不同，请在账号编辑里填写「邮箱密码」。iCloud 邮箱请在邮箱库或账号「邮箱密码」中填写 Apple ID 的 **App 专用密码**，工具会通过 IMAP 自动读取验证码。如果 Google 要求图片验证码、iCloud 未配置 App 专用密码或自动读取失败，任务横幅会显示验证码输入区，手动填入邮箱里的 6 位验证码即可继续。也可以在账号里配置邮箱取件 API 链接作为自动方式。
- **账号被封禁 / 停用**：登录日志和账号卡片会明确显示「账号已封禁或停用」（例如 `account_deactivated`）。封禁账号无法通过重登恢复，一键重登会自动跳过它们。
- **验证收信提示失败**：如果提示 Gmail 邮箱密码错误，请在账号编辑的「邮箱密码」或邮箱库中填写该 Gmail 的实际密码；Outlook/Hotmail 需要提供 clientid 和刷新令牌（OAuth，工具会按令牌权限自动使用 Graph 或 Outlook REST）；iCloud 需要提供 Apple ID 的 App 专用密码（不是 Apple ID 登录密码，需在 appleid.apple.com 生成）；其他邮箱可以配置「邮箱验证码链接」。验证收信会实际登录邮箱或请求取件接口并检查收件箱访问是否正常。
- **换绑后账号是不是变了 / 为什么还显示原账号**：OpenAI 换绑邮箱只是把该账号的登录邮箱改成新邮箱，账号本身（账号 ID、聊天记录、订阅、密码与 2FA）不会改变；新邮箱只是之后登录和接收验证码的邮箱。工具会同时更新本地账号配置与 Magpie 登录记录；Magpie 新版本可能把登录记录写成 `邮箱 · accountId前缀`，工具已兼容该格式并按邮箱匹配账号。
- **Outlook 报 HTTP 401 `InvalidAuthenticationToken` / `The token could not be read`**：说明刷新令牌授予的是 Outlook 资源权限（`outlook.office.com`、`IMAP.AccessAsUser.All` 等），而不是 Microsoft Graph 权限。新版会自动改用 Outlook REST API v2.0 读取收件箱；如果仍然失败，请重新获取包含 `Mail.Read` 权限的刷新令牌，或确认该刷新令牌未被撤销/过期。
- **已绑定邮箱无法再次用于换绑**：邮箱换绑成功后会被标记为「已绑定 → 原账号」并从换绑下拉列表中排除；即使从邮箱库移除，也会保留在 `boundHistory` 已使用记录中。重新导入该邮箱会恢复绑定标记，仍不能用于其他账号换绑。
- **邮箱库粘贴格式**：一行一个邮箱：`账号----密码----clientid----刷新令牌`。前两项必填，clientid/刷新令牌可留空；同一邮箱再次粘贴会更新密码/令牌并保留未填写的已有 OAuth 字段。iCloud 邮箱写 `账号----Apple App 专用密码` 即可。
- **检查更新失败**：检查更新通过 GitHub Releases API 查询最新版本，使用软件当前配置的网络代理。若网络/代理无法访问 GitHub，会提示检查更新失败；可稍后重试或直接打开 Releases 页面查看。
- **换绑邮箱失败**：会优先展示 OpenAI 返回的具体原因：
  - `sensitive_action_cooldown`：OpenAI 对邮箱更改的安全冷却（通常暂缓 24 小时），与当前登录状态无关，提示中会给出预计可再次尝试的时间，冷却结束前重复尝试也不会成功。
  - 提示需要最近认证（recent auth）：需要重新登录该账号完成一次密码验证后再换绑。
  - 其他原因（如新邮箱已被另一个 OpenAI 账号使用）会展示 OpenAI 的原始错误说明。
  - 新邮箱必须能正常收信，且不能已绑定到另一个 OpenAI 账号或本工具中的已有账号。
- **要求短信验证但超时**：确认旧凭据里的接码链接可访问且已收到短信，可在 `config.json` 调大 `smsTimeoutSec`。
- **提示账号已存在 / 保存失败**：邮箱不区分大小写且不可重复；添加账号时密码和 2FA 为必填。
- **移除账号后 magpie 里还在**：移除只影响本工具的自动重登配置，不会操作 magpie 已登录账号；如需删除请在 magpie 中操作。
- **到期时间显示「未知」**：说明 magpie 登录记录里没有该账号的令牌/订阅字段；在 magpie 中完成一次登录并刷新状态后即可显示。
- **exe 体积为什么约 100MB？**：内嵌了 Node 运行时、Playwright 依赖和自包含 .NET 运行时，换取无需安装任何运行库。
- **WebView2 缺失**：Windows 11 一般自带；若提示缺失请安装 Microsoft Edge WebView2 Runtime。
- **计划任务自动重登（源码版）**：可定时执行 `node <项目路径>\autologin.mjs login expired`，建议勾选「只在用户登录时运行」。

## 安全与隐私

- 服务只监听 `127.0.0.1`，不对外网开放。
- 密码、邮箱密码、2FA 密钥、邮箱验证码链接以及邮箱库中的密码/clientid/刷新令牌仅保存在本机 `accounts.json` 与 `mailboxes.json`，界面与 `/api/state` 不会返回这些字段或 OAuth 回调 code；日志也不会打印密码和验证码。换绑邮箱时会使用本机 Magpie 中该账号的 access token 调用 ChatGPT 官方换绑接口，并在换绑前验证新邮箱收信。
- 导出的账号 JSON 包含明文密码和 2FA 密钥，请只保存在可信位置，不要提交到公开仓库或发给他人。
- 注意 `accounts.json` 与 `mailboxes.json` 均为明文存储，请妥善保护本机账户与这些文件，不要将其提交到公开仓库（已在 `.gitignore` 中忽略）。
- 本工具仅用于管理你自己拥有且有权使用的账号，请遵守 OpenAI 与 magpie 的服务条款。

## License

[MIT](LICENSE)
