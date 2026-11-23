# WindTerm 特色功能与 electerm 借鉴评估（产品 / 竞品视角）

- 调研日期：2026-11-23
- 调研人：许清楚（Xu）· 产品经理
- 范围：WindTerm 功能全景、与 electerm 源码核验对比、借鉴价值评估、「导入 WindTerm 书签与快速命令」的产品定义
- 方法：WindTerm 以官方仓库 README、官方文档站、作者 issue 回复为准；electerm 所有「已实现 / 未实现」结论以本地源码 `file:line` 为准（`AGENTS.md:71`）
- 边界：本文不做技术实现设计（由架构师负责），不拷贝任何 WindTerm 源码

## 0. 结论摘要（TL;DR）

1. **许可证需纠正**：WindTerm **不是 GPLv3**。官方 README 明确「All released source codes (except thirdparty directory) are provided under the terms of Apache-2.0 license」（`README.md:8-10`），仓库 `src/LICENSE` 为 Apache License 2.0（`src/LICENSE:1-4`），GitHub API `license` 字段为 `null`（仓库根目录无 LICENSE 文件）。electerm 为 MIT（`LICENSE:1-3`）。结论：**数据格式与交互可参照，仍不建议拷贝源码**；`AGENTS.md:79` 的「GPL 系仅参考交互」纪律按更保守方式继续遵守。
2. **导入是 P0，且基建已存在**：electerm 已有书签导入（去重 / 分批 / 进度 / 取消 / 归组，`src/client/components/tree-list/bookmark-upload.js:32-198`）与快速命令导入（`src/client/components/quick-commands/quick-command-transport-mod.jsx:8-50`）。导入 WindTerm 应走「格式识别 → 映射为 electerm 形状 → 复用既有入库路径」，而非新造一套。
3. **最值得借鉴的不是功能而是数据可迁移性**：WindTerm 用纯 JSON 存 `user.sessions` / `quickbar.config`（作者原话，issue #161），这是导入需求能成立的前提；electerm 自身也已具备 JSON 导出 / 导入（`export-bookmarks-modal.jsx:79-98`、`bookmark-transport.jsx:16-56`）。
4. **同步输入 / 分屏 / 命令面板 / SFTP：electerm 已基本对齐**，不是新建功能的优先项（见 §2、§3）。
5. **不建议投入**：原生 Vim 双模式、tmux 深度集成、原生 C 性能路线、脚本 / 插件系统（后者在 WindTerm 仍只是 roadmap）。理由：Electron/React 架构差异大、维护成本高、用户诉求未验证。
6. **与架构实证对齐（2026-11-23 复核，依据 `docs/windterm-analysis/windterm-import-design.md:87-125,148-198`）**：
   - WindTerm profiles 路径不唯一，P0 改为**用户显式选择 profiles 目录 + 单一向导预览两个文件**，不做路径猜解，也不让用户在两个文件之间来回选。
   - `onekeys.config` 中凭据为密文（样本 `auth` 为 192/216 字符 base64 状串，`expect.username/password` 为加密 JSON 串）：**username / password / privateKey 一律不导入**，预览顶部固定提示手工补填（比本文初稿的「只不导密码」更严格）。
   - 快速命令 `quick.text` 必须按官方转义表**解码**（含末尾真实 `\r` 的 Enter 语义）后写入，不能原样拷贝（见 §3 P0 调整）。
   - 导入分组采用 `WindTerm · <原名>` 前缀，**不并入**用户既有分组，以便区分来源和回滚；这与本文初稿 AC-10「同名组合并」不同，以本节为准。
   - 取消 / 异常按架构方案做**整体快照回滚 + watcher reseed**，不留部分写入（见 AC-9 修订）。

---

## 1. WindTerm 特色功能全景

来源主线：官方仓库 README 的 Features 段（https://github.com/kingToolbox/WindTerm#features ），官方文档站 kingtoolbox.github.io（README `Introduction` 链接，`README.md:12-14`），作者本人在 issue 的回复（https://github.com/kingToolbox/WindTerm/issues/161 ）。最新版本 2.7.0，发布于 2025-03-11（GitHub Releases API）。

### 1.1 协议与连接

