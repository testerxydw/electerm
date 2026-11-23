# WindTerm 凭据导入 P0 增强 · 增量技术设计

> 作者：高见远（Gao）· 架构师 · 日期：2026-11-23
> 范围：对 `windterm-import-design.md` 的**增量修订**，只做设计，不含实现代码、不输出任何真实凭据明文。
> 上游：用户（项目维护者）决策——**凭据导入提升到 P0 增强**。交互形态：向导里提供可选「WindTerm 主密码」输入框；输入则尝试解密导入凭据，不输入则凭据全部留空并提示手工补填（**等价于原 P0 行为**）。
> 事实纪律：electerm 侧所有「现状」结论均带源码 `file:line`（`AGENTS.md:71`）；WindTerm 侧解密参数与验证结果**直接采信 team-lead 的真实样本 Spike**，本设计不重跑解密、不复述任何明文。
> Spike 样本：`~/.wind/profiles/default.v10/`，WindTerm 2.7.0，`masterPassword=true`，用户授权主密码已验证通过。

---

## 0. 结论速览（TL;DR）

| 项 | 结论 |
|---|---|
| 分层 | **解密与 Vault 封存都放主进程**；渲染层只负责「收集密文与主密码 → 收结果 → 拼 ImportPlan → 走既有落库通道」。理由：PBKDF2-SHA3-512/100000 轮是重 CPU 路径，且这样能让**明文凭据不必二次跨 IPC 进入渲染层 store**（Vault 模式下）。 |
| IPC | **复用现有传输通道**（`window.pre.runGlobalAsync` → `'async'` 通道，`src/app/preload/preload.js:31-36`、`src/app/lib/ipc.js:735-740`），**新增一个白名单命名空间动作** `windtermOp('decryptCredentials', {password, fingerprint, onekeys})`；不复用 `vaultOp`（其动作白名单固定为 Vault 状态机，`src/app/lib/vault.js:364-387`），不新增独立 ipcMain channel。 |
| 密码学 | salt = `user.config: application.fingerprint` 的 **UTF-8 原文**（88 字符 base64 形态，按字符串字节用，**不做 base64 解码**）；PBKDF2-SHA3-512 / 100000 / 48B → key 前 32B + iv 后 16B；AES-256-CBC 解 `onekeys.config[].auth` 的 base64 字节 → 明文 JSON。依据 WindTerm `src/Utility/Cryptographic.cpp:25-28,30-32,73-85`；Spike 验证 8/8 正例、错误密码 0/8、书签引用的 6 个 UUID 全部可解。 |
| 字段 | 只映射 `session.user` / `Password` / `PasswordEnabled` / `session.oneKeyType` → `username` / `password` / `authType`；`uuidSalt` **丢弃**；`expect.username` / `expect.password` 仍不导入（`windterm-import-design.md §2.2`：加密 JSON 串不可还原）。 |
| Vault | Vault 已启用且解锁 → 主进程直接 `sealRow` 成 `_vault` 封套交回渲染层，`dbAction` 包装层因「无明文敏感字段」原样透传（`src/app/lib/vault-bookmarks.js:75-90`）；Vault 锁定 → 返回 `vault-locked`，不回传任何凭据；Vault 未启用 → 降级为既有明文写入路径（`src/app/lib/sqlite.js:12-19,115-124` 的 `enc:`+safeStorage 整行加密），UI 明示。 |
| 兼容 | 主密码输入框留空 = 原 P0 行为（**完全不读** `user.config` / `onekeys.config`）；WindTerm 未启用主密码、Node 不支持 sha3-512、版本差异一律走「手工补填」降级，**不猜算法、不静默替换**。 |

---

## 1. 已证事实与接收能力（不重跑、不推翻）

### 1.1 Spike 实证（team-lead 本机验证，直接采信）

| 事实 | 证据形态 |
|---|---|
| salt 来源 | `user.config` 的 `application.fingerprint` 字段 UTF-8 原文；88 字符 base64 形态，**当字符串字节用**，不做 base64 解码 |
| KDF | PBKDF2-HMAC-SHA3-512，iterations=100000，dkLen=48 → AES key = `derived[0:32]`，IV = `derived[32:48]` |
| 密文与算法 | `onekeys.config[].auth` 先 base64 解码，再 AES-256-CBC 解密，产出明文 JSON |
| 凭据 JSON 字段（**仅 key 名**） | `Password:string`、`PasswordEnabled:boolean`、`session.oneKeyType:number`、`session.user:string`、`uuidSalt:string` |
| 上游源码依据 | WindTerm `src/Utility/Cryptographic.cpp:25-28`（AES-256-CBC）、`:30-32`（`PBKDF2_LENGTH=48`）、`:73-85`（100000 轮 / SHA3-512 / key 前 32、iv 后 16） |
| 验证结果 | 8/8 条 `auth` 正例解出合法 JSON；错误主密码 0/8；书签 `session.oneKey` 引用的 6 个 UUID 全部可解密 |
| 仍不可还原 | `onekeys.config[].expect.username` / `expect.password` 为加密 JSON 串，Spike 未覆盖，**继续不导入** |

> 这些是**用户本机样本 + 用户授权主密码**下的结论。不同 WindTerm 版本 salt 位置、未启用主密码、私钥型凭据是否也在这 5 个字段里，见 §10「风险与待明确」。

### 1.2 electerm 侧接收能力（源码 file:line）

