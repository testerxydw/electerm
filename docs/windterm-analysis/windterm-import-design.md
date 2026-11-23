# electerm 导入 WindTerm 书签与快速命令 · 技术设计

> 作者：高见远（架构师） · 日期：2026-11-23
> 范围：仅**调研 + 技术设计**，不含实现代码，不含产品竞品分析。
> 事实纪律：electerm 侧所有"现状"结论均给出源码 `file:line`；WindTerm 侧区分「官方来源」「本机真实样本」「待确认」三类证据，不把推测写成事实。
> 本机样本路径：`~/.wind/profiles/default.v10/terminal/`（只读查看，未复制、未外传凭据内容）。
> **2026-11-23 用户确认收口**：用户已从本机读取并拍板——WindTerm 版本 2.7.0（`dpkg -l`：`ii windterm 2.7.0 amd64`）、OS Deepin 25 x86_64、profiles 子目录 `default.v10`（唯一 profile）、协议/类型仅见样本中的 SSH+Shell / Send Text、无嵌套分组。§2.3 中对应的 4 项由「待确认」升为「本机实证闭合」；「覆盖同名」选项用户明确 **P1 再做**（P0 维持只跳过不覆盖）。剩余待确认仅非 UTF-8 / 带注释 JSON 两类，按既有回退策略处理。
> **2026-11-23 增量升级（P0 增强）**：用户决策把「凭据导入」提升为 P0——在向导中提供**可选**「WindTerm 主密码」输入框；输入则尝试解密导入凭据，**留空则等价原 P0 行为**（凭据全部留空、提示手工补填）。team-lead 已在本机真实样本完成解密 Spike（8/8 正例、错误密码 0/8、书签引用的 6 个 UUID 全可解），事实直接采信、不重跑。完整增量设计见 `docs/windterm-analysis/windterm-credential-import-design.md`，本文 §14 为摘要；下文凡「凭据一律不导入」的表述均按此决策理解。

---

## 0. 结论速览（TL;DR）

| 项 | 结论 |
|---|---|
| electerm 存储 | 书签/分组/快速命令都是渲染层 manate store 中的数组（`bookmarks` / `bookmarkGroups` / `quickCommands`），由 `store/watch.js` 自动 diff 后写入主进程 NeDB，**不需要新增持久化通道**（`src/client/store/watch.js:22-59`、`src/client/common/db.js:19-22,46-52`）。 |
| 现成导入模式 | 书签文件导入（`src/client/components/tree-list/bookmark-upload.js:32-55,99-176`）、快速命令导入（`src/client/components/quick-commands/quick-command-transport-mod.jsx:11-42`）、SSH config 「先预览再落库」（`src/client/components/ssh-config/load-ssh-configs.jsx:38-65`）三个先例可直接复用。 |
| 文件读取边界 | 目录/文件选择走主进程 `dialog.showOpenDialogSync`（`src/app/preload/preload.js:19-24` → `src/app/lib/ipc.js:742-755`）；文件内容走既有 `window.fs.readFile`（UTF-8，`src/app/lib/fs.js:394-396`）与 `readFileAsBase64`（`src/app/lib/fs.js:397-402`）。**不新增 IPC、不新增依赖**。 |
| WindTerm 格式 | 官方确认：`profiles/default.v10/terminal/user.sessions`（会话）与 `quickbar.config`（快速命令）均为 JSON（<https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-900085446>）；维护者另确认 `user.sessions` 是 "very simple json format"（<https://github.com/kingToolbox/WindTerm/issues/331>）。本机 v10 样本实测为「对象数组」。 |
| 关键限制 → **P0 增强** | WindTerm 把账号/密码放在 `onekeys.config` 的加密字段里（`auth` 为 base64 状密文，`expect.username`/`expect.password` 为加密 JSON 串）。**原结论「凭据一律不导入」已由用户决策升级**：Spike 已证实在用户授权主密码下 `auth` 可解（salt = `user.config: application.fingerprint` 的 UTF-8 原文；PBKDF2-SHA3-512/100000/48B → key 32B + iv 16B；AES-256-CBC）。现方案为**可选导入**：输入主密码则解密并经 Vault 封存后导入；**留空则凭据全部留空、提示手工补填（等价原 P0）**。`expect.*` 仍不导入。详见 §14 与增量设计文档。 |
| 方案 | 单一「导入 WindTerm 配置」向导：用户选 profiles 目录 → 只读解析两个 JSON → 映射成 electerm 结构 → 预览/勾选/冲突提示 → 确认后用 `runImportTask` 分批写 store → 既有 watcher 自动落库。 |

---

## 1. 现状核验（源码 file:line，不用文档/记忆）

### 1.1 书签

| 结论 | 证据 |
|---|---|
| 集合名与 store key：`bookmarks` / `bookmarkGroups` / `quickCommands` 都是 `settingMap` 成员 | `src/client/common/constants.js:145-156` |
| SSH 书签字段（title/host/port/username/password/privateKey/authType/encode/color/icon/quickCommands 等） | `src/app/common/bookmark-zod-schemas.js:44-92`（客户端镜像 `src/client/common/bookmark-schemas.js:53-84`） |
| 书签可挂 `quickCommands: [{name, command}]`，但那是**会话级**快捷命令，不等同全局快速命令 | `src/app/common/bookmark-zod-schemas.js:8-11,79` |
| 分组是独立集合，靠 `bookmarkIds` / `bookmarkGroupIds` 建树；默认分组 id 为 `default` | `src/client/store/bookmark-group.js:21-27,103-169`；`src/client/common/constants.js:23` |
| 批量写入口 `addBookmarks`（默认跳过重复，`force` 不判重） | `src/client/store/bookmark.js:80-91` |
| 判重口径：**同名 + 同连接**（不是仅 host），SSH 缺省端口 22、缺省用户名 root | `src/client/common/bookmark-dedup.js:1-12,24-46,76-104` |
| SSH config 导入先例：新建固定分组 `sshConfig`、打 `importedFrom` 来源标记、按 host/port/user 去重 | `src/client/store/bookmark.js:137-175`；`src/client/common/ssh-config-import.js:13-30,52-80` |
| 文件导出现状：工具栏导出 `{bookmarkGroups, bookmarks}` JSON | `src/client/components/tree-list/bookmark-toolbar.jsx:38-45`；另有按选择集导出的弹窗 `src/client/components/bookmark-export/export-bookmarks-modal.jsx:79-98` |
| 导入形状归一化已有纯函数：裸数组 / `{bookmarks,bookmarkGroups}` / 单书签对象，其他形状显式报错 | `src/client/common/parse-bookmark-import.js:1-13,42-61`（新增导入的"形状校验"应复用其口径思路，不另造一套） |

### 1.2 快速命令

| 结论 | 证据 |
|---|---|
| 存储集合：`store.quickCommands`，初始为 `[]` | `src/client/store/init-state.js:233`；`src/client/common/constants.js:150` |
| 单条结构由表单落定：`{id, name, commands, inputOnly:false, labels, shortcut}` | `src/client/components/quick-commands/quick-commands-form-elem.jsx:58-105` |
| `commands` 是步骤数组；无 type 的步骤按 command 处理，缺省 `delay=100ms`、缺省回车由 `inputOnly` 反推 | `src/client/common/quick-command-steps.js:14-33,35-76` |
| 表单对旧数据兼容：单 `command` 字段会补成一个命令步骤 | `src/client/components/quick-commands/quick-commands-form-elem.jsx:128-150` |
| 写入口 `addQuickCommand` / `editQuickCommand` / `delQuickCommand` | `src/client/store/quick-command.js:193-206` |
| 导入先例：读 JSON 数组、按 id 过滤、用 `runImportTask` 分批 push | `src/client/components/quick-commands/quick-command-transport-mod.jsx:11-42` |
| 入口在快速命令列表工具栏 | `src/client/components/quick-commands/quick-commands-list.jsx:174` |
| labels 与全局标签联动（`store.quickCommandTags`） | `src/client/components/quick-commands/quick-commands-form-elem.jsx:31`；`src/client/store/quick-command.js:342-355` |
| labels 分组展示已有纯函数，无标签项排在末尾 | `src/client/common/quick-command-groups.js:1-8,16-39`（WindTerm `quick.group` → `labels` 后可直接被现有面板识别） |