| 能力 | WindTerm 形态 | 来源 |
|---|---|---|
| 协议 | SSH v2、Telnet、Raw TCP、Serial、本地 Shell 均实现 | README `Features > SSH, Telnet, Tcp, Shell, Serial` |
| 认证 | 密码、公钥、keyboard-interactive、gssapi-with-mic 自动登录；SSH agent / agent forwarding；ControlMaster；ProxyCommand / ProxyJump | 同上 |
| 转发 | X11、本地 / 远程 / 动态端口转发；HTTP / SOCKS5 代理；Jump Server 代理 | README `Features > SSH...`、`Features > Session` |
| 文件传输 | 集成 SFTP / SCP 客户端；集成本地文件管理器；XModem / YModem / ZModem | 同上 |

### 1.2 书签 / 会话管理

| 能力 | WindTerm 形态 | 来源 |
|---|---|---|
| 会话树 | 提供 Session dialog 与 session tree；会话可重命名、复制（Ctrl+D）；支持按分组组织 | README `Features > GUI`、`Features > Session`；issue #161 作者回复 |
| 配置存储 | 纯 JSON；`profiles/default.v10/terminal/user.sessions`（会话）、`profiles/default.v10/terminal/quickbar.config`（快速命令）；macOS 实测 `~/.wind/profiles/default.v10/terminal` | issue #161 作者回复 + 2025-05 用户评论 |
| 迁移方式 | issue #161（2021）中作者给出的迁移方式是「复制 profiles 目录 / 写脚本转换 JSON」，未提及 GUI 导出（2.7 是否新增待确认，见 Q5）；2.4 起支持自定义 profiles 路径；默认能导入 PuTTY 与 OpenSSH 配置 | issue #161 作者两次回复（2021-08、2022-03） |
| 凭据安全 | profiles 目录含认证数据，仍处于加密状态，需要 master password | issue #161 作者回复 |
| 组级继承 | 用户曾请求「组上设置认证方法，子会话继承」，作者明确答复会让 UI 变复杂 — **未确认实现** | issue #161 作者回复 |

### 1.3 快速命令 / Quick Bar

| 能力 | WindTerm 形态 | 来源 |
|---|---|---|
| 基本形态 | QuickBar 是一行可定制按钮；每项可配 `label`、发送文本、图标等 | 官方文档 https://kingtoolbox.github.io/2020/08/22/quickbar/ |
| 分组 | 可配置「是否同时显示多个组」「是否显示组标签」「是否按顺序显示命令集」 | 同上 |
| 转义 / 控制字符 | 发送文本支持 `\0 \a \b \t \n \v \f \r \\ \nnn \xHH \uHHHH \cx \c-x \mx \m-x`；例如 `\003 / \x03 / \u0003 / \cc / \c-c` 均表示 Ctrl+C | 同上 |
| 变量 | 官方文档**未提及变量 / 占位符**；只能确认有转义序列。`quick.type` 等字段线索来自第三方导入实现，字段级细节待架构师用样本确认 | 同上；https://nyaterm.app/en/docs/guide/quick-commands |
| 触发方式 | 官方 QuickBar 页未明确说明；README 另列「Command sender」能力 | 同上；README `Features > GUI` |
| 自动补全 | 补全来源包含 Shell / Cmd / PowerShell 命令、任意命令行程序（如 Git）、以及 **QuickBar 里的快速命令** | README `Features > GUI`；https://readmedium.com/a-quicker-and-better-terminal-for-devops-70670468a221 （二手资料，仅作补充） |

### 1.4 GUI 与效率