| 能力 | 现状 | 证据 |
|---|---|---|
| Vault 密钥层次 | scrypt N=2^15 → KEK；随机 DEK；`sealSecret`/`openSecret` 每条独立 IV，AES-256-GCM；`zeroKey` 提供尽力清零 | `src/app/common/vault-crypto.js:21-27,53-65,68-80,87-111,357-370` |
| 敏感字段封套 | `SECRET_KEYS` 含 `password`/`privateKey`/`passphrase`/`certificate`/`dbPassword`/`proxyPassword`；`SECRET_TABLES = {'bookmarks','profiles'}`；`sealRow` 产出单行 `_vault={v,data}` 并删明文 | `src/app/lib/vault-secrets.js:16-23,34,51-81,86-107,119-129` |
| Vault 状态与钥匙 | `dek` 只在 service 闭包；`status()` 报 `enabled/unlocked`；`withDek(fn)` 锁定时抛错，DEK 不过 IPC | `src/app/lib/vault.js:43-44,72-78,96-123,381-387,400-406` |
| 主进程单例 | `getVaultService()` 惰性单例；`vaultOp(action,arg)` 是渲染层唯一入口，返回值无 DEK/主密码/恢复码（建库那次除外） | `src/app/lib/vault-instance.js:42-49,124-149` |
| DB 写入包装 | `dbAction` 已被 `wrapDbAction` 包装：有明文敏感字段且 Vault 启用解锁 → `sealRow`；无明文 → **原样透传并保留已有 `_vault`**；锁定时有明文 → 抛 `vault-locked` | `src/app/lib/vault-bookmarks.js:75-91,98-135`；`src/app/lib/db.js:20-25` |
| Vault 未启用时的落盘 | `bookmarks` 在 `ENC_TABLES`，行 JSON 走 `enc:` + safeStorage 整行加密 | `src/app/lib/sqlite.js:12-19,78-97,115-124`；`src/app/lib/db.js:7-9` |
| IPC 传输与安全 | `runGlobalAsync(name,...args)` → `ipcRenderer.invoke('async')`；主进程校验 `isTrustedIpcSender` + `isExportedIpcFunc` 后才分发 | `src/app/preload/preload.js:31-36`；`src/app/lib/ipc.js:384-390,735-740` |
| 目录/文件读取 | 目录来自原生 `openDialog`（含 sender 校验与目录记忆）；文件走 `readFile`(UTF-8) / `readFileAsBase64` | `src/app/preload/preload.js:19-24`；`src/app/lib/ipc.js:742-755`；`src/app/lib/fs.js:394-402` |
| authType 枚举 | `authTypeMap = { password, privateKey, profiles }`；zod 同步枚举 `['password','privateKey','profiles']`；SSH 表单默认 `password` | `src/client/common/constants.js:116-120`；`src/app/common/bookmark-zod-schemas.js:58-92`（`:64` 为 authType 枚举）；`src/client/components/bookmark-form/config/ssh.js:13-29`；`src/client/components/bookmark-form/common/ssh-auth-type-selector.jsx:5-7,13-31` |
| 批量/回滚 | `runImportTask` 分批 200、暂停 watcher、`onAbort` 恢复快照；watcher `reseed()` 对齐 | `src/client/common/import-task.js:46-71,115-160`；`src/client/store/watch.js:22-59,85-94`（引自 `windterm-import-design.md §1.3`） |

---

## 2. 解密模块边界（主进程 vs 渲染层）

### 2.1 决策

```mermaid
flowchart LR
    subgraph RENDERER[渲染层 · 向导]
        UI[主密码 Input.Password]
        RD[读 user.config / onekeys.config<br/>只抽 fingerprint + uuid/auth]
        PL[ImportPlan / 预览 / store 写入]
    end
    subgraph MAIN[Electron 主进程]
        IPC[asyncGlobals.windtermOp<br/>白名单 + sender 校验]
        DEC[windterm-crypto<br/>PBKDF2-SHA3-512 → AES-256-CBC]
        VS[vault service.status / isUnlocked]
        SEAL[vault-secrets.sealRow + withDek]
        ZERO[zeroKey / Buffer.fill(0)]
    end
    DB[dbAction 包装层<br/>vault-bookmarks.writeOne]

    UI -->|password 仅此一次| IPC
    RD -->|fingerprint + uuid/auth 密文| IPC
    IPC --> DEC
    DEC --> VS
    VS -->|enabled + unlocked| SEAL
    VS -->|locked| BLOCK[仅返回 vault-locked]
    VS -->|disabled| PLAIN[仅返回明文 password]
    SEAL -->|{_vault} 封套| PL
    PLAIN -->|password| PL
    BLOCK -->|无凭据字段| PL
    DEC --> ZERO
    SEAL --> ZERO
    PL --> DB
```

**放主进程的三条理由**：

1. **CPU 与 UI 响应**：PBKDF2-SHA3-512 × 100000 是重路径，主进程执行不阻塞向导渲染；Node `crypto.pbkdf2Sync(..., 'sha3-512')` 在主进程可用（Spike 已核验 Node v22），渲染层没有等价能力，放渲染层必然还要新增一次往返。
2. **减少明文暴露面**：Vault 模式下主进程把解密结果**直接封成 `_vault`** 再回渲染层，渲染层 store、React state、预览表格里都只有封套，没有密码明文；落库时 `writeOne` 因「无明文敏感字段」透传保留封套（`src/app/lib/vault-bookmarks.js:79-90`）。明文只在主进程解密函数栈内存在。
3. **复用既有安全闸门**：新增动作挂在 `asyncGlobals` 上（`src/app/lib/ipc.js:384-390`），自动继承 sender 校验与导出函数白名单（`:735-740`）；不新开 channel、不绕过 `vaultOp` 的既有约束。

### 2.2 主密码与明文的生命周期

| 对象 | 产生 | 存活范围 | 清零/去向 | 禁止事项 |
|---|---|---|---|---|
| WindTerm 主密码 | 向导 `Input.Password` 本地 state | 渲染层组件内存 → 一次 IPC 参数 | IPC 完成后渲染层立刻 `setPassword('')`；主进程入参 Buffer `fill(0)`，复用 `vc.zeroKey`（`src/app/common/vault-crypto.js:365-370`） | **不进 store、不落盘、不进日志、不回传渲染层、不写 fixture、不拼错误消息** |
| `fingerprint` / `auth` 密文 | 渲染层从两个 JSON 抽取 | 一次 IPC 参数 | 用完即弃 | 不写日志、不回显；`expect.*` 在渲染层就剥离，根本不发 |
| 派生 key / IV | 主进程 PBKDF2 | 单次解密调用栈 | `zeroKey` 尽力清零 | 不缓存、不跨请求复用、不返回 |
| 凭据明文 JSON | 主进程 AES 解密 | 单次 `sealRow` 或 legacy 返回前 | sealed 模式：`sealRow` 内 `stripSecrets` 后立即丢弃（`src/app/lib/vault-secrets.js:119-129`）；legacy 模式：按既有明文写入路径交回渲染层 | 不打印、不进 `ImportPlan` 的预览字段、不进统计、不进错误对象 |
| `_vault` 封套 | 主进程 `sealRow` | 可跨锁定/解锁长期存在 | 作为普通字段随 bookmark 落库 | 不含明文，允许进入 store 与 `dbAction` |