### 1.3 导入/导出通道与落库时机

| 结论 | 证据 |
|---|---|
| 文件选择器是通用组件，返回 `{filePath}`（web 端返回 `{fileContent,fileName}`） | `src/client/components/common/upload.jsx:14-40` |
| 书签导入已支持按扩展名/形状分流（Navicat `.ncx`、DBeaver `data-sources.json`、electerm 原生） | `src/client/components/tree-list/bookmark-upload.js:40-55` |
| 大批量导入统一走 `runImportTask`：分批 200、暂停 watcher、可取消、`onAbort` 回滚对齐快照 | `src/client/common/import-task.js:46-71,73-88,115-160`；调用例 `src/client/components/tree-list/bookmark-upload.js:99-176` |
| **落库是自动的**：store 数组变化 → `autoRun` diff → `insert/update/remove` → `dbAction` IPC → 主进程 NeDB | `src/client/store/watch.js:22-59,85-94`；`src/client/common/db.js:19-22,59-69,92-107` |
| 同步（sync）也复用同一批数组：`dbNamesForSync` 包含 bookmarks/bookmarkGroups/quickCommands | `src/client/common/db.js:27-52`；同步触发点 `src/client/store/watch.js:71-82` |
| 新增 i18n key 的正规位置（外部语言包不可改） | `src/app/common/locales-extra.js:1-17` |

### 1.4 主进程 vs 渲染层边界

| 能力 | 层 | 证据 |
|---|---|---|
| 选目录/文件 | 主进程 dialog，preload 暴露 `openDialog` | `src/app/preload/preload.js:19-24`；`src/app/lib/ipc.js:742-755`（含 sender 校验与上次目录记忆） |
| 读本地文件 | 主进程 fs，白名单暴露给渲染层 | `src/app/common/constants.js:53-54`（`readFile`/`writeFile`）；`src/app/lib/ipc-sync.js:122-156`；`src/app/lib/fs.js:394-402`（`readFile` 固定 UTF-8，`readFileAsBase64` 返回原始 base64） |
| 解析 / 映射 / 去重 / UI | 渲染层（纯逻辑与组件分离） | `src/client/common/bookmark-dedup.js:1-12`；`src/client/common/ssh-config-import.js:1-11`（纯函数不碰 store） |

> **设计约束**：解析器不引 React、不碰 store；只在 `store/windterm-import.js` 里做批量写入；不新增 IPC handler，不直接写 NeDB，不手工调 `insert/update`（交给既有 watcher）。

---

## 2. WindTerm 调研（证据分级）

### 2.1 官方来源

| 事实 | 来源 |
|---|---|
| 配置数据是 JSON，会话在 `profiles\default.v10\terminal\user.sessions`，快速命令在 `profiles\default.v10\terminal\quickbar.config`；作者明确说"可写脚本在 WindTerm 与其他客户端间转换配置" | 维护者 kingToolbox，2021-08-17：<https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-900085446> |
| `user.sessions` 是 "very simple json format"，可写脚本批量转换 | 维护者 kingToolbox，2021-12-03：<https://github.com/kingToolbox/WindTerm/issues/331> |
| 从 2.4.0 Prerelease 1 起支持指定 profiles 存储路径（因此**不能假定唯一默认路径**） | 维护者 kingToolbox，2022-03-21：<https://github.com/kingToolbox/WindTerm/issues/161> |
| macOS 实际路径示例 `/Users/xxxx/.wind/profiles/default.v10/terminal` | 用户 skinnyshy，2025-05-10：<https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-2868322806> |
| QuickBar 单条命令可配置 label / text to be sent / icon；发送文本支持 `\0 \a \b \t \n \v \f \r \\ \nnn \xHH \uHHHH \cx \mx` 等转义；`\003`/`\x03`/`\u0003`/`\cc`/`\c-c` 均表示 Ctrl+C | 官方文档：<https://kingtoolbox.github.io/2020/08/22/quickbar/> |
| 第三方交叉印证：NyaTerm 的 WindTerm 导入读取 `quick.label/text/group/uuid/type`，并把 `Send Text` 映射为「追加到输入行（不自动回车）」以避免误执行；路径示例含 `~/.wind/profiles/default.v10/terminal/quickbar.config` 与 Windows 用户目录同构路径 | <https://nyaterm.app/en/docs/guide/quick-commands#import-from-windterm>（第三方实现参考，字段以本机实测为准） |
| WindTerm 许可证：已发布源码（除 `thirdparty` 目录）为 **Apache-2.0**，仓库内 `src/LICENSE` 为 Apache License 2.0；根 LICENSE 缺失，GitHub API `license` 字段为 null | 官方 README License 节：<https://raw.githubusercontent.com/kingToolbox/WindTerm/master/README.md>；<https://raw.githubusercontent.com/kingToolbox/WindTerm/master/src/LICENSE> |
| 凭据随 profiles 复制但保持加密，需要主密码 | 维护者 kingToolbox：<https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-900085446> |

**路径结论（重要）**：WindTerm 的 profiles 根目录可由用户/安装方式改变（安装目录旁 `.wind/profiles`、用户主目录 `~/.wind/profiles`、自定义目录都出现过）。因此**入口设计为用户显式选择 profiles 目录（`openDirectory`），不做路径猜解式静默导入**；最多在对话框里给出候选提示，不自动读取。

### 2.2 本机真实样本（只读，默认 v10）

目录树（本机 `~/.wind/profiles/default.v10/`）：

```text
user.config
global/reopen.history
terminal/user.sessions      48,002 B
terminal/quickbar.config    21,129 B
terminal/onekeys.config      4,552 B
terminal/session.config        105 B
terminal/ssh/known_hosts     2,897 B
terminal/reopen.history      7,068 B
terminal/schemes/
```

结构核验（只统计键名/类型/分布，**未记录任何 host、用户名、密码或命令正文**）：