- **Sync Input（同步输入）**：把多个已打开会话加入同一「同步通道」，向多个会话同时发送文本；**最多 4 个通道**。来源：https://kingtoolbox.github.io/2021/05/27/sync-input
- **分屏 / 多标签**：支持 split views、标签着色、搜索已打开标签、关闭右侧标签、重启恢复上次会话与布局。来源：README `Features > GUI`、`Features > Session`
- **Command palette**（命令面板）、**Focus Mode**、**Free Type Mode**（鼠标像编辑器一样移动光标 / 选文本）、**Paste Dialog**、**Explorer Pane / Shell Pane**、**Quick Bar**。来源：README `Features > GUI`
- **Vim 键位**：本地 / 远端双模式，`Shift+Enter` 切换。来源：README `Features > GUI`
- **文本能力**：时间戳、折叠、大纲、搜索与预览、括号配对高亮、vscode 风格配色。来源：README `Features > GUI`
- **会话日志**：手动与自动日志。来源：README `Features > Session`
- **tmux 集成**：tmux session/window/pane 映射进原生 UI，支持常见 tmux 操作与内置命令面板。来源：https://kingtoolbox.github.io/2025/01/05/tmux-integration/
- **性能主张**：官方称高性能、低内存、低延迟，README 附与 PuTTY / FileZilla / rxvt 等的基准数据。来源：README `Features > Performance / Sftp Performance`

### 1.5 自动化 / 脚本

- README 的 v2.x roadmap 列有 "Script, macro and plugin stystem"（原文拼写）以及 triggers / OneKey；tmux 文档也提到 triggers 与 OneKey 可与 tmux 集成协同。**是否作为正式功能完整交付：待确认**（roadmap 不等于已实现）。来源：README `Roadmap of version 2.x`；https://kingtoolbox.github.io/2025/01/05/tmux-integration/
- 连接后自动执行命令（SSH auto execution when session authenticated）：已列在 README Features。

---

## 2. electerm 现状核验（逐条源码依据）

> 结论只采信源码；文档与源码冲突时以源码为准（`AGENTS.md:71`）。

| 能力 | electerm 现状 | 源码依据 |
|---|---|---|
| MIT 许可 | 已实现（许可证事实） | `LICENSE:1-3` |
| 书签 / 会话数据模型（SSH / Telnet / Serial / Local / VNC / RDP / FTP / Web） | 已实现 | `src/app/common/bookmark-zod-schemas.js:44-92`、`src/client/common/bookmark-schemas.js:40-84,116-150` |
| 书签树 / 分组（含循环、孤儿组兜底） | 已实现 | `src/client/common/bookmark-group-tree.js:1-9,45-97` |
| 书签编辑表单（含组选择、代理、X11、隧道、跳板） | 已实现 | `src/client/components/bookmark-form/common/` 目录；字段定义见 `src/app/common/bookmark-zod-schemas.js:21-42,58-92` |
| 书签导入（JSON / Navicat NCX / DBeaver；按 id + 同名同连接去重；分批 200；进度 / 取消；未分类归组） | 已实现 | `src/client/components/tree-list/bookmark-upload.js:32-198` |
| 书签导入文件形状识别（裸数组 / `{bookmarks, bookmarkGroups}` / 单个对象；未知形状显式报错） | 已实现 | `src/client/common/parse-bookmark-import.js:1-61` |
| 书签导出（可勾选条目的 JSON 导出） | 已实现 | `src/client/components/bookmark-export/export-bookmarks-modal.jsx:42-98`；UI 入口 `src/client/components/tree-list/bookmark-transport.jsx:16-56` |
| 快速命令（名称、标签分组、快捷键、模板提示、AI 编辑） | 已实现 | `src/client/components/quick-commands/quick-commands-box.jsx:40-120,349-395`；`src/client/components/quick-commands/quick-commands-form-elem.jsx:151-228` |
| 快速命令步骤模型（command / key / wait / prompt，含 delay、enter、hidden） | 已实现 | `src/client/common/quick-command-steps.js:1-76`；步骤 UI `src/client/components/quick-commands/quick-command-item.jsx:22-40` |
| 快速命令模板变量 | 已实现（clipboard / time / date） | `src/client/components/quick-commands/templates.js:1-5`；提示渲染 `quick-commands-form-elem.jsx:162-165,222-228` |
| 快速命令按标签分组（多标签可重复出现） | 已实现 | `src/client/common/quick-command-groups.js:1-39` |
| 快速命令导入 / 导出 JSON（按 id 去重、batch 200） | 已实现 | `src/client/components/quick-commands/quick-command-transport-mod.jsx:8-50` |
| 快速命令在多个终端执行（Run in Tabs） | 已实现 | `src/client/components/quick-commands/qm-run-in-tabs.jsx:10-34`；入口 `quick-command-item.jsx:63-71`；目标选择器 `src/client/components/footer/multi-tab-run-modal.jsx:24-57` |
| 同步输入 / 广播输入（持续广播 + 发送一次；生产机二次确认；密码期暂停；OSC/DCS 过滤；防环） | 已实现（单一广播组，未见「4 通道」概念） | `src/client/common/term-broadcast.js:1-190`；`src/client/components/session/broadcast-modal.jsx:1-90` |
| 分屏 / 布局（比例拖拽 + 持久化） | 已实现 | `src/client/components/layout/layout.jsx:25-73` |
| 命令面板（Ctrl/Cmd+K） | 已实现（会话与动作跳转） | `src/client/components/command-palette/index.jsx:1-61` |
| SFTP 面板 / 文件管理 | 已实现 | `src/client/components/sftp/sftp-entry.jsx:1-60` |
| SSH 隧道（本地 / 远程 / 动态 / 远程动态） | 已实现 | `src/app/common/bookmark-zod-schemas.js:21-28`；`src/app/common/build-ssh-tunnel.js:1-8` |
| 触发器（文本 / 正则匹配 → 发命令 / 通知） | 已实现 | `src/client/components/triggers/trigger-editor.jsx:1-56`；`src/client/components/terminal/automation/` 目录 |
| ZModem（另有 XModem / trzsz 客户端文件） | 已实现 | `src/client/components/terminal/zmodem-client.js:1-18`；同目录 `xmodem-client.js`、`trzsz-client.js` |
| 从 `~/.ssh/config` 导入会话（含来源标记与去重键） | 已实现 | `src/app/lib/ssh-config.js:9-14`；`src/client/common/ssh-config-import.js:1-60` |
| 大文件导入通用框架（分批 / 进度 / 取消 / watchers 暂停恢复） | 已实现 | `src/client/common/import-task.js:1-118` |
| 会话录制 / 日志 | 已实现 | `src/app/lib/session-recordings.js`、`src/app/common/create-session-log-file-path.js`（文件存在；行级行为未逐条核验，标记「部分核验」） |
| 原生 Vim 双模式、Free Type Mode、Focus Mode、tmux 原生集成、多同步通道、脚本 / 插件系统 | **未见同类源码** | 在 `src/client/components/` 与 `src/app/` 下未检索到对应实现；终端命令自动补全未做专项核验（数据库 SQL 补全另有实现），如需二次确认请架构师补检索 |