> **诚实边界**：JS 字符串在 V8 中不可变，无法保证「物理清零」；本设计的约束是**不持久化、不日志化、不回传、不留业务层引用**，Buffer 副本按 `zeroKey` 尽力而为。不把这一条写成「绝对零残留」。

---

## 3. IPC 契约

### 3.1 新增还是复用

| 选择 | 结论 | 依据 |
|---|---|---|
| 传输通道 | **复用** `window.pre.runGlobalAsync` → `'async'` channel | `src/app/preload/preload.js:31-36`；`src/app/lib/ipc.js:735-740` |
| 命名空间 | **新增** `asyncGlobals.windtermOp`（单一入口 + action 白名单） | 与 `vaultOp`（`src/app/lib/ipc.js:390`）平行；避免把第三方导入塞进 Vault 状态机 `handlers`（`src/app/lib/vault.js:364-387`） |
| 独立 ipcMain channel | **不新增** | 避免再开一条需要独立 sender 校验的口子；沿用既有闸门 |
| 渲染层读文件 | **保留在渲染层**，但只读 `user.config` + `terminal/onekeys.config`，且只抽 `fingerprint` / `uuid` / `auth` | 沿用 `windterm-import-design.md §3.1` 的「目录来自原生对话框 + 固定相对路径」；密文过 IPC 可接受，主密码只走一次 |

### 3.2 方法签名（仅签名，不含实现）

```text
// 渲染层 → 主进程（唯一新动作）
windtermOp('decryptCredentials', {
  password: string,                              // WindTerm 主密码；空串 = 不做解密
  fingerprint: string,                           // user.config.application.fingerprint 原文
  onekeys: Array<{ uuid: string, auth: string }> // 只含 UUID 与 base64 密文，expect.* 已剥离
}) → Promise<DecryptCredentialsResult>

// 主进程内部纯函数（可注入 fixture 单测，不碰 fs / electron / store）
decryptOneKeys({ password, fingerprint, onekeys }) → {
  ok: boolean,
  reason?: 'no-password' | 'no-fingerprint' | 'no-onekeys' | 'wrong-password' |
           'kdf-unavailable' | 'bad-config',
  items: Array<{ uuid: string, ok: true, fields: CredentialFields } |
                { uuid: string, ok: false, reason: string }>,
  counts: { total: number, decrypted: number, failed: number }
}
```

### 3.3 返回形状

```text
DecryptCredentialsResult = {
  ok: boolean,
  reason?: <同上，另加 'vault-locked'>,
  vault: { enabled: boolean, unlocked: boolean, mode: 'sealed' | 'legacy' | 'blocked' },
  totals: {
    onekeys: number,        // 请求里的条目数
    decrypted: number,      // 成功解出合法 JSON 的条目数
    failed: number,         // 单条失败数
    referenced: number,     // 被书签 session.oneKey 引用的条目数
    mapped: number,         // 实际写入书签的凭据数
    manualFill: number      // 需手工补填的书签数
  },
  items: Array<
    | { uuid: string, ok: true,
        username?: string,                       // session.user
        authType?: 'password',                   // 见 §4.2，首版只自动给 password
        passwordEnabled: boolean,
        vault?: { v: 1, data: string },          // sealed 模式：只有封套
        password?: string,                       // legacy 模式：只有明文，二者永不共存
        noteKey?: string }                       // 非敏感 i18n key，不含任何值
    | { uuid: string, ok: false,
        reason: 'bad-base64' | 'bad-json' | 'decrypt-failed' |
                'missing-field' | 'unsupported-oneKeyType',
        /* 无 username / password / vault */ }
  >,
  messageKey: string                             // i18n key，文案在 locales-extra.js
}
```

### 3.4 硬约束

- **主密码不回传**：返回对象（含错误分支）、日志、toast、`ImportPlan`、fixture 中都不出现入参 `password` 的回显；`noteKey`/`messageKey` 只给 key。
- **失败对象不带值**：单条失败只给 `uuid` + 枚举 `reason`，不回显密文、不回显解出的部分 JSON。
- **二选一**：`items[i].vault` 与 `items[i].password` 互斥；`sealed` 模式下返回体里**根本不存在** `password` 字段。
- **不接路径参数**：IPC 不接受任意文件路径；两个配置文件由已选目录 + 固定相对路径读取（`windterm-import-design.md §3.1`）。
- **来源校验**：`windtermOp` 必须在 `asyncGlobals` 的导出白名单内（`src/app/lib/ipc.js:736`），动作名按 own-property 判定，与 `vault.js:381-387` 口径一致。
- **不复用 `vaultOp`**：避免在 `vaultOp` 的 `action` 分支（`src/app/lib/vault-instance.js:128-149`）里混入导入逻辑，保持 SRP（`AGENTS.md:54-56`）。

---

## 4. 凭据字段映射表

### 4.1 明文 JSON 字段 → electerm 书签

| WindTerm 字段（Spike 确认的 key） | electerm 目标 | 转换 / 默认值 | 丢失或说明 |
|---|---|---|---|
| `session.user` | `bookmark.username` | `trim()` 后非空才写；与 `session.target` 含 `@` 拆出的 username 冲突时，**显式 `session.user` 优先**，后者标「推测值」的策略见 `windterm-import-design.md §4.1` | 空串不写，保留 electerm 默认 |
| `Password` | `bookmark.password`（legacy）或 `sealRow` 的输入（sealed） | **仅当 `PasswordEnabled === true`** 才使用；sealed 模式下主进程封进 `_vault`，渲染层只见封套 | 不写日志、不进预览文本；长度/内容不在本设计描述 |
| `PasswordEnabled` | 写 / 不写 `password` 的开关 + 预览状态 | `true` 才写；`false` 时即使 `Password` 有值也**忽略**（视为过期/禁用），预览标「凭据已禁用，需手工补填」，且不自动设 `authType` | 防止造出「有 authType 无密码」的坏书签 |
| `session.oneKeyType` | `bookmark.authType` | 见 §4.2；首版**只自动写 `'password'`**，其余取值不写 `authType` 并标需核对 | 数值枚举未确证，见 §10 |
| `uuidSalt` | **不导入** | 直接丢弃；不进返回体、不进 store、不进日志 | WindTerm 内部派生/校验用；electerm Vault 用自己的随机 salt（`src/app/common/vault-crypto.js:242`），不复用 |
| `session.oneKey`（在 `user.sessions[]` 中） | 连接键 | 与 `onekeys[].uuid` 相等即关联；找不到关联项 → 该书签标「需手工补填」 | 原设计已把它列为「不导入」，现改为「仅作关联键，不落库」 |
| `expect.username` / `expect.password` | **不导入** | 渲染层抽取阶段就剥离，不发 IPC | 加密 JSON 串，Spike 未覆盖，不猜算法 |
| `name` / `type`（`onekeys.config[]`） | **不导入** | 仅用于日志计数（只计数字面类型，不打印值） | 与 electerm 字段无一一对应 |