| 文件 | 根结构 | 字段（出现次数 / 总数） | 取值分布 |
|---|---|---|---|
| `user.sessions` | JSON 数组，107 项，每项为扁平对象 | `session.uuid` 107/107 (str)、`session.label` 107/107 (str)、`session.protocol` 107/107 (str)、`session.target` 107/107 (str)、`session.icon` 107/107 (str)、`session.group` 106/107 (str)、`session.oneKey` 106/107 (str)、`session.port` 106/107 (int)、`ssh.verifyServerFingerprint` 106/107 (bool)、`session.autoExecution` 9/107、`session.autoExecutionDelay` 6/107、`filer.autoSyncTerminalFolder` 4/107、`ssh.sftp` 3/107、`ssh.identityFilePath.linux` 2/107、`ssh.sysmon` 1/107、`process.arguments` / `process.workingDirectory` / `session.system` 各 1/107 | `session.protocol`：SSH 106、Shell 1；`port`：22 ×105、30000 ×1、缺失 ×1；`session.target` 样本中均**不含 `@`**，仅含主机或路径；`session.group` 样本中均为单层名，无 `/`、`\` 分隔符 |
| `quickbar.config` | JSON 数组，56 项 | `quick.group` 56/56 (str)、`quick.icon` 56/56 (str)、`quick.label` 56/56 (str)、`quick.type` 56/56 (str)、`quick.uuid` 56/56 (str)、`quick.text` 55/56 (str) | `quick.type` 全部为 `Send Text`；`quick.text` 常见**真实结尾 `\r`（回车）**，也出现转义串 `\\n` 后接 `\r`（与官方 QuickBar 转义表一致） |
| `onekeys.config` | JSON 数组，8 项 | `name` / `type` / `uuid` / `auth` / `expect.username` / `expect.password`（均 str） | `type` 全为 `SshOneKey`；`auth` 长度 192 或 216、base64 状；`expect.username`/`expect.password` 形如加密 JSON 串 `{"alias.…":…}` → **不可还原为明文，继续不导入**。注：Spike 已证实 `auth` 在用户授权主密码下可解密（只导 `auth` 解出的 `Password`/`PasswordEnabled`/`session.user`/`session.oneKeyType`），详见增量设计文档 §1。 |

编码：两个 JSON 均为 UTF-8，**无 BOM**，LF 换行。

### 2.3 明确标注「待确认」

### 2.3 待确认项与实证闭合状态（2026-11-23 用户确认后更新）

| 项 | 状态 | 结论 / 证据 |
|---|---|---|
| WindTerm 版本 / OS | ✅ **本机实证闭合** | 2.7.0（`dpkg -l`：`ii windterm 2.7.0 amd64`，安装于 `/opt/apps/windterm/files/WindTerm`）、Deepin 25 x86_64。官方最新版即 2.7.0（2025-03-11，`releases/latest` API）。 |
| 新版 profiles 目录是否仍叫 `default.v10` | ✅ **本机实证闭合** | 本机 profiles 下唯一 profile 为 `default.v10`；官方 2.7.0 release 全文未见目录版本变更；官方 issue 路径示例也停留在 v10。实现仍保留"路径里含 `profiles/default.vN*/terminal`"的宽松探测与找不到时的明确报错，作为跨版本防御，不作为待确认。 |
| `session.protocol` / `quick.type` 完整枚举 | ✅ **本机实证闭合（按样本）** | 用户确认按本机样本即可：protocol 仅 `SSH` 106 / `Shell` 1，quick.type 全 `Send Text` 56。首版映射这两种协议 + `Send Text`，其余显式跳过并在预览列出"不支持 + 原因"。 |
| 嵌套分组如何序列化 | ✅ **本机实证闭合** | 本机 `session.group`（9 种）与 `quick.group`（4 种）全为单层字符串，无 `/` `\` 层级分隔符（`9600-112.53` 的点号是名称字符）。用户确认无嵌套分组。首版按扁平组名建组。 |
| `session.target` 是否可能出现 `user@host` / IPv6 / URL | ⚠️ 保持防御 | 本机样本 `target` 均不含 `@`（仅主机或路径）。解析仍做防御性拆分（含 `@` 则拆出 username 并标注"推测值需核对"），不作为既定事实。 |
| 非 UTF-8 配置（Windows 中文环境） | ⚠️ 未闭合（P1 样本驱动） | 本机样本 UTF-8 无 BOM；用户 OS 为 Linux，无 Windows 样本。保留 GB18030 回退 + 手工重选编码；出现 U+FFFD 时触发，UI 标出所用编码。 |
| 带 `//` 注释的 JSON | ⚠️ 未闭合 | 官方称 json；采用"严格 JSON 优先 + 保守去注释回退"，不承诺支持所有变体。 |
| **覆盖同名**选项 | ✅ **产品决策闭合** | 用户明确 **P1 再做**。P0 维持"追加 + 去重跳过、绝不静默覆盖"，UI 灰掉并说明。P1 再加显式确认开关。 |

---

## 3. 实现方案概述

### 3.1 入口形态

| 决策 | 方案 |
|---|---|
| 放哪里 | ① 书签侧栏工具栏 `BookmarkToolbar` 的「更多」菜单与按钮组（紧邻现有 import / loadSshConfigs，`src/client/components/tree-list/bookmark-toolbar.jsx:108-127,164-176`）；② 快速命令列表工具栏（`src/client/components/quick-commands/quick-commands-list.jsx:174`）。两处都只做一件事：置 `store.showWindtermImportModal = true`。 |
| 弹窗 | 单个全功能向导 `WindtermImportModal`，挂在 `src/client/components/main/main.jsx`（与 `LoadSshConfigs` 同模式，`src/client/components/main/main.jsx:55,493`；状态位参照 `showSshConfigModal`，`src/client/store/init-state.js:302`）。避免两个入口各写一套解析。 |
| 用户怎么选 | 主进程原生目录对话框 `window.api.openDialog({ title, properties: ['openDirectory', 'showHiddenFiles', 'dontAddToRecent'] })`（`src/app/preload/preload.js:19-24`、`src/app/lib/ipc.js:742-755`）。选定目录后**只读**读取固定相对路径 `terminal/user.sessions` 与 `terminal/quickbar.config`；不递归扫盘。**原行为「不读 `onekeys.config`」仅在用户留空主密码时成立**；P0 增强下若用户输入主密码，才额外只读 `user.config` 与 `terminal/onekeys.config`，且只抽 `application.fingerprint` / `uuid` / `auth`（`expect.*` 在渲染层剥离）。 |
| Web 版 | `window.api.openDialog` / 本地目录不存在 → 入口禁用并 tooltip 说明"仅桌面版可用"；`window.pre`/`window.fs` 由桌面预加载注入，web 端走另一套初始化（`src/client/common/pre.js:1-39`、`src/client/common/fs.js:1-17`），因此必须显式降级。 |

### 3.2 解析时机与校验

1. **点击「选择目录」后才解析**（不在 app 启动时自动读，不做后台扫描）。
2. 读取前检查文件存在与大小：单文件 > 5 MB 拒绝（本机样本 48 KB / 21 KB），报错带文件名。
3. 编码：`readFile`（UTF-8）优先；若出现 U+FFFD 替换符，再用 `readFileAsBase64` + `TextDecoder('gb18030')` 回退；弹窗内允许重新选择编码重解析。
4. JSON：`JSON.parse` 优先；失败后用保守去行注释/块注释/尾逗号再试（只处理字符串字面量之外的注释，避免误伤命令文本）；仍失败则展示文件名 + 解析错误位置，**不猜字段**。
5. 形状校验：顶层必须是数组，元素必须是对象且至少含 `session.uuid/label/protocol/target` 或 `quick.uuid/label/text`；否则按"格式不支持"报错，提示用户提供版本/样本。
6. 解析结果先生成**只读计划（ImportPlan）**，不触碰 store。

### 3.3 预览与冲突策略

| 项 | 策略 |
|---|---|
| 预览内容 | 两个 Tab：书签（标题/目标/协议/目标分组/状态）、快速命令（名称/命令摘要/labels/状态）。每页默认 50 条分页；不引入虚拟滚动依赖。 |
| 可勾选 | 每条默认勾选；"新增/跳过/不支持"三态标出原因。取消勾选的条目不落库。 |
| 执行安全开关 | 顶部 Radio 默认「只填入输入行（`enter:false`）」，与 NyaTerm 对 `Send Text` 的处理一致，避免点击导入的命令就立即执行；用户可显式切到「保留 WindTerm 回车语义（`enter:true`）」，切换只影响本次导入计划，不静默改用户既有快速命令。 |
| 书签冲突 | 复用 `findDuplicateBookmarks`（同名 + 同连接，`src/client/common/bookmark-dedup.js:1-12`）；命中则默认**跳过**，不覆盖用户手工书签。来源幂等：带 `importedFrom:'windterm'` 且 `windtermUuid` 相同的条目也跳过（重复点导入不会堆副本，参照 `src/client/common/ssh-config-import.js:41-65`）。 |
| 分组冲突 | 目标组名固定加前缀 `WindTerm · <原名>`（空组名→`WindTerm · 未分组`），**不并入用户既有分组**；若已存在同名且带 `importedFrom:'windterm'` 的组则复用并追加引用。 |
| 快速命令冲突 | 以 `windtermUuid` 幂等；无标记时按 `name + 第一条 command` 规范化比较，命中默认跳过。**首版不做覆盖**（覆盖会改用户在 electerm 侧编辑过的命令；UI 灰掉并说明原因，符合 AGENTS.md §6-1 的"显式不支持"）。 |
| 凭据（**P0 增强**） | **可选**：向导「选目录」后提供 `Input.Password`「WindTerm 主密码（可选）」。留空 → 不解析 `onekeys.config`，`username/password/privateKey` 留空，预览标「需手工补填」（等价原 P0）；输入 → 主进程解密 + Vault 封存后导入，书签预览新增三态「凭据列」（`凭据将导入` / `需手工补填` / `不可用（原因）`）。主密码只进主进程一次，不回传/不落盘/不日志。详见增量设计文档 §5-§7。 |
| 大批量 | 确认后走 `runImportTask({ batch:200, stopWatchers:['bookmarks','bookmarkGroups','quickCommands'], onAbort })`（进度/取消/回滚语义见 `src/client/common/import-task.js:46-71,150-160`）。 |