---

## 3. 借鉴价值评估

优先级定义：**P0 = 必须做（本次需求核心）**；P1 = 应该做（高性价比增强）；P2 = 可做可不做 / 暂不做。

| 功能 | WindTerm 形态 | electerm 现状 | 借鉴价值 | 理由 | 落地复杂度 | 优先级 |
|---|---|---|---|---|---|---|
| 导入 WindTerm 书签 | `user.sessions` JSON；作者建议脚本转换、无 GUI 导出 | 已有书签导入基建，但不识别 WindTerm 形状（`bookmark-upload.js:32-198`） | **高** | 用户明确诉求；迁移成本直接决定新用户留存；复用既有去重 / 分批路径 | 中 | **P0** |
| 导入 WindTerm 快速命令 | `quickbar.config` JSON；label / text / group / uuid / type | 已有 quickCommands JSON 导入，字段形状不同（`quick-command-transport-mod.jsx:8-50`） | **高** | 与书签导入同源诉求；分组映射可用既有 `labels` 机制（`quick-command-groups.js:16-39`） | 中 | **P0** |
| 显式选择 profiles 目录（一次向导读两个文件） | 复制目录即迁移；凭据加密 + 主密码；路径不唯一 | 现有导入以单文件为主 | 高 | 路径猜解不可靠；目录选择是导入能稳定工作的前提，实证样本已有 107 书签 / 56 快速命令 | 中 | **P0**（架构方案已定） |
| QuickBar 转义序列解码（`\r \n \xHH \cx` 等） | 官方文档明确支持；样本中 `quick.text` 常以真实 `\r` 结尾 | 步骤模型只发文本 / 按键 / 等待 / 提示（`quick-command-steps.js:35-76`）；未见 `\cx` 解析器 | 高 | **不解码则导入的命令不可用**（Ctrl+C / Enter 语义丢失）；属导入正确性而非增强 | 中 | **P0**（由 P1 上调） |
| 快速命令 group → labels 映射 | QuickBar 支持多组同时显示 | labels 多标签（`quick-command-groups.js:16-39`） | 中 | 语义接近，映射自然；不是新功能 | 低 | P0（随导入一起） |
| 会话分组继承认证 | 作者明确表示会让 UI 复杂化，未确认实现 | 未见组级认证字段 | 低 | 上游自己都没做；引入会改变 electerm 数据模型 | 高 | P2 / 不做 |
| 同步输入（多通道） | 最多 4 个同步通道（官方 Sync Input 文档） | 已实现单组广播 + 一次性发送、生产机保护（`term-broadcast.js:1-190`） | 低 | 核心能力已对齐；多通道是低频高级需求，UI / 状态管理成本明显 | 高 | P2 |
| 分屏 / 多标签 / 布局恢复 | 分屏、标签着色、重启恢复布局 | 分屏与比例持久化已有（`layout.jsx:25-73`）；布局恢复仅部分核验 | 低—中 | 不做重复建设；仅补齐「恢复上次布局」的验证缺口 | 中 | P2（仅核查） |
| 命令面板 | Command palette | 已有 Ctrl/Cmd+K（`command-palette/index.jsx:1-61`） | 低 | 已对齐 | — | 不做 |
| SFTP / 本地文件管理 / 拖拽传输 | 集成 SFTP、SCP、本地文件管理、X/Y/ZModem | SFTP 面板、地址书签、ZModem / XModem / trzsz 已有 | 低 | 已对齐，且 electerm 额外有数据库 / VNC / RDP 等 WindTerm 没有的能力 | — | 不做 |
| Tmux 原生集成 | session/window/pane 映射进原生 UI | 无 | 中（小众） | 与 Electron xterm 架构差异大、维护成本高；目标用户占比小 | 极高 | P2 / 不做 |
| Free Type Mode / Vim 双模式 / Focus Mode | WindTerm 差异化交互 | 无 | 低 | 属输入模型层改造，回归成本高，收益未验证 | 高 | 不做 |
| 脚本 / 宏 / 插件系统 | 仅见 roadmap，交付状态待确认 | 有 triggers / OneKey 类自动化（`trigger-editor.jsx:1-56`） | 低 | 上游尚未坐实；electerm 已有触发器，够用 | 高 | 不做 |
| 原生 C 性能路线 | 官方基准强调低内存 / 低延迟 | Electron + React（项目默认技术栈） | 低 | 架构路线不可借鉴，只能借鉴具体优化手法 | 极高 | 不做 |