### 4.2 authType 枚举对应

| electerm 枚举 | 来源 | WindTerm 侧对应 | 首版处理 |
|---|---|---|---|
| `'password'` | `authTypeMap.password`，`src/client/common/constants.js:116-120`；zod `src/app/common/bookmark-zod-schemas.js:64` | `PasswordEnabled === true` 且 `oneKeyType` 属于「密码型」**或取值未确证但字段里只有 `Password` 可用** | 写 `authType:'password'`；与表单默认值一致（`src/client/components/bookmark-form/config/ssh.js:17`） |
| `'privateKey'` | `authTypeMap.privateKey`；UI 显示为 `privateKey/certificate`（`ssh-auth-type-selector.jsx:28-30`） | 推测为公私钥型 | **不自动写**：Spike 确认的 5 个字段里没有私钥正文，写了会造成「选了私钥但没有钥匙」。标「私钥型需手工补填」 |
| `'profiles'` | `authTypeMap.profiles` | WindTerm 无对应概念 | 永不自动写 |
| 未知 / 缺失 | — | `oneKeyType` 取值不在确证集合 | 不写 `authType`；只导可用的 `username`，其余手工补填 |

> **SSOT 纪律**：枚举只从 `src/client/common/constants.js:116-120` 与 `src/app/common/bookmark-zod-schemas.js:64` 读，映射模块不另写一份字符串表（`AGENTS.md:66,72`）。

### 4.3 `PasswordEnabled=false` 与 `uuidSalt` 的收口

- `PasswordEnabled=false`：**不写 password、不写 authType**；`noteKey` 指向「凭据已禁用，需手工补填」；计数计入 `manualFill`，不计入 `mapped`。
- `uuidSalt`：**可丢弃**。它不是 electerm Vault 的 salt，也不是可展示信息；保留只会增加敏感面。

---

## 5. Vault 封存路径

### 5.1 三条分支

| Vault 状态（由 `status()` / `isUnlocked()` 判定，`src/app/lib/vault.js:96-123,392-395`） | 模式 | 主进程返回 | 渲染层写入 | 明文是否经渲染层 |
|---|---|---|---|---|
| `enabled && unlocked` | `sealed` | `items[i].vault = {v,data}`（`sealRow` + `withDek`，`src/app/lib/vault-secrets.js:119-129`、`src/app/lib/vault.js:400-406`） | bookmark 带 `_vault`，无 `password`；`writeOne` 判 `collectSecrets` 为假 → 原样透传保留封套（`src/app/lib/vault-bookmarks.js:79-90`） | **否** |
| `enabled && !unlocked` | `blocked` | `ok:false, reason:'vault-locked'`，`items` 不含任何凭据字段 | 用户二选一：先解锁再导入 / 不导入凭据继续（等价原 P0） | **否** |
| 未启用（`enabled:false`） | `legacy` | `items[i].password`（明文） | 走既有 store → watcher → `dbAction`；`state.enabled=false` 时 `writeOne` 透传（`src/app/lib/vault-bookmarks.js:84-85`），由 `enc:`+safeStorage 整行加密落盘（`src/app/lib/sqlite.js:12-19,115-124`） | 是，与用户手工录入密码的既有行为一致 |

> legacy 分支是**有意识的兼容降级**，不是新造写库通道；UI 必须明示「Vault 未启用，凭据按 electerm 既有方式保存；建议启用主密码 Vault」。

### 5.2 完整调用时序

```mermaid
sequenceDiagram
    actor U as 用户
    participant M as WindtermImportModal
    participant FS as window.fs（主进程白名单）
    participant API as window.pre.runGlobalAsync
    participant W as windtermOp（主进程白名单动作）
    participant C as windterm-crypto（纯函数）
    participant V as vault service（单例）
    participant S as vault-secrets.sealRow
    participant ST as store/windterm-import + runImportTask
    participant WATCH as store/watch
    participant DB as dbAction → vault-bookmarks → sqlite

    U->>M: 选 profiles 目录 + 可选输入 WindTerm 主密码
    M->>FS: readFile(user.config) / readFile(terminal/onekeys.config)
    FS-->>M: JSON 文本（仅抽 fingerprint 与 uuid/auth，剥离 expect.*）
    alt 主密码为空
        M->>M: 凭据策略 = 不导入凭据（不读两个配置文件）
    else 主密码非空
        M->>API: runGlobalAsync('windtermOp','decryptCredentials',{password,fingerprint,onekeys})
        API->>W: 白名单分发（sender 校验，ipc.js:735-740）
        W->>C: decryptOneKeys(...) PBKDF2-SHA3-512 → AES-256-CBC
        C-->>W: items（明文 JSON 仅在此时存在） + counts
        C->>C: zeroKey(key/iv/password Buffer)
        W->>V: status() / isUnlocked()
        alt enabled + unlocked
            W->>S: withDek(dek => sealRow({username,password,authType}, dek))
            S-->>W: {_vault:{v,data}}（明文已 strip）
            W-->>M: mode='sealed', items 仅含 vault 封套 + 非敏感字段
        else enabled + locked
            W-->>M: mode='blocked', reason='vault-locked', 无凭据字段
        else disabled
            W-->>M: mode='legacy', items 含 password（既有路径）
        end
    end
    M->>M: 注入 CredentialMap → buildPlan → 三态预览
    U->>M: 确认导入
    M->>ST: applyPlan(勾选计划)
    ST->>ST: runImportTask 分批 200 / stopWatchers 3 个
    ST->>WATCH: push bookmarks（带 _vault 或 legacy password）
    WATCH->>DB: autoRun diff → insert
    alt sealed 或 legacy 且 Vault 未启用
        DB->>DB: writeOne 无明文 → 原样透传；sqlite 整行 enc: 加密
    else legacy 且 Vault 已启用但锁定
        DB-->>ST: 抛 vault-locked（vault-bookmarks.js:87-89）
        ST->>ST: onAbort 恢复快照 + watcher reseed（import-task.js:62-69 / watch.js:85-94）
    end
    DB-->>WATCH: 完成
    WATCH-->>M: ImportResult（扩展计数）
    M-->>U: 结果页 toast
```