### 3.4 落库时机

只在用户点击弹窗「确认导入」后写入。写入内容是**内存中的 store 数组**（复用 `store.addItems` / `store.addBookmarkGroup` / `store.addQuickCommand` 的语义，`src/client/store/item.js:24-32`、`src/client/store/bookmark-group.js:21-27`、`src/client/store/quick-command.js:193-198`）；watcher 自动 diff 并写入 NeDB（`src/client/store/watch.js:22-59`）。成功后关闭弹窗并 toast「新增 X 书签 / Y 分组 / Z 快速命令，跳过 N」；**P0 增强下追加凭据计数**（凭据导入 A〔封存 S / 既有方式 L〕/ 需手工补填 B / 解密失败 C / Vault 锁定跳过 D，见增量设计文档 §6.3）。取消/异常由 `onAbort` 恢复 store 快照并 `reseed()` watcher，避免"半导入 + 全表删除"事故（`src/client/store/watch.js:85-94`）。

---

## 4. 数据结构映射表

### 4.1 书签：`user.sessions[]` → electerm `bookmarks[]` + `bookmarkGroups[]`

| WindTerm 字段（本机 v10 样本） | electerm 目标 | 转换 / 默认值 | 丢失或说明 |
|---|---|---|---|
| `session.uuid` | `windtermUuid`（自定义溯源字段）+ 新 `id` | `id = uid()`；`windtermUuid = session.uuid`；`importedFrom = 'windterm'` | 不复用 WindTerm UUID 作主键，避免与 electerm id 空间冲突 |
| `session.label` | `title` | `trim()`；空值回退为 `host` 或 `WindTerm #n` | — |
| `session.target` | `host`（SSH/Telnet/VNC 等） | 字符串原样；若含 `@` 则拆出 `username` 并在预览标"推测值"；若 `protocol === 'Shell'` 则作 `startDirectoryLocal` | 样本中 `target` 仅主机或路径，`user@host` 待确认 |
| `session.port` | `port` | `Number()`；SSH 缺省 22、Telnet 缺省 23；非数则取缺省 | — |
| `session.protocol` | `type` | `SSH → 'ssh'`；`Shell → 'local'`；`Telnet → 'telnet'`（待样本）；其他 → 跳过并记录 | 枚举不完整，显式跳过比误建更稳 |
| `session.group` | `bookmarkGroups[]` 中的一条组 | 组名 `WindTerm · <group>`；组 `id = uid()`、`bookmarkIds = [新书签 id]`、`bookmarkGroupIds = []`；空组名→`WindTerm · 未分组` | 嵌套层级待确认；首版不解析分隔符 |
| `session.oneKey` | 仅作**关联键**，不落库（`P0 增强`） | 留空时：`username/password/privateKey/authType` 全部留空/默认；输入主密码时：按 `onekeys[].uuid === session.oneKey` 关联解密结果，映射见增量设计文档 §4 | 关联不到、解密失败或 `PasswordEnabled=false` 时仍需手工补填；`expect.*` 永不导入 |
| `session.icon` | **不导入** | `color = '#0088cc'`（与既有导入一致，`src/client/components/tree-list/bookmark-upload.js:67-73`） | WindTerm `session::xxx` 与 electerm `icon:<name>`/本地路径不是一套体系 |
| `ssh.sftp === false` | `enableSftp = false` | 仅当显式 false 时写入；true/缺失走 electerm 默认 | 样本仅 3/107 出现 |
| `ssh.identityFilePath.linux` | **不导入** | — | 指向 WindTerm 环境路径，本机未必存在；预览提示 |
| `ssh.verifyServerFingerprint` / `ssh.sysmon` / `filer.autoSyncTerminalFolder` | **不导入** | — | electerm 无一一对应字段，避免伪造语义 |
| `session.autoExecution` / `session.autoExecutionDelay` | **不导入** | — | WindTerm 是"自动执行"，electerm `runScripts` 在 schema 中已注释（`src/app/common/bookmark-zod-schemas.js:51`）；不静默改成手动快捷命令 |
| `process.arguments` / `process.workingDirectory` / `session.system` | **不导入** | — | 样本各 1 条，语义待确认 |

### 4.2 快速命令：`quickbar.config[]` → electerm `quickCommands[]`

| WindTerm 字段 | electerm 目标 | 转换 / 默认值 | 丢失或说明 |
|---|---|---|---|
| `quick.uuid` | `windtermUuid` + 新 `id` | `id = uid()`；`importedFrom = 'windterm'` | 幂等键 |
| `quick.label` | `name` | `trim()`；空值回退 `WindTerm #n` | — |
| `quick.text` | `commands[0].command` | 先按官方转义表解码（`\\n→LF`、`\\r→CR`、`\\xHH`、`\\uHHHH`、`\\nnn`、`\\cX`、`\\mX` 等），再去掉**末尾真实 `\r`**；`type:'command'`、`enter:false`（默认"只填入输入行、不自动执行"）、`delay:100` | 单个步骤内保留多行 LF，不拆成多步：electerm 每步会额外发 Enter（`src/client/common/quick-command-steps.js:68-74`），拆步会改变执行语义；`enter:false` 由 `stepSendsEnter` 显式识别（`src/client/common/quick-command-steps.js:31-33`） |
| `quick.group` | `labels: [<group>]` | 非空才写数组；与 `store.quickCommandTags` 联动 | 不新建 electerm 分组（快速命令用 label 组织） |
| `quick.type` | 过滤条件 | 仅 `Send Text` 接受；其他值跳过并列入预览"不支持" | 完整枚举待确认 |
| `quick.icon` | **不导入** | — | 全局快速命令结构无 icon 字段（`src/client/components/quick-commands/quick-commands-form-elem.jsx:58-105`） |
| — | `inputOnly:false`、`shortcut:''`、`clickCount:0` | 默认值，与表单落库一致 | 快捷键不导入：WindTerm 配置中无对应字段 |

> 注意：不要写进 `sshBookmarkSchema.quickCommands`（那是会话级，`src/app/common/bookmark-zod-schemas.js:79`）；本机 `quickbar.config` 是全局 QuickBar。

---

## 5. 类图（数据模型 + 服务，Mermaid）