### 3.1 建议优先级排序

1. **P0**：显式选择 profiles 目录的单一导入向导；WindTerm 书签与快速命令导入；group → labels 映射；QuickBar 转义序列解码；凭据留空 + 预览提示；幂等去重 / 分批 / 整体回滚。共用「目录读取 → 形状识别 → 映射 → 预览 → 复用既有导入任务」链路。
2. **P1**：编码回退（GB18030）与带注释 JSON 的保守兼容、多 profile 选择、覆盖同 id 的显式开关（需用户确认）。
3. **P2 / 暂不做**：多同步通道、布局恢复补齐、tmux 集成。
4. **明确不做**：Vim 双模式 / Free Type Mode / Focus Mode、脚本插件系统、原生性能路线；命令面板 / SFTP / 分屏等已对齐能力不重复投入。

### 3.2 法律与维护约束

- WindTerm 已发布源码为 Apache-2.0（官方 README `README.md:8-10`、`src/LICENSE:1-4`）；从纯许可角度可改编并保留版权头，但本项目纪律是「GPL 系仅参考交互，禁止拷贝代码」（`AGENTS.md:79`）。**本案只解析其公开 JSON 数据格式，不拷贝其任何代码**，按最保守方式执行。
- 项目是部分开源（README `README.md:20-24`），GUI 主程序源码未完全开放，**无法照搬实现**，只能按外部可观察行为与配置格式做互操作。
- 任何借鉴都要评估跨平台（Windows / macOS / Linux 路径差异，见 issue #161 的 macOS 路径评论）与长期维护成本；这也是不做 Vim / tmux / 多通道的原因。