### 5.3 导入过程中途锁定的处理

| 时点 | 行为 | 依据 |
|---|---|---|
| 解密前锁定 | 返回 `vault-locked`，不解密、不回传凭据；用户可解锁后重试，或选「不导入凭据继续」 | `src/app/lib/vault.js:400-406` 锁定时抛错，本设计不绕过 |
| 解密后、确认前锁定 | sealed 封套**不依赖当前 DEK**：DEK 只是被清零，密文仍可落库；`writeOne` 无明文→透传，导入可安全完成 | `src/app/lib/vault-bookmarks.js:79-90` |
| legacy 分支、写入中 Vault 变为启用/锁定 | `writeOne` 抛 `vault-locked` → `onAbort` 恢复快照 + `reseed()`，结果页报「导入中断，请解锁后重试」，不留半导入 | `src/app/lib/vault-bookmarks.js:87-89`；`src/client/common/import-task.js:46-71,115-160`；`src/client/store/watch.js:85-94` |
| 确认前 Vault 启用状态发生变化 | 确认时重新 `vaultOp('status')`；与解密时 `mode` 不一致则拒绝落库并要求重跑预览，避免 sealed/legacy 混淆 | 可靠性护栏，避免状态漂移 |

---

## 6. 向导集成

### 6.1 输入框位置与生命周期

| 决策 | 方案 |
|---|---|
| 放哪一步 | **选目录之后、预览之前**（第 2 步）。理由：解密结果决定预览里每条书签的「凭据」状态；放预览中会导致已生成的 `ImportPlan` 二次重建与勾选状态丢失。 |
| 形态 | 可选 `Input.Password`，标签「WindTerm 主密码（可选）」；helper 明示「仅用于本次解密，不保存、不回传、不写日志；留空 = 不导入凭据，需手工补填」。输入即视为本次授权，不额外加勾选框增加交互负担。 |
| 触发范围 | **仅当输入框非空**才读 `user.config` / `terminal/onekeys.config` 并调 IPC；留空时这两个文件完全不碰，保持原 P0 行为。 |
| 状态归属 | 密码只放向导组件本地 state，**不进 store**；IPC `finally` 与弹窗 `onCancel`/卸载时清空；失败重试必须重新输入。 |
| Vault 提示 | 输入框下方只读展示 `vaultOp('status')` 的结论：`Vault 已解锁 / 已锁定 / 未启用` + 对应后果（封存 / 需先解锁 / 既有方式保存）。状态读取复用已存在的 `vaultOp` 通道（`src/client/components/setting-panel/setting-vault.jsx:51` 的既有调用口径），不再开 IPC。 |
| Web 版 | 入口本来已禁用（`windterm-import-design.md §3.1`）；凭据输入随之不可用，不引入 web 端密码传输。 |

### 6.2 三态预览

**是，需要显示。** 在书签预览表格新增「凭据」列，三态互斥：

| 状态 | 触发条件 | 呈现 |
|---|---|---|
| `凭据将导入` | 该书签 `session.oneKey` 命中解密成功项且 `PasswordEnabled=true`；sealed 模式注明「已封入 Vault」 | 绿色标签 + 来源 UUID 后 4 位（不显示任何值） |
| `需手工补填` | 主密码留空 / 无 `session.oneKey` / 未找到对应 onekey / `PasswordEnabled=false` / Vault 锁定后选择「不导入凭据继续」 | 灰色标签 + `noteKey` 文案；等价原 P0 |
| `不可用（原因）` | 单条解密失败、未知 `oneKeyType`、私钥型、Vault 锁定且未选降级 | 橙色标签 + 枚举原因的 i18n 文案；点击可看原因，不显示值 |

> 「不支持协议」「跳过重复」等原有状态保持不变，凭据列是**附加维度**，不覆盖原有状态语义（`windterm-import-design.md §3.3`）。

### 6.3 结果页计数扩展

原「新增 X 书签 / Y 分组 / Z 快速命令，跳过 N」扩展为：

| 计数 | 含义 |
|---|---|
| `credentialsImported` | 实际写入书签的凭据数（= `totals.mapped`），其中 `sealedCount` / `legacyCount` 分列 |
| `credentialsManualFill` | 需手工补填的书签数（`totals.manualFill`） |
| `credentialsFailed` | 单条解密失败数（`totals.failed`） |
| `credentialsBlocked` | 因 Vault 锁定而放弃凭据导入的条目数（`mode='blocked'` 时计入） |

所有计数只来自 `DecryptCredentialsResult.totals`，不在渲染层重新解密或重算密码学内容。

---

## 7. 失败降级（四情形 + 一兼容情形）