```mermaid
classDiagram
    class WindTermSessionDTO {
        +string uuid
        +string label
        +string protocol
        +string target
        +int port
        +string group
        +string icon
        +string oneKey
    }
    class WindTermQuickDTO {
        +string uuid
        +string label
        +string text
        +string group
        +string type
        +string icon
    }
    class Bookmark {
        +string id
        +string title
        +string type
        +string host
        +int port
        +string color
        +string importedFrom
        +string windtermUuid
    }
    class BookmarkGroup {
        +string id
        +string title
        +string[] bookmarkIds
        +string[] bookmarkGroupIds
        +string importedFrom
    }
    class QuickCommand {
        +string id
        +string name
        +CommandStep[] commands
        +string[] labels
        +string shortcut
        +bool inputOnly
        +string importedFrom
        +string windtermUuid
    }
    class CommandStep {
        +string type
        +string command
        +bool enter
        +int delay
    }
    class ImportPlan {
        +Bookmark[] bookmarks
        +BookmarkGroup[] groups
        +QuickCommand[] quickCommands
        +SkippedItem[] skipped
        +Warnings warnings
    }
    class WindTermConfigLocator {
        +detectCandidates(dir) string[]
        +resolveTerminalDir(dir) string
    }
    class WindTermJsonReader {
        +readText(path, encoding) Promise~string~
        +parseTolerant(text) any
        +validateShape(root, kind) bool
    }
    class WindTermConfigParser {
        +parseSessions(root) WindTermSessionDTO[]
        +parseQuickCommands(root) WindTermQuickDTO[]
    }
    class decodeWindTermEscapes {
        <<function>>
        +decode(text) string
    }
    class WindTermBookmarkMapper {
        +map(dto) Bookmark
        +buildGroups(dtos, bookmarks) BookmarkGroup[]
    }
    class WindTermQuickCommandMapper {
        +map(dto) QuickCommand
    }
    class WindTermImportPlanner {
        +buildPlan(sessions, quicks, store) ImportPlan
        +markDuplicates(plan, store) void
    }
    class WindTermImportStore {
        +bool showWindtermImportModal
        +openModal() void
        +applyPlan(plan) Promise~ImportResult~
        +rollback(snapshot) void
    }
    class runImportTask {
        <<function>>
        +run(options) Promise~TaskResult~
    }
    class ExistingStore {
        +bookmarks
        +bookmarkGroups
        +quickCommands
        +addItems(items, type) void
        +addBookmarkGroup(group) void
        +addQuickCommand(qm) void
    }

    WindTermConfigParser ..> WindTermSessionDTO : produces
    WindTermConfigParser ..> WindTermQuickDTO : produces
    WindTermConfigParser ..> WindTermJsonReader : uses
    WindTermConfigParser ..> WindTermConfigLocator : uses
    WindTermQuickCommandMapper ..> decodeWindTermEscapes : uses
    WindTermBookmarkMapper ..> Bookmark : produces
    WindTermBookmarkMapper ..> BookmarkGroup : produces
    WindTermQuickCommandMapper ..> QuickCommand : produces
    QuickCommand "1" *-- "1..*" CommandStep
    WindTermImportPlanner ..> WindTermBookmarkMapper : uses
    WindTermImportPlanner ..> WindTermQuickCommandMapper : uses
    WindTermImportPlanner ..> ImportPlan : produces
    WindTermImportStore ..> WindTermImportPlanner : uses
    WindTermImportStore ..> runImportTask : uses
    WindTermImportStore ..> ExistingStore : writes
    ExistingStore "1" o-- "0..*" Bookmark
    ExistingStore "1" o-- "0..*" BookmarkGroup
    ExistingStore "1" o-- "0..*" QuickCommand
```

---

## 6. 关键调用流程（Mermaid 时序图）

```mermaid
sequenceDiagram
    actor U as 用户
    participant TB as 入口按钮
    participant M as WindtermImportModal
    participant API as window.api
    participant MAIN as Electron 主进程 dialog
    participant FS as window.fs / 主进程 fs
    participant P as WindTermConfigParser
    participant MP as Mapper + Planner
    participant S as store/windterm-import
    participant T as runImportTask
    participant ST as window.store
    participant W as store/watch
    participant DB as NeDB via dbAction

    U->>TB: 点击「导入 WindTerm 配置」
    TB->>ST: showWindtermImportModal = true
    ST-->>M: 挂载并渲染向导
    U->>M: 点击「选择 profiles 目录」
    M->>API: openDialog(openDirectory + showHiddenFiles)
    API->>MAIN: ipc invoke show-open-dialog-sync
    MAIN-->>API: 目录路径或 null
    API-->>M: 目录路径
    M->>FS: readFile(terminal/user.sessions)
    M->>FS: readFile(terminal/quickbar.config)
    FS-->>M: 两个 UTF-8 文本
    alt 检测到 U+FFFD 或解析失败
        M->>FS: readFileAsBase64 + TextDecoder(gb18030)
        FS-->>M: 重解码文本
    end
    M->>P: parseSessions / parseQuickCommands
    P-->>M: DTO 数组 + 不支持项列表
    M->>MP: buildPlan(sessions, quicks, store)
    MP->>MP: 映射字段/生成 uid/判重/标跳过原因
    MP-->>M: ImportPlan + 警告（凭据不可导入等）
    M-->>U: 预览表格 + 勾选 + 冲突原因
    U->>M: 调整勾选并点击「确认导入」
    M->>S: applyPlan(勾选后的计划)
    S->>T: runImportTask(batch 200, stopWatchers 3 个)
    loop 每批
        T->>ST: push bookmarks / groups / quickCommands
    end
    alt 取消或异常
        T->>S: onAbort 恢复快照
        S->>W: reseed() 对齐 watcher 快照
    else 正常完成
        T->>W: 重启 watcher
        W->>DB: autoRun diff → insert/update + order
        DB-->>W: 写入完成
        W-->>ST: bookmarksMap 更新 / lastDataUpdateTime
    end
    S-->>M: ImportResult（新增/跳过统计）
    M-->>U: 关闭弹窗并 toast 汇总
```

---

## 7. Anything UNCLEAR / 假设

1. **样本代表性（已闭合）**：用户确认以本机样本为准——Linux（Deepin 25）、WindTerm 2.7.0、`default.v10`、107 会话 / 56 快速命令。不再要求用户另提供样本；非 UTF-8 / 带注释 JSON 留 P1 样本驱动。
2. **目录选择 vs 自动探测**：设计选择"用户显式选目录"。用户已确认此形态；不做静默扫描。
3. **凭据策略（已被 P0 增强修订）**：原文「加密不可解是硬约束，全部不导入」是**留空主密码时的行为**；Spike 已证实用户授权主密码下 `auth` 可解，现方案为可选导入（解密 + Vault 封存），枚举/私钥型/失败项仍按「手工补填」处理，详见增量设计文档 §4/§7。
4. **分组层级 / 协议与 quick.type 枚举（已闭合）**：用户确认无嵌套分组、无样本外协议/类型；按 §2.3 的实证结论实现，支持新值留 P1 样本驱动，不在本设计中臆造枚举。
5. **覆盖策略（已闭合）**：用户明确 P1 再做。P0 只跳过不覆盖，UI 灰掉并说明；P1 加显式确认开关时需先定义备份/撤销路径。
6. **web 版**：仅桌面版可用；若未来需要 web 端，走"用户手动上传两个 JSON"的降级入口（现有 `Upload` 已支持 `fileContent`，`src/client/components/common/upload.jsx:30-33`），不在首版范围。

---

## 8. Required Packages

**无新增第三方依赖。** 复用：