---

## 4. 「导入 WindTerm 书签与快速命令」产品定义

### 4.1 产品目标

1. WindTerm 用户从 WindTerm 迁到 electerm 时，**无需手工重建**书签与快速命令。
2. 导入过程**不破坏**既有数据，重复导入结果幂等。
3. 用户能**看懂导入结果**（成功 / 跳过 / 失败数量与原因），失败可补救。

### 4.2 用户故事

1. 作为 WindTerm 老用户，我想在书签工具栏点「导入 WindTerm」并选中 profiles 目录，在预览里一次看到全部书签和快速命令，这样我不必逐台手敲 host / 端口，也不用在两个文件之间来回选。
2. 作为 WindTerm 老用户，我想导入快速命令后 `Ctrl+C`、回车等控制字符语义仍然正确，这样我常用的运维命令不是「看起来导入了但不能用」。
3. 作为已有大量 electerm 书签的用户，我想重复导入同一 profiles 目录不会产生副本，这样我可以放心重试。
4. 作为运维人员，我想导入时 WindTerm 里加密的**用户名、密码、私钥**都留空并在预览里提示我补填，这样凭据不会被错误迁移或泄漏。
5. 作为导入了几千条书签的用户，我想看到进度并能取消，取消后数据完全回到导入前状态，这样导错了也能安全停下。

### 4.3 范围

| 范围内（P0） | 范围外（明确不做） |
|---|---|
| 用户显式选择 profiles 目录；单一向导只读解析 `terminal/user.sessions` 与 `terminal/quickbar.config` | 解密 WindTerm master-password 保护的凭据（`onekeys.config`） |
| 映射到 electerm 书签 / 带来源前缀的分组、quickCommands / labels | **自动猜路径 / 启动后台扫描**（路径不唯一，必须用户显式选择） |
| QuickBar 转义序列解码（含末尾 `\r` 的 Enter 语义） | 导入 WindTerm 的 UI 主题、键位、全局设置、日志、会话级自动执行脚本 |
| 预览（新增 / 跳过 / 不支持三态）+ 逐条勾选 + 追加式导入 + 幂等去重 + 结果汇总 | 覆盖既有书签 / 快速命令（P0 显式不支持；P1 加确认开关） |
| 分批、进度、取消、整体回滚、错误处理 | 导入 PuTTY / OpenSSH / Xshell 等其他客户端格式（electerm 已有 SSH config 导入）；Web 版入口（仅桌面版可用） |

### 4.4 验收标准（可测）

| 编号 | Given / When / Then |
|---|---|
| AC-1 | Given 用户显式选择的 profiles 目录含合法 `terminal/user.sessions`，When 进入预览，Then 解析成功并列出每条书签的新增 / 跳过 / 不支持状态；`session.label / protocol / target / port / group` 被映射，凭据字段留空（AC-7）。字段映射见架构文档 §4.1。 |
| AC-2 | Given 同目录含合法 `terminal/quickbar.config`，When 进入预览，Then 生成 `name / commands[0].command / labels` 齐备的 quickCommands；`quick.group → labels`，`quick.uuid` 作为幂等溯源键，且文本按官方转义表解码后再写入。 |
| AC-3 | Given 已导入过同一 profiles 目录，When 再次导入，Then 不新增重复项，提示「跳过 N 条」；判重键为 `importedFrom:'windterm' + windtermUuid`，缺失时用「名称 + 同连接」（书签）与「name + 第一条 command」（快速命令）兜底。 |
| AC-4 | Given 本地已有同名书签 / 同名快速命令，When 导入，Then 默认**追加并存 + 跳过完全重复**，绝不静默覆盖；P0 不提供覆盖选项（UI 灰掉并说明原因）。 |
| AC-5 | Given 导入项 ≥ 200 条，When 导入中，Then 显示进度、界面保持响应、可取消；取消后**整体回滚**到导入前状态（见 AC-9）。 |
| AC-6 | Given UTF-8（无 BOM 或有 BOM）JSON，When 导入，Then 正常解析；Given 含 U+FFFD 替换符，Then 允许 GB18030 回退并在 UI 标出所用编码；Given 非法 JSON / 未知形状 / 单文件 > 5 MB，Then 明确报错且不写入任何数据（参考 `parse-bookmark-import.js:25-30,60` 的显式报错策略）。 |
| AC-7 | Given WindTerm 的 `onekeys.config` 中 `auth` / `expect.username` / `expect.password` 为密文，When 导入，Then **username / password / privateKey / authType 全部留空或取默认值**，不读取、不解密、不把密文原样落库；预览顶部固定警告「凭据已加密，需手工补填」，结果里给出需补填计数。 |
| AC-8 | Given 导入结束，When 查看结果，Then 能看到「新增 / 跳过 / 失败」三类计数；不支持项（如非 `Send Text`、非 SSH/Shell 协议）在预览中逐条列出原因。 |
| AC-9 | Given 解析失败、导入中途异常或用户取消，When 检查本地数据，Then 书签 / 分组 / 快速命令与导入前**完全一致**（整体快照回滚），watchers 恢复并 reseed，不留下「只有分组没有书签」的空壳数据（参考 `import-task.js:150-160` 的 `onAbort` 语义）。 |
| AC-10 | Given 导入的 WindTerm 组名为 `<原名>`，When 落库，Then 创建 `WindTerm · <原名>` 分组（空组名→`WindTerm · 未分组`），**不并入**用户既有同名组；重复导入同一来源时复用已标记 `importedFrom:'windterm'` 的同名来源组并去重引用（依据架构设计 §3.3）。 |