| 情形 | 检测点 | 行为 | 用户提示（i18n key） | 是否写 store |
|---|---|---|---|---|
| **主密码错误** | 所有 `auth` 均解不出合法 JSON → `reason:'wrong-password'`（Spike：错误密码 0/8） | 不写任何凭据；非凭据导入照常；不缓存错误密码；允许清空输入框重试 | `windtermWrongMasterPassword`：「主密码不正确，凭据需手工补填」；连续 3 次改提示「请确认密码来源」 | 仅写非凭据部分 |
| **部分条目解密失败** | 单条 `bad-base64` / `bad-json` / `decrypt-failed` / `missing-field` | 成功项照常导入（sealed 或 legacy）；失败项标「不可用」并计入 `manualFill`/`failed`；错误对象只含 `uuid` + 枚举原因 | `windtermSomeCredentialsFailed`：「N 条凭据无法解密，对应连接需手工补填」 | 成功项写，失败项按手工补填写 |
| **无凭据条目** | `onekeys.config` 不存在 / 空数组 / `session.oneKey` 无引用 → `reason:'no-onekeys'` 或 `totals.referenced===0` | **不报错**，静默跳过解密；全部书签标「需手工补填」，等价原 P0 | `windtermNoCredentials`：「未发现可导入的凭据，请手工补填」 | 只写非凭据部分 |
| **Vault 锁定** | `status().enabled && !status().unlocked` → `mode:'blocked'` | 主进程不解密、不回传任何凭据；用户二选一：先解锁（走既有 `vaultOp('unlock')`，`src/app/lib/vault.js:171-188`）后重试 / 不导入凭据继续 | `windtermVaultLocked`：「Vault 已锁定：解锁后可加密导入，或选择不导入凭据继续」 | 选继续时只写非凭据部分；否则不写 |
| **兼容：WindTerm 未启用主密码 / Node 不支持 sha3-512 / 版本差异** | `user.config` 无 `application.fingerprint` / `reason:'no-fingerprint'`、`'kdf-unavailable'`、`'bad-config'` | **不猜算法、不静默替换**；整批凭据降级为手工补填；非凭据导入继续 | `windtermCredentialUnsupported`：「当前配置无法解密凭据，已跳过；请手工补填」 | 仅写非凭据部分 |

**共同纪律**：所有错误对象只携带枚举 `reason` 与计数，不携带明文字段、不打印密文、不把原始异常对象透传到渲染层（`src/app/lib/vault.js:9-14` 的「口令不进输出」口径延伸到本模块）。

---

## 8. 任务分解（在原 T01–T05 基础上新增 T06–T09）

> 原 T01–T05 保持原依赖与交付不变；仅 T04（UI）与 T05（回归/文档）需按本节追加验收点。新增 4 个任务，均 ≥3 个文件，依赖尽量收敛到 T06/T07。

### T06 · 主进程解密内核与 IPC 契约

- **优先级**：P0
- **依赖**：T02（合成 fixture 口径）；无其他前置
- **源文件**：`src/app/common/windterm-crypto.js`（新增，纯函数/零 fs）、`src/app/lib/windterm-credential.js`（新增，IPC 动作编排 + Vault 状态分支 + 封存调用）、`src/app/lib/ipc.js`（`asyncGlobals.windtermOp` 注册，改 `:384-390` 附近）、`src/test/fixtures/windterm/onekeys.config.json`（合成脱敏密文 + 已知测试口令）、`src/test/unit-ci/windterm-crypto.spec.js`（新增）
- **交付**：`decryptOneKeys({password, fingerprint, onekeys})` 纯函数；`windtermOp('decryptCredentials', ...)` 动作；不会从返回值/日志泄漏主密码。
- **验收**：用**自造** fixture 断言 key/iv 派生长度与切分位置、解密成功计数、错误口令 0 成功、坏 base64/坏 JSON 单条失败不拖垮整批；断言 `zeroKey` 被调用；断言返回值任何路径都不含入参 `password` 字段；`ipc.js` 中新动作落在白名单且 sender 校验路径不变（`ipc.js:735-740`）。

### T07 · 字段映射与封存分支

- **优先级**：P0
- **依赖**：T06
- **源文件**：`src/client/common/windterm-credential-map.js`（新增，纯函数、零 React/零 store）、`src/app/lib/windterm-credential.js`（sealed 分支接入 `vaultInstance.getVaultService().withDek` + `vault-secrets.sealRow`）、`src/test/unit-ci/windterm-credential-map.spec.js`（新增）、`src/test/unit-ci/windterm-credential-ipc.spec.js`（新增）
- **交付**：§4 映射表逐字段落定；`PasswordEnabled=false` 不写密码；`uuidSalt` 被丢弃；`authType` 只取 SSOT 枚举；sealed/legacy/blocked 三分支返回形状契约。
- **验收**：`sealed` 分支返回值中不存在 `password` 键且存在 `vault.data`；`legacy` 分支二者互斥；锁定时 `items` 无凭据字段；用注入的 `status()/withDek()` 模拟中途锁定，断言抛 `vault-locked` 且无明文外泄。

### T08 · 向导主密码输入、三态预览与结果计数

- **优先级**：P0
- **依赖**：T04（原向导）、T06、T07
- **源文件**：`src/client/components/windterm-import/windterm-import-modal.jsx`（改：可选密码输入 + Vault 状态条 + IPC 触发 + 卸载清零）、`src/client/components/windterm-import/windterm-preview.jsx`（改：凭据三态列）、`src/client/store/windterm-import.js`（改：`applyPlan` 接收 credentialMap）、`src/client/common/windterm-plan.js`（改：注入凭据状态）、`src/client/components/windterm-import/windterm-import.styl`（改：仅本功能样式）、`src/app/common/locales-extra.js`（改：en/zh_cn 词条）
- **交付**：§6 全部交互；不触碰 `modal-scroll.styl` / `modal.jsx`，因此不触发 `AGENTS.md:85-88` 的强制实机探针。
- **验收**：留空输入时**不产生任何对 `user.config`/`onekeys.config` 的读取**（spy 断言）且预览全为「需手工补填」；输入后三态正确；弹窗关闭后组件 state 中密码为空；结果页计数与 `totals` 一致；各语言无驼峰 key 回显（`src/app/common/locales-extra.js:5-8`）。

### T09 · 凭据契约回归、回滚验证与文档归档

- **优先级**：P0
- **依赖**：T06、T07、T08
- **源文件**：`src/test/unit-ci/windterm-crypto.spec.js`、`windterm-credential-map.spec.js`、`windterm-credential-ipc.spec.js`（补边界用例）、`src/test/unit-ci/windterm-plan.spec.js`（改：凭据注入后的判重/跳过不回退）、`docs/windterm-analysis/windterm-credential-import-design.md`、`docs/windterm-analysis/windterm-import-design.md`、`docs/windterm-analysis/{sequence-diagram,class-diagram}.mermaid`
- **交付**：四种降级情形 + Vault 中途锁定的契约用例；七维度实现自检留痕；矛盾结论回填。
- **验收**：`npm run test-unit-ci` 通过，**同时看退出码与 `# cancelled`**（`AGENTS.md:78`）；断言取消后 store 与 watcher 快照一致；文档中的 `file:line` 与源码逐条复核通过。