| 已有依赖/模块 | 用途 | 证据 |
|---|---|---|
| antd（Modal / Button / Checkbox / Tabs / Alert / Input） | 向导 UI | 现有弹窗模式 `src/client/components/ssh-config/load-ssh-configs.jsx:1-15` |
| manate（`action` / `autoRun`） | store 批量变更与自动落库 | `src/client/store/item.js:34-42`；`src/client/store/watch.js:6,30` |
| lodash-es（`debounce` / `uniq`） | 去重与节流 | `src/client/store/bookmark-group.js:146-157` |
| 项目内 `uid` / `message` / `Modal` / `runImportTask` / `findDuplicateBookmarks` | id、提示、弹窗、分批、判重 | `src/client/store/bookmark.js:5-20`；`src/client/common/import-task.js:73` |
| 项目内 `parseBookmarkImport` | 输入形状归一化/非法形状显式报错的既有口径 | `src/client/common/parse-bookmark-import.js:42-61` |
| 项目内 `groupByLabel` | `quick.group → labels` 后复用既有分组展示，无需新增分组概念 | `src/client/common/quick-command-groups.js:16-39` |

> 新增依赖需按 AGENTS.md §5.2.8 评估体积与许可证；本方案不引入新包，也就没有新增许可证归属问题（WindTerm 数据格式只读解析，不拷贝其 Apache-2.0 源码）。

---

## 9. 文件清单（相对仓库根；新增 / 修改）

### 9.1 新增（纯逻辑与组件分离，符合 AGENTS.md §5.1）

| 文件 | 职责（单一） |
|---|---|
| `src/client/common/windterm-locator.js` | profiles 目录 → `terminal/` 子路径探测；候选提示文案常量（SSOT） |
| `src/client/common/windterm-json.js` | 编码回退（UTF-8 → GB18030）、保守去注释 JSON 解析、形状校验；无 React、无 store |
| `src/client/common/windterm-escape.js` | 官方 QuickBar 转义序列解码（纯函数，逐字可单测） |
| `src/client/common/windterm-parser.js` | `user.sessions` / `quickbar.config` 的 DTO 解析与不支持项收集 |
| `src/client/common/windterm-mapper.js` | DTO → Bookmark / BookmarkGroup / QuickCommand；字段映射与默认值集中在此 |
| `src/client/common/windterm-plan.js` | ImportPlan 构建 + 判重 + 跳过原因；不碰 store |
| `src/client/common/windterm-dedup.js` | `windtermUuid` 幂等键、快速命令 name+command 规范键（纯函数） |
| `src/client/store/windterm-import.js` | 弹窗状态 + `applyPlan()` + 快照回滚；唯一写 store 的地方 |
| `src/client/components/windterm-import/windterm-import-modal.jsx` | 向导主组件（选目录 / 编码 / 预览 / 确认 / 结果），只编排不复刻解析逻辑 |
| `src/client/components/windterm-import/windterm-preview.jsx` | 两个分页列表 + 状态标签的纯渲染组件 |
| `src/client/components/windterm-import/windterm-import.styl` | 仅本功能样式（不碰全局弹层样式，规避 AGENTS.md §5.3 触发条件） |
| `src/test/fixtures/windterm/user.sessions.json` | 合成脱敏样本（SSH + Shell + 空 group + 未知协议） |
| `src/test/fixtures/windterm/quickbar.config.json` | 合成脱敏样本（含 `\r` / `\\n` / 未知 type） |
| `src/test/unit-ci/windterm-parser.spec.js` | 解析/转义/编码回退契约断言（逐字断言） |
| `src/test/unit-ci/windterm-mapper.spec.js` | 两张映射表逐字段断言 + 默认值 |
| `src/test/unit-ci/windterm-plan.spec.js` | 判重、跳过原因、分组合并的纯函数断言 |
| **（P0 增强，详见增量设计文档 §8 T06–T09）** `src/app/common/windterm-crypto.js`、`src/app/lib/windterm-credential.js`、`src/client/common/windterm-credential-map.js`、`src/test/fixtures/windterm/onekeys.config.json`（合成脱敏密文 + 已知测试口令）、`src/test/unit-ci/windterm-{crypto,credential-map,credential-ipc}.spec.js` | 主进程解密纯函数 + IPC 动作 + Vault 封存分支 + 渲染层字段映射 + 契约单测；均不含真实凭据 |
| `docs/windterm-analysis/sequence-diagram.mermaid` | 本文时序图抽取件 |
| `docs/windterm-analysis/class-diagram.mermaid` | 本文类图抽取件 |

### 9.2 修改（最小侵入）

| 文件 | 改动点 | 证据（现状） |
|---|---|---|
| `src/client/components/tree-list/bookmark-toolbar.jsx` | 菜单与按钮组各加一个「导入 WindTerm」入口，只置状态位；不改现有 import/export | `bookmark-toolbar.jsx:108-127,164-176` |
| `src/client/components/quick-commands/quick-commands-list.jsx` | 工具栏加同一入口 | `quick-commands-list.jsx:174` |
| `src/client/components/main/main.jsx` | 挂载 `WindtermImportModal`（与 `LoadSshConfigs` 同位置） | `main.jsx:55,493` |
| `src/client/store/init-state.js` | 新增 `showWindtermImportModal: false` | `init-state.js:302`（同类 `showSshConfigModal`） |
| `src/client/store/store.js` | 引入并应用 `windtermImportExtend` | `store.js:11-32`（扩展挂载模式） |
| `src/app/common/locales-extra.js` | 同步 `en` / `zh_cn` 新词条（含 P0 增强的凭据相关 key） | `locales-extra.js:1-17` |
| `src/app/lib/ipc.js` | 在 `asyncGlobals` 注册 `windtermOp` 单一入口（沿用 sender 校验与白名单，不新开 channel） | `ipc.js:384-390,735-740`（P0 增强，见增量设计文档 §3） |

---

## 10. 任务分解（原 T01–T05；P0 增强追加 T06–T09 见增量设计文档 §8）

### T01 · 基础设施与入口骨架

- **优先级**：P0
- **依赖**：无
- **源文件**：`src/client/store/init-state.js`、`src/client/store/store.js`、`src/client/components/main/main.jsx`、`src/client/components/tree-list/bookmark-toolbar.jsx`、`src/client/components/quick-commands/quick-commands-list.jsx`、`src/app/common/locales-extra.js`
- **交付**：状态位、扩展挂载、两处入口按钮（先指向空弹窗）、i18n en/zh_cn 词条齐备；**无新增依赖**。
- **验收**：两处入口可打开空弹窗；各语言不出现驼峰 key（`window.translate` 缺失会回显原文，`src/app/common/locales-extra.js:5-8`）。

### T02 · 纯解析与映射层

- **优先级**：P0
- **依赖**：无（可与 T01 并行）
- **源文件**：`src/client/common/windterm-locator.js`、`windterm-json.js`、`windterm-escape.js`、`windterm-parser.js`、`windterm-mapper.js`、`windterm-dedup.js`、`windterm-plan.js`、`src/test/fixtures/windterm/*.json`、`src/test/unit-ci/windterm-parser.spec.js`、`windterm-mapper.spec.js`、`windterm-plan.spec.js`
- **交付**：两个合成 fixture 驱动的全部纯函数 + 单测；零 React、零 store 依赖。
- **验收**：`node --test` 风格契约断言逐字通过；未知协议 / 未知 quick.type / 空 group / `\r` 与 `\\n` / GB18030 回退均有断言。

### T03 · 落库服务与回滚

- **优先级**：P0
- **依赖**：T02
- **源文件**：`src/client/store/windterm-import.js`、`src/client/common/windterm-plan.js`（接入判重口径）、`src/test/unit-ci/windterm-plan.spec.js`
- **交付**：`applyPlan()` 用 `runImportTask` 分批写入；快照回滚 + `reseed()`；返回统计对象。照抄的契约来自 `src/client/components/tree-list/bookmark-upload.js:99-176` 与 `src/client/common/import-task.js:46-71`（本次不修改这两个文件）。
- **验收**：模拟取消后 store 与 watcher 快照一致（AGENTS.md §6-3）；重复点两次不产生重复项。

### T04 · 导入向导 UI