### 4.5 边界规则

| 边界 | 产品约定 |
|---|---|
| 冲突 | 默认追加 + 去重跳过；不覆盖；覆盖选项 P0 显式不支持。重复定义见 AC-3 / AC-4。 |
| 分组命名 | 一律加 `WindTerm · ` 前缀，不并入用户既有组；重复导入复用带来源标记的同名组（AC-10）。 |
| 编码 | UTF-8 优先（容忍 BOM）；出现 U+FFFD 时允许 GB18030 回退并在 UI 标出；仍失败则明确报错、不写入；不承诺支持所有带注释 JSON 变体（P1）。 |
| 大文件 | 分批（200 / 批，`bookmark-upload.js:101`）；进度、取消、watchers 暂停 / 恢复（`import-task.js:73-118`）；单文件 > 5 MB 拒绝（架构设计 §3.2）。 |
| 加密凭据 | 不读取 `onekeys.config`、不解密；username / password / privateKey / authType 留空，预览与结果均提示手工补填（AC-7）。 |
| 未知字段 | 不伪造语义：`session.icon`、`ssh.identityFilePath.linux`、`session.autoExecution` 等不导入；无法识别的协议 / `quick.type` 计为「不支持」并在预览列出（架构设计 §4.1 / §4.2）。 |
| 空分组 / 孤儿书签 | 不允许产生不可见数据：无分组的书签归入 `WindTerm · 未分组`（AC-10）。 |
| 多 profile / 路径 | P0 由用户显式选择 profiles 目录，只读固定相对路径；不猜路径、不递归扫盘。多 profile 选择留 P1。 |
| 平台 | Web 版入口禁用并 tooltip 说明「仅桌面版可用」；不新增 IPC。 |
| 错误语言 | 错误提示复用现有通道（`message.warning` / `store.onError`），不另造；新增文案进 `src/app/common/locales-extra.js`（架构设计 §1.3）。 |

---

## 5. 待确认问题（交架构师 / 用户）

> **2026-11-23 用户确认收口**：用户已从本机实证并拍板——Q1/Q2 按本机样本（WindTerm 2.7.0 / Deepin 25 / `default.v10`；protocol 仅 SSH 106 + Shell 1、quick.type 全 Send Text、分组扁平单层）；Q4 已定（显式选 profiles 目录）；Q7 明确 **P1 再做**（P0 只跳过不覆盖）。下表中这些项状态更新为「已闭合」。仅 Q8 的非 UTF-8 / 带注释 JSON 留 P1 样本驱动。