### 任务依赖图

```mermaid
graph LR
    T02[T02 纯解析与映射层] --> T06[T06 解密内核与 IPC]
    T04[T04 原导入向导 UI] --> T08[T08 向导凭据集成]
    T06 --> T07[T07 映射与封存分支]
    T06 --> T08
    T07 --> T08
    T06 --> T09[T09 回归与文档归档]
    T07 --> T09
    T08 --> T09
```

---

## 9. AGENTS.md §6 七维度自检（设计阶段取舍）

| 维度 | 一句话取舍 |
|---|---|
| **功能** | 主路径「输入主密码 → 解密 → 封存 → 预览 → 落库」与「留空 = 原 P0」都定义完整；错误口令/部分失败/无凭据/Vault 锁定/未启用主密码五种边界均有显式结果与手工补填出口，不留静默错路。 |
| **性能** | 100000 轮 PBKDF2 放主进程且**每个 onekey 复用同一派生 key/iv 一次派生、逐条解密**（Spike：8 条），不发 N 次 IPC；预览分页沿用 50 条/页，落库沿用 200/批；不做 UI 线程阻塞。 |
| **可靠性** | 解密失败不写 store；Vault 中途锁定分「已封存照常落库」与「legacy 抛错 → `onAbort` 回滚 + `reseed()`」两条明确路径（`import-task.js:62-69`、`watch.js:85-94`）；所有错误可见且不吞。 |
| **资源消耗** | 主密码与派生 key 用完 `zeroKey`；密文只抽 `uuid`/`auth`（剥离 `expect.*`）后一次 IPC；不新增临时文件、不写仓库、不进回收站（符合 `AGENTS.md:7-33`）；封套随书签正常落库，无长期驻留明文。 |
| **安全** | **主密码只进主进程一次、不回传/不落盘/不日志/不进 store**；Vault 模式下明文只存在于主进程解密栈，交回渲染层的是 `_vault` 封套；IPC 沿用 sender 校验 + 导出白名单（`ipc.js:735-740`）；不复用/绕过既有 Vault 护栏（`AGENTS.md:100`）。 |
| **可维护性** | 解密纯函数 / IPC 编排 / 字段映射 / 向导 UI 四层各自单一职责；枚举只从 `constants.js:116-120` 与 `bookmark-zod-schemas.js:64` 读（SSOT）；每层有 unit-ci 契约兜底（`AGENTS.md:54-66,77`）。 |
| **兼容性** | **WindTerm 未启用主密码、salt 位置变化、Node 不支持 sha3-512 一律「跳过凭据 + 手工补填」，不猜算法不降级替换**；Web 版入口仍禁用；Vault 未启用走既有 `enc:`+safeStorage 路径（`sqlite.js:12-19,115-124`），不破坏既有书签/快速命令数据。 |

---

## 10. 风险与待明确

| 项 | 影响 | 缓解 / 待确认动作 |
|---|---|---|
| **不同 WindTerm 版本 salt 位置变化** | 取不到 `application.fingerprint` → 全批解密失败 | 首版按 v10 样本；找不到字段即 `no-fingerprint` 降级手工补填，不猜其他字段。待用户/社区提供 v11+ 样本后再加探测。 |
| **`session.oneKeyType` 数值枚举未确证** | 可能把私钥型误判为密码型，或漏导合法密码 | 首版只自动写 `'password'`；其余不写 `authType` 并标需核对。需一份含不同类型 onekey 的脱敏样本补全枚举表。 |
| **私钥凭据是否也在同一 auth 里** | 私钥型连接仍需手工补填 | Spike 只见 5 个字段、未见私钥正文；如果后续样本出现，另开增量设计，且必须复用 `SECRET_KEYS.privateKey`（`vault-secrets.js:16-23`）封存，不在本设计偷加。 |
| **WindTerm 未启用主密码的形态** | `auth` 可能不是 AES 密文，而是明文 JSON 或另一套算法 | 不尝试解密、不猜；`reason:'bad-config'` → 手工补填。需样本驱动。 |
| **Node/Electron 最低版本的 sha3-512 支持** | 老版本 `pbkdf2Sync` 不支持该 digest | 主进程启动/调用时探测，`kdf-unavailable` → 手工补填；**绝不静默换成 sha256**。仓库本身已有 Node 版本分支先例（`src/app/lib/db.js:12-18`），按同样纪律处理。 |
| **`expect.username` / `expect.password` 仍不可还原** | 部分键盘交互型登录无法自动填 | 明确不导入；如后续 Spike 突破，另立增量。 |
| **主密码在 V8 字符串中不可物理清零** | 理论上的内存残留 | 依赖「不入日志/不入 store/不回传/不持久化」的流程约束 + Buffer `zeroKey` 尽力而为；不在文档里承诺绝对零残留。 |
| **Vault 停用期间导入 sealed 书签** | 封套无法解开，连接时无密码 | 向导在确认前重查 `status()`；若 Vault 从启用变停用，拒绝写入并要求重跑预览（与 §5.3 状态漂移护栏合并实现）。 |
| **错误口令反复重试的 CPU 成本** | 每次 100000 轮 PBKDF2 | 不锁定用户 Vault；UI 在连续 3 次错误后改为提示检查来源，按钮加短时禁用（不引入新依赖）。 |
| **许可证边界** | WindTerm 源码 Apache-2.0（非 GPL），但根 LICENSE 缺失 | 只按 Spike 结论使用**算法参数与数据字段**，不拷贝任何 WindTerm 源码；自写实现，沿用 `windterm-import-design.md §11` 的口径。 |

---

## 11. 参考与证据索引

- 增量上游：`docs/windterm-analysis/windterm-import-design.md`（§2.2、§3.1、§3.3、§4.1、§7、§9-§12）、`docs/windterm-analysis/windterm-features.md:18`
- 本机 Spike：team-lead 验证记录（未落盘凭据内容；本报告只引用字段 key 与计数）
- WindTerm 上游源码：`src/Utility/Cryptographic.cpp:25-28,30-32,73-85`
- electerm 源码：本文各表 `file:line`，重点 `src/app/common/vault-crypto.js`、`src/app/lib/vault-secrets.js`、`src/app/lib/vault.js`、`src/app/lib/vault-instance.js`、`src/app/lib/vault-bookmarks.js`、`src/app/lib/db.js`、`src/app/lib/sqlite.js`、`src/app/lib/ipc.js`、`src/app/preload/preload.js`、`src/app/lib/fs.js`、`src/client/common/constants.js`、`src/app/common/bookmark-zod-schemas.js`、`src/client/common/import-task.js`、`src/client/store/watch.js`