- **优先级**：P1
- **依赖**：T01、T02、T03
- **源文件**：`src/client/components/windterm-import/windterm-import-modal.jsx`、`windterm-preview.jsx`、`windterm-import.styl`、`src/client/components/main/main.jsx`、`src/client/components/tree-list/bookmark-toolbar.jsx`、`src/client/components/quick-commands/quick-commands-list.jsx`
- **交付**：目录选择、编码重选、两类预览分页/勾选、冲突原因、凭据警告、「只填入输入行 / 保留回车」安全开关、确认后汇总 toast；web 版入口禁用说明。**P0 增强追加**：可选主密码输入、凭据三态列、扩展计数（见增量设计文档 §6；具体任务 T08）。
- **验收**：本机样本可预览（107 会话 / 56 快速命令）且勾选/取消勾选生效；取消目录选择不产生任何写入；主密码留空时不读取 `user.config` / `onekeys.config` 且预览全为「需手工补填」。

### T05 · 契约回归与文档归档

- **优先级**：P1
- **依赖**：T01、T02、T03、T04
- **源文件**：`src/test/unit-ci/windterm-*.spec.js`、`docs/windterm-analysis/windterm-import-design.md`、`docs/windterm-analysis/sequence-diagram.mermaid`、`docs/windterm-analysis/class-diagram.mermaid`、`src/app/common/locales-extra.js`（缺失词条复核）
- **交付**：单测全绿（同时看退出码与 `# cancelled`，AGENTS.md §5.2.7）、矛盾结论回填本文档、七维度实现自检留痕。**P0 增强追加**：解密/映射/IPC 契约与 Vault 中途锁定用例（T09，见增量设计文档 §8）。
- **验收**：`npm run test-unit-ci` 通过；如能拿到用户真实样本，追加一条契约断言并更新 §2.3「待确认」表；凭据相关断言不得包含任何真实明文。

### 任务依赖图

```mermaid
graph LR
    T01[T01 基础设施与入口骨架] --> T04
    T02[T02 纯解析与映射层] --> T03
    T02 --> T04
    T03[T03 落库服务与回滚] --> T04
    T01 --> T05
    T02 --> T05
    T03 --> T05
    T04[T04 导入向导 UI] --> T05
    T05[T05 回归与文档归档]
```

> **P0 增强的依赖补充**：T02 → T06（解密内核）→ T07（映射与封存）→ T08（向导集成）→ T09（回归归档），且 T04 → T08。完整图与验收标准见 `docs/windterm-analysis/windterm-credential-import-design.md §8`。

---

## 11. 风险与待明确事项

| 风险 | 影响 | 缓解 |
|---|---|---|
| **编码非 UTF-8** | 中文标签/组名乱码 | UTF-8 优先 + U+FFFD 检测 + GB18030/base64 回退 + 手动重选编码（需真实 Windows 样本验证） |
| **格式版本差异（v10 之外）** | 解析不到字段或全部跳过 | 宽松路径探测 + 形状校验 + 明确报错版本提示；不猜字段名 |
| **大文件** | UI 卡顿 / 内存 | 单文件 5 MB 上限；预览 50 条/页；落库走 `runImportTask` 分批 200 + stopWatchers |
| **冲突覆盖** | 覆盖用户在 electerm 侧编辑过的数据 | 默认跳过 + 来源标记幂等；覆盖功能首版显式不支持（UI 灰掉说明） |
| **凭据与隐私（P0 增强）** | 主密码/明文误入 store、日志、同步或 fixture | **留空主密码时仍不读 `onekeys.config`**；输入时只读 `user.config`/`onekeys.config` 并只抽 `fingerprint`/`uuid`/`auth`（`expect.*` 剥离）；解密与 Vault 封存都在主进程，Vault 模式回渲染层的只有 `_vault` 封套；主密码不回传/不落盘/不日志；错误只报枚举 reason 与计数，不打印内容；详见增量设计文档 §2/§3/§10 |
| **许可证边界** | WindTerm 已发布源码（除 `thirdparty`）为 Apache-2.0（`src/LICENSE`），但**根 LICENSE 缺失**；Apache 允许改编却需保留版权声明，没必要引入任何上游代码 | 只读解析**数据格式**，不拷贝、不改编 WindTerm 或 NyaTerm 代码；字段清单来自官方 issue / 用户自己的样本 / 第三方文档交叉印证；全部自写实现，避免版权头与归属争议 |
| **IPC 安全** | 任意路径读取 | 复用既有 sender 校验（`src/app/lib/ipc.js:736-739,742-745`）与 fs 白名单；目录由原生对话框产生，不接受渲染层任意路径拼接参数 |
| **取消/异常半导入** | watcher 误删全表 | `onAbort` 恢复快照 + `reseed()`，契约来自 `src/client/common/import-task.js:62-69`、`src/client/store/watch.js:85-94` |
| **弹层样式回归** | 改动全局弹层导致高度坍缩 | 样式只放 `windterm-import.styl`，不改 `modal-scroll.styl` / `modal.jsx`，因此不触发 AGENTS.md §5.3 强制探针；若后续触碰则必须跑 `modal-scroll-cdp-probe.js` |

---

## 12. AGENTS.md §6 七维度自检（设计阶段取舍）

| 维度 | 取舍结论（一句话） |
|---|---|
| **功能** | 覆盖"选目录→解析→映射→预览→确认→落库"主路径，空文件/格式错/编码错/取消/重复导入均有显式结果；P0 增强下凭据可选导入，留空主密码即等价原行为，覆盖式冲突仍明确不支持并在 UI 说明，不留静默错路。 |
| **性能** | 本机样本量级（107 会话 / 56 快速命令）远小于阈值；仍设单文件 5 MB 上限、预览 50 条/页、落库 200/批并暂停 3 个 watcher，避免大配置阻塞主线程。 |
| **可靠性** | 解析失败不写 store；`runImportTask` 的取消/异常走 `onAbort` 恢复快照并 `reseed()` watcher；所有错误 toast 可见，不吞。 |
| **资源消耗** | 默认只读两个文件、不递归扫盘；P0 增强下仅当输入主密码才额外读两个凭据配置，且只抽 `fingerprint`/`uuid`/`auth`；预览分页不整量渲染，临时文本随弹窗关闭释放，仓库内不落任何临时产物（符合 §1-3）。 |
| **安全** | 目录来自主进程原生对话框，读文件走既有白名单与 sender 校验；P0 增强下**解密与封存都在主进程**，主密码一次 IPC、不回传/不落盘/不日志/不进 store，Vault 模式渲染层只见 `_vault` 封套，复用 `ipc.js:735-740` 闸门与既有 Vault 护栏；快速命令默认 `enter:false` 只填入输入行、不点击即执行；不新增写库通道。 |
| **可维护性** | 解析/映射/计划/落库/UI 五层各自单一职责，字段映射与常量集中在新 `windterm-*.js`，i18n 走 `locales-extra.js`；每层有 unit-ci 断言兜底（§5.1/§5.2）。 |
| **兼容性** | 桌面端 Linux/macOS/Windows 用同一目录选择流程，路径不靠猜；web 版禁用并说明；v10 样本已验证，其他版本/枚举/嵌套组按"保守跳过 + 待确认"处理；**WindTerm 未启用主密码、Node 不支持 sha3-512 等情形一律跳过凭据手工补填，不猜算法、不静默替换**，Vault 未启用走既有 `enc:`+safeStorage 路径（`src/app/lib/sqlite.js:12-19,115-124`），不破坏既有数据。 |

---

## 13. 参考来源清单