| # | 问题 | 影响 | 现状 |
|---|---|---|---|
| Q1 | `user.sessions` / `quickbar.config` 的完整枚举与版本差异（`default.v10` 是否变化） | 字段映射表 | ✅ **已闭合（用户确认按本机样本）**：WindTerm 2.7.0（`dpkg -l`）/ Deepin 25 / `default.v10`（唯一 profile）；protocol 仅 SSH 106 + Shell 1，quick.type 全 `Send Text`；完整枚举与 vN+ 目录作为 P1 样本驱动防御，不阻塞 P0 |
| Q2 | `quick.group` 的形态、`quick.type` 枚举 | group → labels 映射准确性 | ✅ **已闭合（用户确认）**：`quick.group` 单层字符串（56/56，4 种值），`quick.type` 全 `Send Text`；无嵌套分组 |
| Q3 | 认证字段密文是否可安全迁移 | AC-7 的提示文案与落库策略 | **已定**：不迁移。样本 `onekeys.config` 8 项中 `auth` 为 192/216 字符 base64 状密文，`expect.username/password` 为加密 JSON 串（架构设计 §2.2） |
| Q4 | 整目录导入 vs 单文件 | P0 范围 | **已定**：用户显式选择 profiles 目录 + 单一向导（架构设计 §3.1）；不做路径猜解 |
| Q5 | WindTerm 是否在其他版本提供了 GUI 导出（issue #161 是 2021 年的结论） | 是否需要支持导出文件 vs 原始配置 | 待确认；2.7.0 发布说明未核验 |
| Q6 | electerm「恢复上次会话与布局」的完成度 | §3 表格中该项标注「部分核验」 | 架构师补检索 `src/app/lib/last-state.js` 等即可 |
| Q7 | 用户是否期望「覆盖同 id」选项 | 影响 P0 交互范围 | ✅ **已闭合**：用户明确 **P1 再做**；P0 维持「追加 + 跳过、UI 灰掉并说明」，P1 加显式确认开关 |
| Q8 | 非 UTF-8 配置（Windows 中文环境）与带 `//` 注释的 JSON | 编码兼容边界 | ⚠️ **唯一未闭合，P1 样本驱动**：用户 OS 为 Linux（Deepin 25），本机样本 UTF-8 无 BOM；架构方案保留 GB18030 回退与保守去注释，不承诺全部变体 |

---

## 6. 来源清单

### 官方 / 一手
- WindTerm README（Features / License / Roadmap）：https://github.com/kingToolbox/WindTerm （本地读取：`https://raw.githubusercontent.com/kingToolbox/WindTerm/master/README.md`）
- WindTerm `src/LICENSE`（Apache-2.0）：https://raw.githubusercontent.com/kingToolbox/WindTerm/master/src/LICENSE
- WindTerm 仓库元数据（`license: null`、默认分支 master）与最新版本（2.7.0 / 2025-03-11）：GitHub REST API
- WindTerm 官方功能文档 QuickBar：https://kingtoolbox.github.io/2020/08/22/quickbar/
- WindTerm 官方功能文档 Sync Input：https://kingtoolbox.github.io/2021/05/27/sync-input
- WindTerm 官方功能文档 Tmux Integration：https://kingtoolbox.github.io/2025/01/05/tmux-integration/
- 作者关于配置路径 / JSON 格式 / 加密 / PuTTY / OpenSSH 导入的回复：https://github.com/kingToolbox/WindTerm/issues/161
- electerm 源码与 `AGENTS.md`：本地仓库 `/media/dp25/DATA/deb/fcitx5-deb/github/electerm`
- 架构师本机实测样本与导入设计（用于 §0 第 6 条、§4 修订）：`docs/windterm-analysis/windterm-import-design.md:74-125,148-198`

### 二手 / 仅作补充（未作为关键结论依据）
- NyaTerm Quick Commands 文档（提到 WindTerm `quickbar.config` 字段线索）：https://nyaterm.app/en/docs/guide/quick-commands
- A Quicker and Better Terminal for DevOps（功能归纳）：https://readmedium.com/a-quicker-and-better-terminal-for-devops-70670468a221
- 未采信 `windterm.io` / `windterm.com.cn` 等站点的功能宣称：未证实为项目官方渠道，且与仓库 README 存在版本描述差异。