---

## 12. 实现归档（T06–T09，2026-11-23）

> 工程师实现留痕。所有“现状”按落地源码为准；以下偏差均已在新版单测中钉死。

### 12.1 落地文件

| 任务 | 文件 |
|---|---|
| T06 | `src/app/common/windterm-crypto.js`（纯解密内核）、`src/app/lib/windterm-credential.js`（IPC 编排/Vault 三分支）、`src/app/lib/ipc.js`（`asyncGlobals.windtermOp` 注册）、`src/test/fixtures/windterm/onekeys.config.json`（合成密文 + 已知测试口令）、`src/test/unit-ci/windterm-crypto.spec.js` |
| T07 | `src/client/common/windterm-credential-map.js`（三态/合并/计数回填）、`src/test/unit-ci/windterm-credential-map.spec.js`、`src/test/unit-ci/windterm-credential-ipc.spec.js` |
| T08 | `src/client/components/windterm-import/windterm-import-modal.jsx`、`windterm-preview.jsx`、`windterm-import.styl`、`src/client/store/windterm-import.js`、`src/app/common/locales-extra.js`，以及基础向导 T01–T05（`windterm-locator/json/escape/parser/mapper/dedup/plan.js`、两处入口、`main.jsx`、`init-state.js`、`store.js`） |
| T09 | `src/test/unit-ci/windterm-parser.spec.js` 与三组凭据 spec 的边界用例；本文 §12 |

### 12.2 与设计的偏差（均有理由）

1. **基础向导 T01–T05 一并实现**：开工核验时仓库无任何 WindTerm 源码，T08 无挂载点，P0 功能无法使用；按 `windterm-import-design.md §9` 的最小范围补齐，不改既有导入/导出路径。
2. **`totals.referenced/mapped/manualFill` 由渲染层回填**：IPC 入参固定为 `{password, fingerprint, onekeys}`，主进程看不到 `session.oneKey` 引用关系；主进程只回 `onekeys/decrypted/failed` 与实际写出的 `mapped/manualFill` 参考值，`credential-map.finalizeCredentialTotals()` 按书签引用重算。
3. **`session.oneKeyType` 不做数值过滤**：数值枚举未确证；首版只写三值枚举中的 `'password'`，且只在 `PasswordEnabled===true && Password` 非空时写，不据未知数值猜 `privateKey/profiles`（避免“选了私钥却没钥匙”）。
4. **Vault 状态读失败按 `blocked` 处理**：不新增 `vault-unavailable` reason，沿用 `vault-locked` 的“不回任何凭据”安全侧。
5. **bookmark 批量写入走 `store.addBookmarks(..., {force:true})`**：判重已在 `buildWindtermPlan` 完成，`force` 避免二次判重误伤来源幂等项；同时满足仓库“除 store 外不得裸写 bookmarks”的既有卡点（`bookmark-dedup.spec.js`）。
6. **fixture 自含测试口令与 fingerprint 元数据**：均为合成值，不含任何真实凭据；用于可重复生成/解密，不写入业务 store。
7. **QA 第 1 轮审计修复（2026-11-23）**：
   - `buildWindtermPlan` 真正调用 `applyCredentialToBookmark`，legacy 书签带 `password + authType + username`，sealed 书签带 `_vault`；判重先于凭据注入，跳过项不带任何凭据拷贝。
   - `pickPlanItem` 改白名单只剥 `_checked/_status/_reason/_credentialState/_noteKey`，保留 `_vault` 封套（`vault-secrets.js:36`）。
   - `modeOf` fail-closed：`null` / `{}` / 缺 `enabled` 布尔位一律 `blocked`。
   - legacy/ sealed 两个分支都回 `authType`；补齐复数 messageKey `windtermCredentialsSealed` / `windtermCredentialsLegacy`。
   - 回归：`npm run test-unit-ci` 6777 条（通过 6776、跳过 1、fail 0、cancelled 0），含 QA `windterm-audit.spec.js` 42 条全绿。
   - 分组按 `windtermUuid` 回查（不再用 sessions 下标配 bookmarks）：判重跳过前面的 session 时，书签不会挂进别人的分组，也不会产生只有空壳的分组。

### 12.3 AGENTS.md §6 七维度实现取舍

- **功能**：输入主密码→解密→封存→三态预览→落库，与留空等价原 P0 两条路径都可用；错误口令/部分失败/无凭据/Vault 锁定/未启用主密码五类降级均有枚举 reason + i18n 出口。
- **性能**：PBKDF2 在主进程只派生一次、逐条复用 key/iv；预览每页 50、落库 200/批；IPC 仅一次凭据往返。
- **可靠性**：封存失败/中途锁定整批丢弃；legacy 写入期锁定由既有 `writeOne` 抛 `vault-locked` → `onAbort` 恢复快照 + watcher `reseed()`；确认前重查 Vault status 防漂移。
- **资源消耗**：密码 Buffer、派生串、key/iv、密文字节与明文字节都尽力清零；`expect.*` 在渲染层剥离；合成 fixture 之外不落临时文件。
- **安全**：主密码只进主进程一次、不回传/不日志/不落盘/不进 store；sealed 返回体根本没有 `password` 键；失败项只有 `uuid + ok + reason`；IPC 沿用 sender 校验 + own-property 白名单。
- **可维护性**：解密纯函数 / IPC 编排 / 字段映射 / 向导 UI 四层单一职责；`PASSWORD_AUTH_TYPE` 与 zod 枚举由契约单测对齐；每层有 unit-ci 兜底。
- **兼容性**：未启用主密码、sha3-512 不可用、版本差异一律“跳过凭据 + 手工补填”；Vault 未启用走既有 `enc:`+safeStorage；未触碰 `modal.jsx`/`modal-scroll.styl`/`DbGridTable`，不触发 §5.3 CDP 探针。