**electerm 源码**（本地仓库，行号见各节）：`src/client/common/constants.js`、`src/client/store/{bookmark,bookmark-group,quick-command,item,watch,init-state,store}.js`、`src/client/common/{db,bookmark-dedup,ssh-config-import,import-task}.js`、`src/client/components/{tree-list/bookmark-upload,tree-list/bookmark-toolbar,quick-commands/quick-command-transport-mod,quick-commands/quick-commands-list,ssh-config/load-ssh-configs,main/main}.jsx/js`、`src/app/{preload/preload.js,lib/ipc.js,lib/ipc-sync.js,lib/fs.js,common/constants.js,common/bookmark-zod-schemas.js,common/locales-extra.js}`。

**WindTerm 外部来源**：
1. <https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-900085446>（维护者：JSON 格式与两个文件名、凭据加密、自定义 profiles 路径）
2. <https://github.com/kingToolbox/WindTerm/issues/331>（维护者：user.sessions 是简单 JSON、安装目录路径示例）
3. <https://github.com/kingToolbox/WindTerm/issues/161#issuecomment-2868322806>（macOS 路径示例）
4. <https://kingtoolbox.github.io/2020/08/22/quickbar/>（QuickBar 字段与转义表）
5. <https://nyaterm.app/en/docs/guide/quick-commands#import-from-windterm>（第三方 WindTerm 快速命令导入交叉印证：字段名、Send Text 安全映射、Windows 路径）
6. <https://raw.githubusercontent.com/kingToolbox/WindTerm/master/README.md> 与 <https://raw.githubusercontent.com/kingToolbox/WindTerm/master/src/LICENSE>（许可证：Apache-2.0，非 GPL）
7. 本机 `~/.wind/profiles/default.v10/terminal/` 只读目录结构与字段统计（非仓库文件，未复制内容）。

---

## 14. P0 增强：用户授权主密码后导入凭据（增量摘要）

> 完整设计：`docs/windterm-analysis/windterm-credential-import-design.md`（含解密模块边界、IPC 契约、字段映射、Vault 封存、向导集成、失败降级、T06–T09、七维度自检、风险）。

| 项 | 增量结论（不推翻上文 Spike 已证事实） |
|---|---|
| 用户形态 | 向导「选目录」后增加**可选**「WindTerm 主密码」输入框：输入 → 尝试解密导入凭据；留空 → 凭据全部留空提示手工补填（**等价原 P0 行为**）。输入即视为本次授权，密码只进主进程一次。 |
| 已证事实 | Spike（team-lead 本机，v2.7.0，`masterPassword=true`）直接采信：salt = `user.config: application.fingerprint` 的 UTF-8 原文；PBKDF2-SHA3-512 / 100000 / 48B → key 前 32B + iv 后 16B；AES-256-CBC 解 `onekeys.config[].auth`；8/8 正例、错误密码 0/8、6 个被引用 UUID 全可解。源码依据 WindTerm `src/Utility/Cryptographic.cpp:25-28,30-32,73-85`。本设计不重跑解密、不输出任何明文。 |
| 分层 | 解密 + Vault 封存放主进程（重 CPU 不阻塞 UI、Vault 模式下明文不必二次跨 IPC 进渲染层）；复用 `runGlobalAsync` → `'async'` 通道（`src/app/preload/preload.js:31-36`、`src/app/lib/ipc.js:735-740`），新增白名单动作 `windtermOp('decryptCredentials', {password, fingerprint, onekeys})`，不新增独立 channel、不复用 `vaultOp` 状态机（`src/app/lib/vault.js:364-387`）。 |
| 字段 | `session.user` → `username`；`Password` 仅当 `PasswordEnabled=true` → `password`（sealed 模式直接封进 `_vault`）；`session.oneKeyType` → `authType`，首版**只自动写 `'password'`**（枚举 `src/client/common/constants.js:116-120`、`src/app/common/bookmark-zod-schemas.js:64`）；`uuidSalt` 丢弃；`expect.*` 继续不导入；私钥型不自动设 `authType`。 |
| Vault | `enabled+unlocked` → 主进程 `sealRow` 成 `_vault`，`writeOne` 无明文原样透传（`src/app/lib/vault-bookmarks.js:75-90`）；`enabled+locked` → 只返回 `vault-locked`、不回传凭据，用户可解锁后重试或选不导入凭据继续；未启用 → 降级为既有明文写入（`src/app/lib/sqlite.js:12-19,115-124` 的 `enc:`+safeStorage）。中途锁定按 sealed/legacy 分流，legacy 走 `onAbort` 回滚 + `reseed()`。 |
| 预览/结果 | 书签预览新增三态凭据列：`凭据将导入` / `需手工补填` / `不可用（原因）`；结果页在原计数后追加 `凭据导入 A（封存 S/既有方式 L）/ 需手工补填 B / 解密失败 C / Vault 锁定跳过 D`。 |
| 降级 | 错误主密码、部分条目失败、无凭据条目、Vault 锁定、WindTerm 未启用主密码五种情形均有显式行为；所有错误只带枚举 reason 与计数，不带明文/密文。 |
| 任务 | 原 T01–T05 不变（T04/T05 追加凭据验收点）；新增 T06 解密内核与 IPC → T07 映射与封存 → T08 向导集成 → T09 回归归档，依赖与验收标准见增量设计文档 §8。 |
| 七维度 | 安全：主密码一次 IPC、不回传/不落盘/不日志/不进 store；兼容性：WindTerm 未启用主密码或 Node 不支持 sha3-512 一律手工补填，不猜算法；其余五维见增量设计文档 §9。 |

---

## 15. 实现状态（2026-11-23）

本文 §9 文件清单已落地，含 P0 增强凭据导入。实现细节、与设计的偏差及七维度实现取舍见 `windterm-credential-import-design.md §12`。验证：`npm run compile` 退出码 0；`npm run test-unit-ci` 全量 6777 条中通过 6776、跳过 1（失败 0、取消 0、TODO 0），退出码 0。

### 15.1 真实本机样本端到端验证（2026-11-23，用户授权主密码）

用本机 WindTerm 2.7.0 真实配置（`~/.wind/profiles/default.v10/`）跑完整链路：解析 → 凭据解密 → 三分支 → 计划 → 落库前剥离 → 幂等重放，47 项判定全绿（107 书签 / 55 快速命令 / 8 条凭据全解出）。**发现并修复两个只有真实样本才暴露的缺陷**：

| 缺陷 | 事实 | 修复 |
|---|---|---|
| 解析层字段形态与真实落盘不符 | 真实 2.7 是**扁平点号键**（`session.uuid`、`quick.text`、`application.fingerprint`），而解析层只认嵌套 `{ session: {...} }` 或裸键 → 真实数据 107/107 被判 `missing-field`、fingerprint 读空导致凭据链路直接 `no-fingerprint`，功能整体不可用 | `windterm-parser.js` 取值优先级改为「扁平点号键 → 嵌套对象 → 裸键」，`ssh.*` 子命名空间同步合并；`windterm-json.js` 的 `validateRootArray` 与 `extractFingerprint` 同步支持扁平键；补真实形态回归用例（`windterm-parser.spec.js`） |
| 尾部回车只剥一个 | 真实样本 24 条 `quick.text` 以单个 `\r` 结尾、3 条以 `\r\r` 结尾，解码后共 19 条仍残留尾部换行；`enter:false` 承诺「只填入不执行」，残留换行贴进终端仍会被当回车执行 | `stripTrailingCarriageReturn` 改为剥除全部尾部 `\r`/`\n`；两个 spec 的期望同步收紧（`x\r\r` → `x`） |

真实样本的两条事实（非缺陷，已确认为正确行为）：`onekeys.config` 解出的 `session.user` 8/8 为空、`session.oneKeyType` 8/8 缺失 → **用户名需手填**、`authType` 只写 `password` 是唯一正确取值，不猜 `privateKey`/`profiles`。

修复后：`npm run compile` 退出码 0；`npm run test-unit-ci` 全量 6780 条中通过 6779、跳过 1（失败 0、取消 0、TODO 0），退出码 0；`standard` 退出码 0。
