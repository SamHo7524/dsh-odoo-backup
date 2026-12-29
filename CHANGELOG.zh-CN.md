# 更新日志

[English Changelog](./CHANGELOG.md) · [README](./README.md) · [中文 README](./README.zh-CN.md)

`dsh-odoo19-backup` 的全部重要变更记录于此。`0.1.0`–`0.1.6` 为内部快照版本（大写包名 `@local/DSH-ODOO19-Backup`）；`0.1.7` 是首个公开 GitHub 版本，标识已全量小写。

格式参考 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)。日期均为 Asia/Shanghai（UTC+8）。

## [0.7.2] — 2026-12-29

**修复（设置页三项真实问题）：自动填充预览计数、目录型额外路径敏感文件泄露、三通道受控产物缺少主密钥入口。**

### 修复

- **自动填充预览永远显示「新增 0 项 / 移除 0 项」：** `client.js` 读 `plan.added` / `plan.removed`，而 `planAutoFill()` 返回的列表在 `plan.diff.added` / `plan.diff.removed`。现统一用 `planDiff()` 读取，预览摘要与明细都显示真实条目（6 项可执行路径不再被隐藏）。
- **敏感文件通过目录型 `extraPaths` 绕过保护：** `.env` / 私钥作为独立候选会被正确拒绝，但把它们的**父目录**（如 `/root/.hermes/profiles/cs-main`）加入 `extraPaths` 后，`tar -C <dir> .` 会把目录内全部文件打包，敏感文件借此绕过 `secrets_bundle` 边界。远端打包脚本现**无条件**排除任意层级的 `.env`、`*.pem`、`*.key`、`id_rsa`、`id_ed25519`、`shadow`、`passwd`，不依赖调用方传参；同时在 JS 侧导出同名判定供复用。已在真实 Linux（Ubuntu 24.04 / GNU tar 1.35）与 Git Bash 验证：多层敏感文件被排除，正常文件与用户排除项仍生效。
- **`secrets_bundle` 主密钥没有入口：** `prepareThreeChannels` 需要 `masterKey` 而界面无输入，导致三通道产物无法生成。现主密钥存于 **DSH Credentials**（引用名 `ODOO_BACKUP_SECRETS_MASTER_KEY`，独立于备份口令，不写入插件配置、界面不回显），新增 `/secrets-master-key-status`、`/set-secrets-master-key`、`/unset-secrets-master-key` 路由与设置页密码框，`service.prepareThreeChannels` 自动解析（工具显式传参优先）。

### 验证

- 新增 `test/v072-extras-sensitive-exclude.test.js`（V072-1..3）与 `test/v072-ui-masterkey.test.js`（V072-UI1..3、V072-MK1..4）；V072-UI3 从 `client.js` 原文提取 `planDiff` 并用真实 `planAutoFill` 输出执行。
- 全量测试 1436 通过、0 失败、2 跳过。

## [0.7.1] — 2026-12-28
## [0.7.1] — 2026-12-28

**修复（补齐三通道执行链）：v0.7.0 只交付了通道模型与预检接线，却没有产生通道产物的路径，`E_SECRETS_BUNDLE_REQUIRED` / `E_SQLITE_SNAPSHOT_REQUIRED` 指向了一个永远填不满的通道。v0.7.1 补上远端取回链、入口与随包分发。**

### 新增

- **`lib/three-channel-remote.js`** —— 远端执行链：
  - `snapshotSqliteRemote`：远端用 Python 的 SQLite Online Backup API 生成一致性快照，再拉回本机暂存；**全程不裸拷贝活动 `.db` / `.db-wal` / `.db-shm`**。
  - `fetchSecretsRemote`：敏感文件以 base64 回传到**内存**，并对路径集合与顺序双重核对；不一致则整体失败。
  - `downloadRemoteFile`：基于 `buildScpArgs` 的 SCP 下载（`ssh.js` 未导出 `scpDownload`）。
  - `prepareThreeChannels` 改走此链：快照远端生成后拉回本机暂存，敏感文件在内存中直接进 AEAD 加密，明文不落盘、用后清零。
- **随包分发** —— `lib/backup.js` 把 MANIFEST 升到 `formatVersion 2.3`，登记脱敏的 `sqliteSnapshots` / `secretsBundle`；`service.backup` 透传已验证的三通道清单。旧 2.2 包仍可读。
- **路径语义拆分** —— 新增 `validateRemoteLogicalPath`（仅 POSIX，拒绝盘符 / UNC / 反斜杠）与 `validateLocalPath`（本机平台语义）；`validateAbsPath` 保留为本地别名；新增 `packSecretBuffer`（内存明文直进 AEAD）。
- **入口** —— 发现治理面板新增「生成三通道受控产物」按钮与产物清单（通道 / 路径 / 摘要）；`odoo_backup` 新增 `prepareThreeChannels` 动作，`/three-channel/prepare` 路由加 confirm 门禁；两者均要求显式 `confirm=true`。

### 修复

- **v0.7.0 死胡同**：两条阻断错误现在指向一条真正能填满的通道，而不是永远产不出的产物。
- **跨平台路径校验**：远端逻辑路径与本地落地路径分开校验，Linux 远端路径与 Windows 本地路径不再共用一条规则。

### 验证

- `test/v071-three-channel-remote.test.js`（V071-1..10）：路径拆分、远端快照脚本方向、取回路径/顺序双重核对、摘要不一致、往返、注入 exec/scp、入口齐备、MANIFEST 2.3 与零硬编码主机/业务名。
- 真实 Linux（Ubuntu 24.04 / Python 3.12.3）：生成的远端脚本真跑通过 —— WAL 活动库并发写入下产出 `integrity=ok`、801/801 行、权限 `600`；敏感文件取回返回预期 base64 与摘要。
- 全量测试 1426 通过、0 失败、2 跳过。

## [0.7.0] — 2026-12-28

**功能（完整恢复路径）：三条备份通道 —— `extra_paths`、`sqlite_snapshots`、`secrets_bundle` —— 并提供受控事务恢复。发现层现在能区分「不能进 extraPaths」与「未覆盖」，必需依赖不再是死结。**

### 新增

- **通道模型（`lib/discovery-model.js`）：** 每个候选携带按通用证据派生的 `channel`（`sqlite_db` → `sqlite_snapshots`；`sensitive_file` → `secrets_bundle`；其余 → `extra_paths`）。零主机名、业务名硬编码。
- **按已验证产物判定覆盖（`lib/discovery-governance.js`）：** `analyzeCoverage` 接受已验证的 `sqliteSnapshots`（integrity check `ok` + 严格 SHA-256）与 `secretsBundle`（encrypted + 严格 SHA-256），把对应候选标为 `covered_full` 并附证据。摘要格式非法的候选保持 fail-closed。
- **可执行的预检错误码（`lib/discovery-preflight.js`）：** 必需的 `.env` 类文件改为 `E_SECRETS_BUNDLE_REQUIRED`，必需的活动 SQLite 库改为 `E_SQLITE_SNAPSHOT_REQUIRED`（不再给会误导的 `E_REQUIRED_NOT_COVERED`）；`requiredBlocking` 保持 `true`。
- **`lib/sqlite-snapshot.js`：** 基于 SQLite Online Backup API 的一致性快照，严格路径校验、`PRAGMA integrity_check`、SHA-256 校验、`0600` 权限、半成品自动清理。已在真实 Linux（Ubuntu 24.04 / Python 3.12）验证：WAL 活动库并发写入下产出 `integrity=ok`、501/501 行、权限 `600`。
- **`lib/secrets-bundle.js`：** 敏感配置受控加密通道 —— HKDF-SHA256 独立派生、AES-256-GCM AEAD 并把逻辑路径绑定为 AAD（跨路径调包失败）、保留权限位、清单与日志零明文。
- **`lib/controlled-restore.js`：** 三通道事务恢复 —— 角色断言（`role=restore`）、显式非根 `targetRoot`、越界拒绝、预览 → 显式确认、事务 journal（未完成/损坏即阻断）与失败自动回滚。
- **服务层接线（`lib/service.js`、`index.js`）：** 已验证的通道清单按服务器持久化并回喂到每次预检，使「备份真正完成后预检转绿」建立在证据上，而不是靠排除候选。新增 `/three-channel/prepare`、`/three-channel/restore-preview`、`/three-channel/restore-execute` 三条路由。

### 修复

- **SQLite 快照方向错误：** 生成的 Python 在目标连接上调用 `backup()` 且源为只读连接，导致空快照或 `attempt to write a readonly database`。现由源连接执行 `backup(目标)`。
- **跨平台路径校验：** `validateAbsPath` 只接受 POSIX 绝对路径，导致 Windows 宿主的本地恢复端不可用；现接受 POSIX、盘符与 UNC 绝对路径，仍拒绝相对路径、根目录、`..` 穿越与控制字符。

### 验证

- `test/v070-three-channel.test.js`（TC-1..11）：通道分类、可执行预检码、基于证据转绿、摘要非法 fail-closed、快照解析 fail-closed、真实 WAL 快照、加密通道零明文与 AAD 绑定、事务恢复、全部安全门禁、回滚，以及零硬编码主机/业务名。
- 全量测试 1415 通过、0 失败、2 跳过。

## [0.6.5] — 2026-12-28

**修复（发现治理界面统计）：`autoFillableCount` 与 `blockedCount` 现在来自真实自动填充规划与预检结果；治理规则完全不变。**

### 修复

- **`autoFillableCount`：** 此前 `client.js` 读 `summary?.autoFillableCount ?? '—'`，但 `summarizeState()` 从未计算该字段，界面恒显示「可写自动填充 — 项」。现在 `summarizeState()` 调用 `planAutoFill()`，取实际 `autoSelectedPaths.length`（当前策略下可执行数量；真正写入仍需二次预览确认）。该数量与「候选数量」「required 缺失数量」明确区分。
- **`blockedCount`：** `getDiscovery` / `listDiscovery` 把 `preflight.summary.errors` 写入 `summary.blockedCount`，界面同时显示「阻断 N 项」。
- **不降低安全门槛：** `requiredBlocking` 保持 `true`；`.env`（`sensitive_file`）与活动 SQLite 数据库（`sqlite_online_backup_required`）仍被自动填充拒绝并在预检中阻断备份。敏感配置专用备份通道与 SQLite 一致性快照另立治理任务。
- **回归测试：** `test/discovery-summary.test.js`（SUM-1..5）验证统计来自真实规划且安全规则不变。全量测试 1405 通过、0 失败、1 跳过。

## [0.6.4] — 2026-12-28

**功能（设置界面）：插件设置页现在显示实际使用的版本号。**

### 新增

- **设置页标题显示版本徽标：** `OdooBackupPanel` 渲染 `dsh-odoo-backup v<版本>`（等宽字体、`data-testid="plugin-version"`、`aria-label="插件版本"`）。初始值为与 `package.json` 同步的编译期兜底 `PKG_VERSION`；挂载后请求 Host 路由 `GET /odoo-backup/version`，更新为实际加载的包版本。
- **Host 新增 `/odoo-backup/version` 路由：** 只读、受同源校验保护；返回 `{ ok: true, version }`，版本来自已加载插件的 `package.json`（导出的 `PLUGIN_VERSION` 通过 `readFileSync(new URL('./package.json', import.meta.url))` 读取），因此显示的就是实际运行的版本，不会与发布版本漂移。
- **回归测试：** `test/plugin-version.test.js` 覆盖 Host 路由、客户端版本徽标渲染，以及 `PKG_VERSION` 与 `package.json` 保持一致。

0.6.2 全部安全加固与 0.6.3 `DiscoveryPanel` 作用域修复保持不变。

## [0.6.3] — 2026-12-28

**修复（设置界面）：修正 `DiscoveryPanel` 作用域，点击「额外路径发现与治理」可正常展开，不再导致设置页空白。**

### 修复

- **点击「额外路径发现与治理」设置页空白：** `client.js` 中 `function DiscoveryPanel({ server, onClose })` 被误插入 `TrustHostPanel` 的 `<input type="file" onChange>` 回调内，夹在 `if (!realPath) { ... return; }` 与第 492 行 `patch({ keyPath: realPath, ... })` 之间。点击治理按钮时 `OdooBackupPanel` 在 `apply(ctx)` 作用域渲染 `h(DiscoveryPanel, ...)`，抛出 `ReferenceError: DiscoveryPanel is not defined`，`settings.section` 插槽崩溃（`slot.crashed`、`abdicated: true`），整页空白。由于语法合法，`node --check` 无法检出。已将 218 行 `DiscoveryPanel` 代码块逐字节移出回调，置于 `TrustHostPanel` 闭合之后、`OdooNavIcon` 之前，与 `TrustHostPanel` / `OdooNavIcon` / `OdooBackupPanel` 同处 `apply(ctx)` 作用域，业务逻辑零改动。
- **回归测试：** 新增 `test/client-discovery-scope.test.js`，覆盖作用域深度断言与真实 React 18 `renderToStaticMarkup` 渲染 `settings.section`、`DiscoveryPanel` 展开及 `TrustHostPanel`；修复前 RED（4 项失败，作用域深度 `disc=7 trust=4`），修复后 GREEN（4/4）。全量测试 1396 通过、0 失败、1 跳过。

0.6.2 全部安全加固（任务归属凭证 `.dsh-task-owner`、封闭删除范围、tar SHA-256 与成员清单、stdin 完整性）保持不变。

## [0.6.2] — 2026-12-26

**安全修复（fail-closed）：明文清理现在绑定可验证的任务身份与封闭删除范围。Linux 真实 Shell 攻击验收在 0.6.2 初版守卫中发现四类跨任务 / 任意目录删除缺陷，已全部修复并复验。本版本发布前未做任何生产部署。**

### 安全

- **先认证任务身份，再删除：** 新建远端备份任务在外层 tar 打包完成后写入 CSPRNG 归属凭证 `.dsh-task-owner`（`randomBytes(16)`），因此不会进入用户备份包。凭证随分片 manifest 的 `taskNonce` 持久化，续传沿用。清理要求凭证是普通文件（非符号链接）且内容与本次调用 nonce 一致，从而区分「本任务」与「结构完全相同、同样合法的其他任务」。
- **封闭删除范围：** 两条远端清理路径均移除 `rm -rf "$W"`。脚本核对已认证 tar 的 SHA-256、要求 tar 与 workDir 同名成套、比对 tar 成员清单与 workDir 顶层条目（拒绝绝对路径、`..`、多余文件、子目录、符号链接、硬链接、FIFO 与设备），再按精确文件名 `rm -f "./$name"` 逐项删除，最后用 `rmdir "$W"` 收口。
- **stdin 完整性与严格命名：** 拒绝多余 stdin 行（换行注入字段错位）、路径中的控制字符，以及不符合生产者 `odoo-backup-YYYYMMDD-HHMMSS` 形态的 workDir 名。分片与小文件两条路径共用同一份 `ownershipGuardLines()` 事实源。
- **真实 Linux Shell 验收：** WSL2 Ubuntu 24.04.5 LTS / dash，37 场景（4 正常 + 26 守卫 + 7 攻击）。加固前 7 个攻击场景全部以 `rc=0` + `===CLEANUP_OK===` 删除了外部文件；加固后 4/4 正常清理成功，33/33 拒绝场景零删除，135/135 受保护哨兵完好，未产生 `/PWNED` 标记。全量测试 1392 通过、0 失败、1 跳过。
- **诚实边界：** POSIX shell 无法消除同权限并发攻击者对任务父目录的目录替换 TOCTOU；凭证本身也不能单独向此类攻击者证明目录归属。详见 `technical-review.md` 与 DSH 资源删除安全原则。

### 新增

- 本地明文清理（P1，AC-CLEAN-1..8）与分片传输指数退避自动重试（P2，AC-RETRY-1..7），可通过 `chunkRetryMaxAttempts` / `chunkRetryBaseDelayMs` / `chunkRetryMaxDelayMs` 配置，默认值向后兼容（`maxAttempts=1`、零延迟）。
- 明文删除前执行 `verifyEncryptedPackage` fail-closed 校验；清理回执写入 `runBackup` 返回值的 `cleanup` 与 `remoteCleanup` 字段，不改变已成功加密备份的结果。

## [0.6.1] — 2026-12-24

**安全修复（fail-closed）：撤回 0.6.0 宣布的额外路径远程自动恢复。额外路径备份、以及数据库 / filestore / addons / 配置的核心恢复不受影响。**

### 安全

- **禁用远端额外路径恢复：** 标准安装没有可验证真实主机身份、已批准目标映射与本地暂存边界的远端执行端。携带 `extrasRestore` 的请求会在任何核心恢复或目标写入之前以 `E_EXTRAS_REMOTE_UNSUPPORTED` 拒绝。旧字段仅为显式拒绝而保留兼容入口，绝不被当作授权。恢复预检列出的额外路径仅供信息参考，仍按 README 手工恢复。
- **恢复界面：** 额外路径恢复控件已禁用并标明 v0.6.1 暂不可用；预检提示不再要求用户勾选启用。不传 `extrasRestore` 时，恢复页照常恢复核心数据库包。
- **本地执行端纵深防护：** 服务器身份须由强证据验证；跨 UUID 恢复须显式逐项映射目标；已确认的 MANIFEST 与实际打开的归档绑定；写入前校验归档条目、链接、类型与大小；暂存仅限自有路径；中断恢复采用严格日志模式与幂等状态迁移。这些措施保护本地事务引擎，不代表远端额外路径恢复已开放。
- **文档纠正：** README 与 README.zh-CN.md 不再把 0.6.0 的远程恢复选项描述为可用。旧版更新日志保留为历史，以本版本为准。

## [0.6.0] — 2026-12-24

**主题：发现是证据，不是授权——扫描与预览只读；只有人工显式确认才写入正式 `extraPaths` 或恢复额外路径。**

### 新增

- 发现治理（`lib/discovery-model.js`、`lib/discovery-adapters.js`、`lib/discovery/collectors.js`、`lib/discovery-governance.js`、`lib/discovery-store.js`、`lib/discovery-preflight.js`）：只读扫描收集 Docker 挂载、addons 根目录、配置引用与已知软件根目录；候选携带路径、来源、证据、存在/可读、大小、覆盖状态、覆盖依据、重复关系、风险与推荐操作。
- 发现范围按通用可解释证据过滤相关性（自建模块 URL、服务单元、配置引用、Odoo/PostgreSQL 容器证据）；代码/配置中的 Odoo 容器内路径（如 `/mnt/extra-addons/...`）在覆盖分析前映射回宿主机挂载源，避免容器别名被误判为缺失。
- 候选状态区分已完整覆盖、未覆盖、部分覆盖、重复覆盖、不存在、权限不足、无法判断、风险；与 `scanExternalDeps` 外部依赖对账合并。无法证明已覆盖的路径保持「无法判断」或「部分覆盖」；扫描失败绝不标记为已覆盖。
- 人工治理动作：`add` / `edit` / `remove` / `exclude` / `unexclude` / `restore-auto`，并记录审计。人工修改受保护，不被自动覆盖。发现状态仅保存在本地备份状态目录，扫描本身绝不写生产配置。
- 服务器新增 `discoveryPolicy`（`autoFill`、`maxAutoExtras`、`maxBytes`、`allowedDataTypes`、`requiredBlocking`、`allowRebuildable`、`optionalWarn`、`rebuildableWarn`、`includeLegacyManual`），不硬编码任何服务器、主机或 IP。
- `applyDiscoveryAutoFill`：对必填未覆盖/无法判断/风险/缺失候选阻断；**默认只预览**；只有同时 `confirm: true` 且 `applyToServer: true` 才写正式 `extraPaths`，随后重读服务器配置并验证持久化。
- 额外路径安全恢复（v0.6.0 可选）：恢复预检返回 `extrasInPackage` 与 `manifestDiscovery`；恢复页新增默认不勾选的「恢复包内额外路径」与可选 `targetRoot` 映射。只有 `extrasRestore` + `confirm: true` 才按事务方式恢复到各条目的暂存目录；目标已存在且非空时拒绝，绝不覆盖。不勾选时仍只恢复数据库 / filestore / addons / conf。
- Host 路由：`/discovery/state|list|status`、`/discovery/preflight`、`/discovery/audit`、`/discovery/scan`、`/discovery/action|governance`、`/discovery/apply`；Agent 工具 `scanDiscovery`、`listDiscovery`、`preflightDiscovery`、`governanceAction`、`applyDiscoveryAutoFill`；原生设置页 `DiscoveryPanel`。

### 变更

- `odoo_restore` 仅在已确认的恢复动作接受可选 `extrasRestore`；恢复预检继续受一次性令牌绑定，旧包格式保持可读。
- 发现扫描与候选列表绝不写正式 `extraPaths`；所有写入均为显式操作并留有审计。

### 验证

- 全量 `node --test "test/**/*.test.js"`：1260 条测试，1260 条通过，0 失败；`node --test "test/v060-*.test.js"`：77 条测试，77 条通过。`node --check` 检查变更模块无错误；生产主机与文件全程只读。
- `node --check` 干净；生产文件全程只读。

## [0.5.0] — 2026-12-22

**主题：默认备份目录属于平台数据，不是写死的盘符。**

### 新增

- `lib/backup-directory.js`：`defaultBackupDirectory()` 解析基于用户主目录的 `DSH-Odoo-Backups`；`resolveBackupDirectory(config)` 按 `backupDirectory || localBackupDir || 默认` 一致解析；`validateDirectory` 在 Linux 与 Windows 上校验目录存在/创建。
- 远端 SSH 之前先做备份目录与写权限预检，无效路径给出清晰错误。

### 变更

- 移除 schema/服务中写死的 `K:/Backup/odoo` 默认值；`backupDirectory` 与 `localBackupDir` 默认值改为空，未显式配置时回落到平台无关默认目录。
- 只配置 `localBackupDir` 时会被正确采用，旧的 `backupDirectory` 覆盖不会再静默替换它。
- 备份状态/任务/锁路径统一经 `resolveBackupDirectory` 解析；`resolveLastBackup` 与目录预检使用同一解析器。

### 验证

- v0.5.0 目录/预检/无硬编码目录套件通过；发布时 1183 条测试。

## [0.4.0] — 2026-11-26

**主题：备份源与恢复目标绝不能出现在同一个界面——在 GUI 里藏按钮不是安全边界，在服务层断言服务器用途才是。**

### 新增

- 服务器新增显式 `role`：`backup`（备份服务器，默认）或 `restore`（恢复目标），两者**互斥**，没有 `both`。一台服务器只能是其一，生产备份源因此永远不可能出现在恢复列表里。
- `lib/server-role.js`：`normalizeServerRole`（配置写入时严格校验，非法值拒绝保存并回报原值）、`roleOf`（运行时判定，只有精确的 `'restore'` 才算恢复目标，其余一律 `backup`；纯函数，绝不修改或持久化配置）、`canBackup`/`canRestore`、`assertBackupServer`/`assertRestoreTarget`、`partitionServers`。
- 每个破坏性入口都加服务层用途断言——`backup`、`inspectRestore`、`restore`、`neutralizeStatus`、`applyNeutralize`（含 `keep` 早退分支）。断言在**读到本机服务器配置之后、任何副作用之前**执行：失败时对凭证、主机指纹、发现、execRemote、scp、stat、格式探测、包元数据读取的调用全为 0，且不签发 token。`requireTrusted` 本身不变——它被只读操作共用。
- GUI：每台服务器显示用途徽章；服务器表单增加用途选择（切到 `restore` 需手输服务器名确认）；备份页只列备份源；恢复页与中立化卡片只列恢复目标，并给出解释性空态。

### 变更

- **既有配置默认迁移为 `backup`**：没有 `role` 的老服务器照常备份。只有显式设为 `restore` 的服务器才能被恢复，因此拼错或大小写错误绝不会把生产服务器放进恢复列表。
- `applyNeutralize(keep)` 语义收紧：现在会先解析服务器，对 `role: backup` 的服务器（以及不存在的服务器名）拒绝，此前对任意名字都返回 `ok:true`。
- GUI 恢复路径回填：最近的备份包路径现在填入所有恢复目标，而非填入备份源名字（备份源已不在恢复页，旧键是死键）。

### 验证

- 1166 / 1166 单元测试通过（119 文件）。
- 新增：`server-role.test.js`（SR-1~SR-13）、`server-role-config.test.js`、`server-role-gate.test.js`（GATE-1~9：拒绝时九类依赖计数全 0）、`server-role-tool.test.js`（TOOL-1~3：恢复工具拒绝备份源且不签发 token）、`client-role-ui.test.js`（CRUI-1~8）、`server-role-render.test.js`（RR-1~4，可解析时用 react-dom 真渲染）。
- **变异 4/4 KILLED**：把 `roleOf` 默认改成 `restore`、把恢复断言挪到 `requireTrusted` 之后、删掉 `inspectRestore` 断言、把恢复页改回未过滤的 `servers.map`——四种全部被抓。
- 生产全程只读审计：无 restore/old 库、169 个已装模块、web 200、WAF 未变（`off`）。

### 教训

「在页面里写了个过滤」和「页面里不再出现生产服务器」是两个不同的命题。源码 grep 只能证明前者；只有真渲染、或一条不依赖 GUI 也成立的服务层断言，才能证明后者。断言要放在能造成破坏的入口，而不是只负责展示的视图。

## [0.3.2] — 2026-11-25

**主题：解析器与收集器对「成功」的理解不一致，起因是一个谁都不会故意打印的字符。**

### 修复

`parseDepsLockResult` 用 `split('\n')` 切行、用 `(.*)$` 匹配标记行。而 JS 的 `.` **不匹配 `\r`**（它是行终止符），于是 `DLOCK_RC=0\r\n` 这一行永远匹配不上。与此同时元数据行照旧解析成功（`split('\t')` 加 `parseInt` 会痛快地吃下 `34\r`），于是产生了最糟的一种失败形态：

- 锁文件**确实**生成了、算了哈希、也报了字节数；
- 解析器仍返回 `ok: false, reason: '远端依赖快照脚本没有输出 DLOCK_RC，未拿到结果（可能被杀或被截断）'`。

一次**成功的快照**被报成「**完全没拿到结果**」，而给出的理由指向「进程被杀」——把排查方向指到了完全错误的对象上。

发现方式：把同一份远端原始输出重新喂给已发布版本，`parseDepsLockResult(crlf)` → `ok:false`，`parseDepsLockResult(lf)` → `ok:true`，其余字节完全相同。

现在本模块所有面向远端文本的解析都先过统一的 `normalizeLines()`，把 `\r\n` 与孤立 `\r` 一律折成 `\n` 再切行。`parseLockFile` 本来就是这么做的，只是标记行与条目行两个循环漏了。

### 验证

- 单元测试 **1129 / 1129** 通过（113 文件，98 s）。
- 新增 `DL-P11`（CRLF 必须与 LF 解析结果一致）、`DL-P12`（CRLF 下 `rc=96` 仍必须判失败，且 `venvPath` 不能残留 `\r`）、`DL-P13`（孤立 `CR` 输出仍须按行切分）、`DL-P14`（两条快照在 LF / CRLF / 孤立 CR 三种行尾下都不能塌成一行）。
- **变异 3/3 KILLED**：回退 `readMarks` 归一化、回退条目循环归一化、把 `normalizeLines` 收窄成只认 `\r\n`。
- `DL-P14` 的存在理由是 `DL-P13` 不够：只有一条记录时，`DLOCK\t…\t65\rDLOCK_RC=0\r…` 被切后前六个字段照样正确，**塌陷是看不见的**。**单个元素的用例测不出「行被合并」这种 bug**，加上第二条才量得出来。

### 教训

行尾是**传输链路**的属性，不是产出文本的程序的属性。解析器一旦信任链路，「换一条路径采集同一份数据」就会悄悄变成「得到另一个答案」——而且那个错误答案还长得像一个合理的失败模式，正好是代码专门设计来上报的那一种。

## [0.3.1] — 2026-11-24

**主题：文件都回来了，不等于服务能跑起来。`/opt/web_cs` 恢复后 `server.py`、`kb_config.json`、embeddings、`query_log.db` 一应俱全，却仍然起不来——因为没有任何地方记录它需要哪 65 个 Python 包。**

### 新增

- **依赖快照**（`lib/deps-lock.js`、`lib/deps-lock-runner.js`）。服务器现在可以声明 `depsLocks`，每条指向一个虚拟环境；备份时在**运行中的环境**里执行 `<venv>/bin/pip freeze`，结果以 `<name>-requirements.lock` 随加密包一起带走。
  - 每份锁文件都记录精确的 **Python 版本**、pip 版本、UTC 生成时间、包数量，以及一行 `# restore:` 重建命令。只记包而不记解释器版本，等于无法判断「能不能重建」。
  - `MANIFEST.depsLocks` 逐条记录 name / file / bytes / SHA-256 / pythonVersion / packages。字节数与 SHA-256 在**远端**计算，MANIFEST 描述的就是磁盘上真实的那份。
  - **0 个包判为失败**，不是成功：空锁文件看起来像「已交付依赖依据」，实际保证服务一定回不来。
  - 配置支持简写：`depsLocks: ['/opt/web_cs/venv']` 自动派生名字 `web-cs`（末段是 `venv` / `.venv` / `env` / `virtualenv` 这类通用名时向上取一级）。
- **`buildDepsRestoreScript`**——演练用的重建路径：建 venv → `pip install -r` 锁文件 → **从目标 venv** 回读 `pip freeze`，供与锁文件对账。`compareFreezeToLock` 同时报 `missing` 与 `extra`；多装的包也要报，因为换一个 numpy 版本就会让数值结果漂移。

### 为什么不塞进 extraFiles

- `extraFiles` 收的是**已经存在的文件**（`.env`、启动脚本）：远端 `stat` 一下就能打包。
- `depsLocks` 收的是**现场生成的快照**：产物在备份跑起来之前根本不存在，失败方式也不同（没有 venv、没有 `bin/pip`、`pip freeze` 报错、结果为空）。

刻意分开：合并会把一个问题域的失败模型强加到另一个问题域上。

### 修复——真机跑恢复脚本才发现的（单元测试没发现）

恢复脚本返回：

```
DREST_RC=98
DREST_ERR=venv 创建失败（退出码 1）：
/tmp/_drestore.sh: line 41: /tmp/dlock-restore/venv.venv-err.98344: No such file or directory
```

两个独立缺陷，而且第二个**把第一个的失败原因吞掉了**：

1. 脚本没有先创建目标的父目录。`/tmp/dlock-restore` 不存在时 `python -m venv /tmp/dlock-restore/venv` 直接失败——而演练几乎总是指向一个新路径。
2. 错误捕获文件写成 `"$TARGET.venv-err.$$"`，即落在**那个还不存在的目录里**。重定向自身失败，于是 `VMSG` 恒为空，报错信息只剩一个冒号。**脚本失败了，而它自己的日志机制把失败理由毁掉了。**

现在两条写入路径都先建父目录（失败返回 `DREST_RC=97`），捕获文件统一放 `${TMPDIR:-/tmp}`。完全拿不到错误输出时，错误信息会明说拿不到，而不是打印一片空白。

### 验证

- 单元测试 **1125 / 1125** 通过（`node --test --test-concurrency=1`，113 文件，95 s）。
- 本版**变异验证 15/15 KILLED**：依赖快照链路 12 个，恢复脚本两个缺陷 3 个。
- **真机真 venv**（仅测试机，生产只读）：从 `/root/attendance-system/venv` 生成锁 → `34` 个包、`951 B`、`python 3.12.3`、`pip 24.0`、SHA-256 `064fea01…`；重建到新 venv 后回读 `pip freeze`：**34 / 34 完全相同，`diff` 为空**。随后清掉全部产物。

### 教训

有一个变异**存活**了，因为关于新调用点的三条断言全是**源码文本**检查：把调用换成 `await Promise.resolve(...); void packDepsLocks; if (false) await packDepsLocks({` 之后，字面量 `await packDepsLocks(` 仍在文件里，三条断言全绿，而锁文件一份也没生成。这在本项目里已是第三次「静态断言分不清『代码写了』和『代码跑了』」（见 `RET-1`、`RET-3`）。办法永远一样：**把真函数执行到 `return`，然后看那个值**。

## [0.3.0] — 2026-11-24

**主题：在临时主机上做了一次真恢复演练，发现四处「单元测试全绿、真恢复起不来」的恢复链缺陷。四处均已修复，每处都由变异验证过的测试锁住。**

### 背景（用户硬约束 m06530）

演练**只在测试主机** `odoo.toogel.cn`（134.175.51.9）进行；生产主机**全程只读**，事后逐项核对：`tg-odoo` 仍 169 个已装模块 / 68 个往来单位 / 37 张销售单、`%restore%` 与 `%-old-%` 库计数为 0、filestore 字节数不变、容器启动时间未变、站点 200。

演练覆盖测试机现有 `toogel` 库，恢复范围为完整业务状态：dump + addons + pydeps + `odoo.conf` + 8 条 `extraPaths` + 加密单文件。核心数据第一次就恢复正确——169 个模块、`res_partner 68 / product_template 20 / sale_order 37 / blog_post 7`、附件 `DB_REFS=1747 / FS_FILES=1941 / MISSING=0`、`filestore` 字节数与清单完全一致。失败全部发生在**收尾步骤**，而收尾步骤恰恰决定「恢复完到底能不能跑」。

### 修复

- **`odoo.conf` 现在真的会被恢复**（`lib/restore.js`：`buildConfRestoreScript` / `parseConfRestore` / `phaseRestoreConf`，新增阶段 A0c）。
  - 备份侧整整一个版本周期都记着 `conf.present=false`：它只看两个硬编码路径，而真文件在 `/opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf`（是 `odoo19`，不是 `odoo`）。
  - 恢复侧**完全没有** odoo.conf 处理——`extractBundle` 只挑 `dump.zip` / `addons-*` / `pydeps-*`。于是恢复出来的站点用的是目标机自己的调参，而不是备份时的调参。
  - 阶段 A0c 排在安全备份**之前**：`workers` / `limit_memory_soft` / `proxy_mode` 决定新导入的库能不能稳跑。
- **`dbfilter` 回写改为写宿主机真文件**（`lib/restore.js`：`buildResolveConfHostPathScript` / `parseConfHostPath`）。
  - 根因：`sed -i` **无法**改写单文件 bind mount。真机实测 `sed: cannot rename /tmp/bmtest/dst/sed6Lj7rI: Device or resource busy`，退出码 4；该挂载本身 `rw=false`，容器内 `/proc/mounts` 显示 `ro`，容器内任何写入都不可能成功。
  - 旧代码写的是可写但**没人读**的 `/etc/odoo/odoo.conf`，然后再从同一个文件读回，报 `applied: true`。**这个检查永远不会失败。** 从写下的那天起就一直在静默失败。
  - 新代码用 `docker inspect` 把容器内路径解析成宿主机挂载源、改宿主机文件、**重启 Odoo**（`odoo/cli/server.py:97` 启动时只解析一次配置——旧注释「dbfilter 是请求期生效的配置，无需再次重启」是错的），最后**从容器内**回读。
  - 刻意做成尽力而为：解析不到宿主机路径时仍继续切换（数据已恢复），但把失败如实上报，而不是假装成功。
- **`odoo.conf` 路径发现跟随 `$ODOO_RC`**（`lib/discover.js`：`resolveConfPath`；`lib/backup.js`：`buildConfCandidateShell` 四级候选查找）。
  - Discovery 硬编码 `/etc/odoo/odoo.conf`，而容器实际跑的是 `ODOO_RC=/etc/odoo/odoo-hardening.conf`。因为那个硬编码文件恰好也存在，探测不报错——缺陷被藏了起来，还制造出 `dbfilter` 回读的假阳性。
- **V3「运行时依赖可导入」不再被单元测试误报**（`lib/imports.js`）。
  - 扫描器把 addons 下**所有** `*.py` 的 import 都算进去了，包括 `tests/`。`tugou_currency_ecb_sync/tests/test_ecb_rate_logic.py:17` 在把 `../models` 插进 `sys.path` 之后做 `from ecb_rate_logic import (...)`——这是单元测试内部的兄弟模块导入，不是第三方依赖。
  - 生产主机上存在完全相同的文件与同一行，**所以这条同样会拦住生产灾备恢复**。
  - 现在扫描输出 `IMP\t<rel>\t<import>` 记录，**按模块**解析兄弟名，并在计算运行时依赖时跳过 `tests/` / `test/` 段。
- **`admin_passwd` 绝不能写成 `<REDACTED>`**（`buildConfRestoreScript` 里的纵深防御）。
  - 上传侧本来就会剔除占位符，但沙箱实测证明远端脚本自己也会把 `admin_passwd = <REDACTED>` 写进真配置——等于把管理员口令静默降级成一个公开已知的值。
  - 覆盖与新建两条写入路径现在都在远端再过滤一次，并把 `grep -v` 的「全部被过滤」退出码 1 视为成功而不是失败。

### 变更

- `web-stack` 排除规则 `*/log` → **`*/log/*`**。原规则删掉的是 `log` **目录本身**，而 nginx 没有它会拒绝启动：`[emerg] open() "/www/sites/kq.toogel.cn/log/access.log" failed (2: No such file or directory)` → `openresty -t` 直接失败。只建出那两个目录（一个日志文件都不补）就恢复到 `syntax is ok` / `test is successful`。真机成员数对照：不排 27、`*/log` 24（log 成员 0）、`*/log/*` 25（log 成员 1，即目录本身）。
- profile 的 `extraFiles` 增到 3 条：`/root/.hermes/profiles/cs-main/.env` 加入原有两个 attendance 文件。
  - `webchat.service` 用的是 `EnvironmentFile=/root/.hermes/profiles/cs-main/.env`，没有它服务起不来（`start_rc=1`、`activating (auto-restart)`）。
  - `GATEWAY_ALLOW_ALL_USERS` **只**存在于这个 profile `.env`，全机没有第二个来源。
  - 两个 `.env` 是**互补不是冗余**：`QQ_APP_ID` 与 `QQ_CLIENT_SECRET` 在两处的值**不同**，「让 home 覆盖 profile」会弄坏其中一个。

### 验证

- 1063 / 1063 单测通过（`node --test --test-concurrency=1`，110 文件，98 秒）。
- **变异测试 21/21 KILLED**，覆盖四处修复：conf 恢复 13 项、dbfilter 回写 8 项。其中 3 项首轮存活，每一项都暴露出一个真正薄弱的断言——`M43`（写入后不重启）被脚本里更靠前的 `docker start` 掩盖；`M44`（不解析挂载源）仅凭脚本文本里**含有** `docker inspect` / `Destination` 字样就被满足；`M47`（`rc=97` → `0`）把「拿不到宿主路径」变成了「报告成功」。
- 测试机沙箱三场景：覆盖已有 conf → `<REDACTED>` 行 0 条、`admin_passwd` 恰好 1 条、真值保留在末行、备份副本已生成；纯新增 → `<REDACTED>` 0 条；拿不到宿主路径 → `CONF_RC=97` 且一个字节都没写。

### 教训

**当没有人从「应用真正读的地方」回读时，「代码跑了」和「代码生效了」的输出一模一样。** `dbfilter` 回写靠读一个应用从不打开的文件，报了几个月 `applied: true`。这次演练能发现它，只因为我们是从容器内部验证的。

## [0.2.9] — 2026-11-24

**主题：把灾备边界从「整台服务器」收敛到「业务状态」—— 新增职责四分类，并给散落的关键单文件一条加密通道。**

### 背景（用户裁决 m05737 / m06047）

v0.2.8 之前，只要 Discovery 发现一个目录就倾向于建议把它打进包。真机暴露出三个实际错位：

| 错位 | 量化 |
|---|---|
| `web-stack` 把 262.7 MB 原始访问日志打进主备份 | `/opt/1panel/www/sites/www.toogel.cn/log` = 262,692,528 B |
| `waf-data` 整目录打包，其中 251 KB 是 WAF 程序自带资源、1.36 MB 是运行状态库 | `geo` 27.9 MB + `rules`/`default`/`html`/`db` |
| `hermes-home` 未排 `.env`，密钥全靠加密包兜底（这一条是对的，但要显式说明） | 24 个键 |

用户的重新定义是：**「基础设施负责提前准备，灾备系统负责恢复业务状态。」**

并且明确反对「按目录给分类」：`1pwaf/data` 一个目录里同时有四种职责的资产。

### 新增

- **Discovery 职责四分类**（`lib/discovery/disposition.js`）：`RESTORE_REQUIRED` / `PREINSTALLED_RUNTIME` / `REBUILDABLE_DEPENDENCY` / `EXCLUDED`。
  - 判定顺序 **EXCLUDED → REBUILDABLE → PREINSTALLED → 默认 RESTORE_REQUIRED**，默认落最后者，因为漏备份的代价不可恢复。
  - `WAF_SUBDIR_DISPOSITION` 按子域精确判（`sites`/`conf` → 恢复、`rules`/`default`/`html` → 预置、`db` → 排除、`geo` → 可重建）。
  - 与既有 `coverage` 五态**正交**：`PREINSTALLED_RUNTIME + coverage:none` 是**正确状态**，`RESTORE_REQUIRED + none` 才是真缺口。
- **报告第五档 `inventory`**：不需要备份的资产进清单另列，不再混进「建议新增」或「待确认」。报告头新增两行：`职责分布：…` 与 `不需要备份（清单另列）：… 共 N 条`。
- **加密单文件机制**（`lib/extra-files.js` + `lib/extra-files-runner.js`）：承载容器 `.env` / 启动脚本这类散落的关键配置。
  - 不占 `extraPaths` 名额（上限 16 vs 8）；只进加密主包，**绝不进 L2 未加密包**。
  - MANIFEST 只记 `path/bytes/mode/uid/gid/sha256`，**不记内容**。
  - 任一文件缺失 / 不是普通文件 / 不可读 → **整体 fail-closed**，错误里逐个点名，绝不静默跳过。
  - 远端脚本逐条 `stat` 后再打包，成员名去前导 `/`，恢复时 `tar -C / -xzf` 原位还原。
- **Config schema 声明 `extraFiles`**：不声明会被 schemastery 静默剥字段。

### 变更

- `web-stack` 排除规则 `./log` → **`*/log`**（原规则按 tar 语义是顶层锚定，命不中第二层，是死规则）；删除 `./index`（`index` 里是 Bing/Google 验证文件与 `llms.txt`，属站点资产）。
- `web-cs` 排除规则 `./__pycache__` → **`*/__pycache__`**（同样是死规则：实际只有 `scripts/__pycache__` 命中不到顶层锚定）。
- `waf-data` 排除规则 `./geo` → **`./geo` + `./rules` + `./default` + `./html`**；`db` **按用户裁决保留**——「WAF 数据库不只是日志。即使当前事件表是空的，也不能据此认定未来数据库没有需要恢复的状态。」
- 修掉一个真实设计缺陷：`excludedByExtraPath` 原本排在职责判定之前，导致 `venv` 这类「本来就该排除」的目录落进 confirm 并附带「请修改那条排除规则」——那条规则是对的。改为非 `RESTORE_REQUIRED` 一律先判职责。

### 修复

- 报告「已忽略」计数按 `${bucket}:${path}` 去重（`/etc/default` 会被多个 unit 的 `EnvironmentFile` 父目录重复命中）。
- `renderInventory` 空组仍渲染「共 0 条」，不省略整节（否则「没有预置项」和「这一节没实现」看起来一样）。

### 验证

- 1001 / 1001 单测通过（`node --test --test-concurrency=1`，105 个测试文件，98.8 s）。
- **变异验证 6/6 KILLED**：不传 `extraFiles` 给 runBackup / 缺文件静默跳过 / MANIFEST 假装有 / 条目数不一致放行 / 脚本改用 `set -e` / 重复路径放行。
- 真机（toogel）：`counts={"covered":20,"suggest":0,"confirm":2,"overflow":0,"inventory":10}`、`disposition={"RESTORE_REQUIRED":22,"PREINSTALLED_RUNTIME":9,"REBUILDABLE_DEPENDENCY":0,"EXCLUDED":1}`；confirm 只剩 2 条真缺口（attendance 的两个单文件，现由加密单文件机制承接）。

### 教训

**「没找到」和「确认不存在」必须是两种不同的字。** 报告里写「未发现」会被读成「已确认没问题」，所以 inventory 的每一组都带一句说明它的 `coverage:none` 是正确状态。

## [0.2.8] — 2026-11-23

**主题：把「独立业务系统」纳入依赖图 —— Discovery 不再只看得见 Odoo 模块依赖的服务。**

### 背景（用户裁决 m05214 第⑤条）

> 「以后 Discovery 不能只寻找 Odoo 模块依赖，还必须识别服务器上独立运行的业务系统。第二种不能因为找不到 Odoo 模块引用就自动忽略。我们不能等到灾难恢复时才发现还有第四个、第五个从未纳入备份的业务系统。」

真机验证时这条要求的必要性被直接证实：`attendance`（`python:3.14.0` 容器，跑一套考勤系统）在这台机器上已经运行了一个多月，**从来没有人把它列入备份范围**。它没有 systemd unit，也不被任何 Odoo 模块引用，旧实现直接把它漏掉了。

### 缺陷与修复（五个，全部由真机输出暴露）

1. **`buildServices()` 收了 `containers` 却写 `void containers;`** —— 只遍历 systemd unit，容器承载的服务整段丢失。修：新增容器装配段，标 `origin:'container'` / `standalone:true` / `link:'unknown'`（不编造模块关联），挂载源进 `files`、env 键名进 `api`。
2. **Odoo 的数据库容器被误判成独立业务系统** —— 真机报告里冒出 `1Panel-postgresql-3eaO`，但它的数据已由主包 `dump.zip` 的逻辑导出覆盖。修：跳过 `instance.pgContainer` 同名容器（`DSV-C12`）。
3. **镜像自带安装树进了 `files` 类** —— openresty 容器 15 个挂载里 13 条是 `conf`/`modules`/`root` 这类镜像内容。修：`isInstallTreePath()` 过滤（`DSV-C9`）。注意这是**只在资产装配层过滤**，候选层仍保留并打 `category:'install-tree'`（用户要求「可见比干净更重要」）。
4. **镜像自带 env 键进了 `api` 类** —— `PATH`/`LANG`/`PYTHON_VERSION`/`PYTHON_SHA256`/`GPG_KEY` 不是「恢复时要配的业务变量」。修：新增 `isImageEnvKey()` 精确白名单排除（`DSV-C10`），业务键 `SECRET_KEY`/`EXEC_SCRIPT` 保留。
5. **同一类资产缺恢复方式逐条重复** —— attendance 的 recovery 里有 10 条，其中 9 条是同一句话。修：按资产类去重，每类只留一条（`DSV-C14`）。

### 新增：`attendance` 与 `1panel-openresty` 恢复配方

- `attendance`：5 条 config（`requirements.txt` / `requirements-full.txt` / `attendance.service` / 容器 `.env` 与 `run.sh`）、1 条 data（`attendance.db`，明确要求 **SQLite Online Backup API 一致性快照 + `PRAGMA integrity_check`**）、3 条 recovery（源码含 15 处未提交改动不能用 git 历史替代 / `SECRET_KEY.txt` 从加密包取回后轮换 / 容器重建与验收方式）。
- `1panel-openresty`：2 条 config（`1pwaf/data/sites` 与 `conf`——后者含 `token`/`.secret`/`.aes_key` 三个密钥件）、2 条 data（统计库 db 与 geo）、2 条 recovery（sites 恢复后重启验证 / geo 重新下载后与 `waf-geo-<TS>.txt` 的 sha256 比对）。
- 配方查找加两条回退：镜像名首段（`1panel/openresty:…` → `1panel-openresty`）与**容器名去 1Panel 随机后缀**（`1Panel-openresty-OI6y` → `1panel-openresty`）。后者是必需的——`DSV-C13` 靠镜像名恰好命中，`M22` 变异存活暴露了这条路径没被锁住，补 `DSV-C15` 才杀掉。

### 报告变化

依赖图新增第二组，标题 `## 独立业务系统（无 Odoo 模块引用，但运行在同一台业务服务器上）`，并附说明块回答「这台机器上还有哪些业务系统没有纳入灾备」。`buildDependencyGraph` 的 `services[]` 透传 `origin` / `standalone` / `image`。

`recovery` 类兜底：即使六类资产全空也留一条「未知（需人工确认）」，否则报告里的「未发现」会被读成「已确认没问题」（`DSV-C8`）。

### L2 脚本同步（`scripts/aux-snapshot.sh`，6,943 → 18,804 B）

- 新增 `do_snapshot_attendance()`：Python 走 `file:...?mode=ro` + `sqlite3` Online Backup API 生成快照，`PRAGMA integrity_check` 不是 `ok` 就删掉并 `die`；同时记录逐表行数、Python/venv 版本、`requirements` 内容、`GIT_HEAD`/`GIT_DIRTY`。**`SECRET_KEY.txt` 刻意不进 L2**（L2 是未加密 tar.gz），它随 extraPaths → 加密主备份走。
- 新增 WAF geo 记录：`waf-geo-<TS>.txt` 记三个 mmdb 的 size/sha256/mtime 与恢复方式，geo 本身不进包（27.9 MB 可重下）。
- 真机实测：快照 274,432 B、`integrity_check=ok`、`attendance` 表 2,423 行；7 个产物 sha256 全过；**密钥值在 `/srv/backups/aux` 全目录命中 0**。

### 验证

- 全量串行 **925 / 925 pass**（102 个测试文件）。
- 变异验证：`M18` 关掉安装树过滤 → `DSV-C9` 红；`M19` 关掉 env 降噪 → `DSV-C10` 红；`M20` 删掉 recovery 兜底 → `DSV-C8` 红；`M21` 不跳 pg 容器 → `DSV-C12` 红；`M22` 去掉后缀回退 → `DSV-C15` 红；`M23` recovery 不去重 → `DSV-C14` 红。**六项全杀。**
- toogel 真机扫描（8 条 extraPaths）：`covered 20 / suggest 0 / confirm 12 / overflow 0`，`coverage = main 3 / extraPaths 9 / l2 8 / none 12`，`warnings=[]`。

### 教训

**「没找到」和「确认不存在」在报告里必须是两种不同的字。** 旧实现把「没有 Odoo 模块引用」当成「不重要」，于是 attendance 这类系统在整整一个多月里对灾备体系隐形。这次改成：认不出关联就标 `link: unknown` 并单独成组，宁可让报告多一节「这些我认不出来」，也不能让它们静默消失。

---
## [0.2.7] — 2026-11-23

**主题：修掉 v0.2.6 一装上就报 `value is not lossless JSON` 的缺陷。`scanExternalDeps` 本身没问题，是返回值里带了一个 `undefined` 字段。**

### 缺陷

v0.2.6 发布、装进 profile 后，第一次真机调用 `odoo_backup action=scanExternalDeps server=toogel` 直接失败：

```
Error: tool "odoo_backup" returned invalid output: value is not lossless JSON
```

### 根因

`lib/discovery/scan.js` 的 `tierCandidates()` 里，`category` 取的是 `deriveCategory(path)` 的返回值，而它在**绝大多数路径上返回 `undefined`**：

```js
const category = c.category ?? deriveCategory(c.path);
...
base = { path, sources, confidence, coverage, coverageReason, recoveryRisk, absorbed, category };
```

`JSON.stringify` 会把值为 `undefined` 的**自有字段整个丢掉**。于是 DSH 拿到的「结构化对象」有 8 个字段、序列化后再解析只有 7 个 —— 判定为不可无损往返，直接拒绝这次工具调用。

**为什么单元测试全绿也没抓到**：900 多个测试里没有一个对工具返回值做过一次 JSON 往返（`JSON.parse(JSON.stringify(res))` 与原值比对）。测的都是「字段内容对不对」，没人测「这个对象能不能过 DSH 的序列化检查」。

### 修复

1. `lib/discovery/scan.js`：`category,` → **`category: category ?? null,`**。必须是 `null` 而不是 `undefined`——字段存在且可序列化，前后形状才一致。
2. 新增 `test/discovery-lossless.test.js`（LOSS-1~LOSS-3），直接把 DSH 实际执行的那项检查搬进测试：
   - **LOSS-1**：整个扫描结果 `JSON.parse(JSON.stringify(res))` 必须与原值 `deepEqual`；
   - **LOSS-2**：四档（covered/suggest/confirm/overflow）每一项都要往返恒等，且 `'category' in item` 为真、`item.category !== undefined`；
   - **LOSS-3**：`report` 必须是字符串、正文不含 `undefined` 字样，`discoveryWarnings` 可往返。
   - 测试注入假 `discoverInstance` 与假 `exec`，不连远端（首版没注入，5.5 s/例）。
3. 变异验证：把 `category: category ?? null,` 改回 `category,` → **LOSS-1 与 LOSS-2 双双变红**，还原后 3/3 绿。LOSS-3 在变异下仍绿（报告渲染用 `if (it.category)`，本来就不打印 undefined）——这说明「只看报告文本」不足以发现问题，必须断言数据结构本身。

### 验证

全量串行 `910 / 910 pass`（100 个测试文件）。

### 教训

**「工具返回值的 JSON 往返」必须作为独立断言，而不是靠肉眼看报告。** 这是本任务第三次同类事故：v0.2.2 是插件入口从未被 import、v0.2.3 是 `return` 语句从未被执行、v0.2.6 是返回值从未被序列化。三次都是「测试执行了函数，但没执行到真正出问题的那一步」。

---

## [0.2.6] — 2026-11-23

**主题：外部依赖发现 Phase 1（`scanExternalDeps`，只读）+ 补掉一个「打包漏文件」的发版门禁缺口。**

### 新增：`odoo_backup action=scanExternalDeps`（只读）

扫描服务器上的外部依赖，对账灾备覆盖，输出「建议新增 / 已覆盖 / 待确认 / 超出容量」四档，并给出「Odoo 模块 → 外部服务 → 六类资产」依赖图。**不写入任何配置**，不启停服务，不改 `extraPaths`。

- **四层证据**：L1-odoo（`addonsPath`/`dataPath`/`pydepsPath`，高）/ L2-config（代码路径字面量 + L2 已打包清单，**低，不得单独产出建议**）/ L3-runtime（容器 `Mounts.Source`，高，**不做容器内路径映射**）/ L4-systemd（`WorkingDirectory` + `EnvironmentFile`，高，只扫 `--state=running`）。
- **覆盖五态**：`main` / `extraPaths` / `l2` / `none` 互斥，另加 `unverified` 作为**叠加风险标记**（目录在备份清单里 ≠ 功能可完整恢复）。
- **六类资产**：`config` / `data` / `files` / `db` / `api` / `recovery`；缺哪类**显式写「未发现」**，不省略行。关联强度 `explicit > inferred > unknown`，认不出就不编边；`api` 只输出键名与 `shape=***`，永不输出值。
- **四档不截断**：超出 `MAX_EXTRAS` 的条目**完整保留在报告里**——容量是写入限制，不能变成发现能力上限。命中 exclude 的路径进「待确认」并说明「请改排除规则而不是新增路径」，不静默消失。
- **判定链**：已覆盖 → 主动排除 → 探针失败 → 探针未覆盖 → 不存在 → 不可读 → 静态线索单独 → 单文件 → 数据库物理目录 → 镜像安装树 → 建议新增 / 超出容量。**每条 confirm 必须带可执行理由**。

### 修复：五类真机误报

| 误报 | 修法 |
|:--|:--|
| `/etc/default`、`/etc/sysconfig`、`/etc/localtime` 被当业务数据 | 新增 `pathKind='system'`，只收**精确系统区**（`/etc/default` 等 8 个前缀 + 15 个精确文件）。绝不写 `/etc` 前缀，否则 `/etc/systemd/system`、`/etc/cron.d/*` 被误伤 |
| openresty 的 `log`/`root`/`modules`/`conf/*` 共 11 条噪声 | 新增 `'nondata'`（11 个 basename，**只按 basename 精确比**——`query_log.db` 的 basename 不是 `log`）+ `isInstallTreePath()` |
| 已备份的 `odoo.conf` 被判「完全未备份」 | `discover()` 给的是**容器内路径**、候选是宿主机路径。新增 `mapContainerPathToHost()` + `hostConfPath`，`confPath` 与 `hostConfPath` 都判 |
| PostgreSQL 物理数据目录（953 MB）进「建议新增」 | `isDbPhysicalData()` → 待确认，理由「应由 pg_dump / dump.zip 逻辑导出覆盖」 |

### 修复：`package.json` 的 `files` 漏掉子目录（**会导致新功能装上就 import 失败**）

`files` 里只有 `lib/*.js`，而 npm/pnpm 的 glob 中 `*` **不跨目录** → 新增的 8 个 `lib/discovery/*.js` 一个都没进 tgz（实测 tgz 内 `discovery` 命中 **0**）。本地 907 个测试全绿、发布门禁也全绿，因为门禁用的是一张**写死清单**，恰好没写它们。

- `files` 补 `lib/discovery/*.js`（实测 tgz 由 43 条目 → **51 条目**，`lib/` 34 → **42**，discovery **8/8** 进包）。
- `scripts/publish-release.mjs` 的 `=== verify packed artifact ===` 改为**遍历工作区 `lib/` 推导**必备文件，逐个核对 tgz 内是否存在，缺失即 `die` 并列出清单；不再维护写死清单。
- 新增 `test/package-files-coverage.test.js`（PKG-1…PKG-4）：`files` 必须覆盖 `lib` 下每个 `.js`（含子目录）；`lib/discovery` 整目录必须被覆盖；`index.js` 与 `lib` 之间互相 import 的每个目标必须存在且被覆盖；发布门禁必须用推导而非写死清单。

### 验证

- 全量串行：**910 / 910 通过**（99 个测试文件；v0.2.5 为 759）。
- discovery 相关 10 个测试文件合计 **144 例**：paths(25) / coverage(12) / graph(12) / collectors(24) / scan(21) / services(13) / index(5) / noise(24) / l2-scope(3) / tool(5)。
- **变异验证 12 项全杀**：溢出静默丢弃、不写理由、静态线索进建议、探针失败不降级、不存在路径仍建议、单文件不降级、db-physical 不降级、install-tree 不降级、系统发布件判定失效、宿主机 conf 判定失效、nondata 判定失效、`isDir` 未知位猜成 true、忽略项不去重。
  - 其中 **2 项首轮存活**，都因断言太松：`>= N` 而非精确集合；只看档次不看理由（那条路径顺落到「不可读」分支，档次没变、只有理由变了）。已加严为精确集合 + 逐条验理由文本。
- **真机验收（AC-1～AC-10）10/10 通过**：覆盖五态全有样例（`main 3 / extraPaths 7 / l2 8 / none 14`）、四档与各态计数均等于总数 32、`maxExtras=3` 时超限 2 条完整保留、无任何密钥值、静态线索 0 条进建议。
- **AC-6（扫描零写入）返工三次**，每次都是度量方法错：① 指纹窗口被临时 unit 污染 → 移序；② 把 `/root/.hermes` 条目数纳入比对，实测是 hermes gateway 自己在写（12 秒内 4 个条目 mtime 在动）→ 活目录不参与 mtime/条目数比对，改用「关键文件 md5 不变 + 临时脚本残留 == 0」；③ 残留报 1 是**观察者效应**（验收脚本自己的 `ssh()` 落了 `/tmp/.dsh-ac-$$.sh`）→ 排除 `$0`。
- **真机结果（8.3 s，warnings 0）**：建议新增 **2**、已覆盖 **18**、待确认 **12**、超出容量 **0**；发现总数 32；已忽略（不计入四档）系统发布件 10 条、日志/缓存 1 条、过宽 0 条。
- 备份核心 `lib/backup.js` / `lib/service.js` / `lib/extras-runner.js` / `lib/extra-paths.js` **零改动**。

### 附：本次扫描发现的事（不是代码缺陷，是系统事实）

扫描找到一个**人工从未提及的第四个业务系统**：`attendance` 容器（`python:3.14.0`，Flask 考勤），`/root/attendance-system` 122.2 MB。其中 `venv` 占 98%，排掉后真实业务数据仅 2,109,328 B；`attendance.db` 仍在写、`SECRET_KEY.txt` 明文、`.git` 有 15 处未提交改动。**是否纳入备份待业务确认。**

这正是本功能要解决的问题：灾备覆盖不能再靠人工记忆和手工挑目录。

### 仍未决（7 项）

`/root/attendance-system` 是否入 `extraPaths`、WAF `1pwaf/data` 是否备份、`web-cs` 补 `./scripts/__pycache__` exclude、L2 自动定时执行、GUI 额外路径编辑器入口提示、依赖图里 `/etc/default/%p` 说明符未展开、**L2-config 静态线索真机 0 条（当前最弱一层）**。

---
## [0.2.5] — 2026-11-21

**主题不是新功能，而是补上「发版前真正执行过被测代码」这道门禁 —— 并顺手修掉暴露出来的回执缺陷。**

连续三个版本（0.2.2 / 0.2.3 / 0.2.4-hotfix）都是「全量单测通过 → 发出去 → 装上才发现问题」。逐条复盘后定位到同一个结构性原因：

> **测试从未真正执行被测代码。** 测的是源码文本（正则匹配），不是行为。

具体到三次事故：

| 版本 | 症状 | 为什么单测没抓到 |
|:--|:--|:--|
| 0.2.2 | 装上后整个条目 `did not activate`，报 `TypeError: z.number(...).nullable is not a function`，设置页消失 | **没有任何测试 import 过 `index.js`**。插件目录无 `node_modules`，测试环境解析不到 `@deepseek-ai/schemastery`，那行代码从未被执行 |
| 0.2.3 | 备份数据全部成功、产物完整，但任务报 `failed`，抛 `ReferenceError: extrasResult is not defined` | **没有任何测试执行到 `runBackup` 末尾那行 `return`**。既有集成测试全是源码正则；fail-closed 测试在 `return` 之前就 throw 了 |
| 0.2.5（本次修） | `listServers` 返回值里有 `extraPaths: 2`，但回执文本只有 `toogel → root@...:22`，用户看不出配了几条 | 断言只查数据结构，**不查最终拼出来的文本** |

### 新增：真实加载与激活门禁

**`test/config-loads-and-parses.test.js`（LOAD-1 ~ LOAD-6，6 例）**
- 真的 `import('../index.js')`，断言导出契约（`name` / `inject` / `apply` / `Config` / `unwrapVolatile`）；
- 真的把 `Config` 跑一遍：真实服务器配置（含 `extraPaths`、`maxBytes: null`）、字段全缺省、`maxBytes` 为数字，三种形态都验；
- 按真实调用方式 `unwrapVolatile(parsed.servers)` 取值（`servers` 是 volatile 字段，直接下标取会拿到包装对象——v0.1.15 的 `list.find is not a function` 就是这个坑）；
- **缺依赖不 skip**：自动找到本机 DSH profile 里的真实 `@deepseek-ai/schemastery`，以目录联接挂到插件根 `node_modules`，然后重试；修不了才报错并给出可操作指令。「静默跳过」正是这个 bug 得以发货的原因。

**`test/apply-activates.test.js`（APPLY-1 ~ APPLY-5，5 例）**
- 用假 Cordis ctx 把 `apply()` **完整跑一遍**：创建 service、注册两个 Agent 工具、注册 `/odoo-backup` UI 路由前缀；
- 断言 `odoo_backup` / `odoo_restore` 都存在、`output.schema.type === 'object'`（v0.1.16 真机吃过 `"value" must be an object`）；
- 断言路由 `kind: 'prefix'`、`path: '/odoo-backup'`、`handler` 是函数；
- 用**空配置**再跑一遍（首次安装没有任何服务器时 apply 必须能起来）；
- 最后真的调用注册出来的 `odoo_backup` 工具跑 `listServers`，验证整条 execute 链路，并断言 `keyPath` / `pinnedFingerprint` 不外泄。

### 新增：发版前验「要发出去的那个 tgz」

`scripts/publish-release.mjs` 增加 `=== verify packed artifact ===` 步骤，在 dry-run 和正式发布都会执行：
- 解开 `dsh-odoo-backup-X.Y.Z.tgz`；
- 校验包内必备文件齐备（`index.js`、`client.js`、`cordis.patch.yml`、`lib/extra-paths.js` 等 11 项）；
- 校验包内 `package.json` 版本 == 目标版本；
- 校验包里**没有**混进 `node_modules` 或 `test`；
- 在子进程里用真实 schemastery 加载**包内的** `index.js` 并跑一遍 `Config`。

这一条直接对治 v0.2.2：那次工作区能跑、装进 profile 才炸。现在验的是发出去的那个包。

### 修复：测试失败时给出可读失败清单

此前测试门禁失败时 `execFileSync` 直接抛异常，控制台只剩一大坨带转义符的输出，拦住了但没人看得懂。现在提取失败用例名与首行错误，直接打印：
```
  pass=744 fail=10
失败用例：
  ✖ LOAD-1 index.js 能被真实 import，且导出契约齐备
  ✖ SCH-1 index.js 不得使用 schemastery 不存在的 .nullable()
  ...
错误摘要：
  TypeError: z.number(...).nullable is not a function
```

### 修复：`listServers` 回执显示额外路径条数

`lib/tools.js` 的 `listServers` 渲染改为按条数追加括号（只对 `n > 0` 的服务器）：

```
toogel → root@47.121.205.143:22（2 条额外路径）
```

新增 `TBX-2b` 断言回执文本里 toogel 那行出现「2 条额外路径」、staging（0 条）那行不出现「额外路径」。

### 验证

- 全量串行单测 **759 / 759 通过**（88 个测试文件，v0.2.4 为 747）。
- 变异验证（门禁不是摆设，全部被杀）：
  - `z.union([z.number(), z.const(null)])` → `z.number().nullable()`：LOAD 6 例 + SCH 3 例 + CXP-2 全红，错误文本与 v0.2.2 生产现场完全一致；
  - 在 `apply()` 里注入 `throw`：APPLY 5 例全红；
  - 去掉 junction 自动修复：LOAD 门禁仍能自动挂载并全绿（证明它在缺依赖的环境里也能自愈，而不是靠 skip 蒙混）。
- `scripts/publish-release.mjs --dry-run` 走通：`pass=759 fail=0` → 打包 → `✓ 包内 index.js 可加载，Config 能解析真实配置（含 maxBytes=null）`。

### 教训（写给未来的自己）

1. **「测试通过」不等于「代码能跑」**。正则匹配源码的测试只能防回归，不能防「写错 API」。
2. **发版前必须验发出去的那个制品**，不是工作区。
3. **门禁不允许 skip**。缺依赖就修依赖，否则 skip 就是下一次事故的掩体。
4. **断言要落到用户能看见的那一层**。数据对、文本没显示，对用户就是没做。

## [0.2.4] — 2026-11-21

**热修：v0.2.3 真机全链路备份在最后一步崩了 —— `extrasResult` 出了作用域，`ReferenceError`。**

### 缺陷

v0.2.3 首次真机全链路备份（toogel，601 MB / 7 分片）下载、组装、校验、加密**全部成功**，然后在函数最后一行 `return` 里抛出：

```
ReferenceError: extrasResult is not defined
```

根因：`extrasResult` 声明在 `if (!resumePlan) { ... }` 块内的 `const`，而 `extras: extrasResult.extras` 写在 `runBackup` 函数末尾的 `return` 里 —— 那是**两个不同的作用域**。语法检查通过（`node --check` 干净）、745 个单测全绿，因为**没有任何测试真正执行到那一行 return**。

后果：一次真实备份白跑 27 分钟（dump + 打包 + 600 MB 分片下载 + 加密全做完），任务状态记为 `failed`，`integrity` 四项全 false，但 **`.tar.enc` 产物其实是完整的**（630,313,012 B = 明文 630,312,960 + 52 B 头尾），`completed.json` 也已写入。属于「数据成功了却报失败」，比真失败更误导。

### 修复

- `lib/backup.js` 在函数作用域新增 `let extrasRecords = [];`，块内打包完成后 `extrasRecords = extrasResult.extras;`，`return` 用 `extras: extrasRecords`。续传路径没有本次打包结果，天然是空数组。
- `lib/backup.js` 新增下载层注入点 `deps.scpDownload` / `deps.downloadAll` / `deps.assemble`（与既有 `deps.execRemote` / `deps.statfs` 同风格）。**这不是为了「方便测试」好看，而是让集成测试能真的跑到函数末尾的 return** —— 本次 bug 正是「所有测试都跑不到那一行」才漏出去的。

### 新增测试

`test/backup-return-extras.test.js`（RET-1 / RET-2，2 例）：用注入的远端执行器 + 下载器跑完「建目录→dump→打包→extras→MANIFEST→外层 tar→下载→加密→清理→return」整条链路，断言返回值里 `extras` 是真实打包记录。

**变异验证**：把 `extras: extrasRecords` 改回 `extras: extrasResult.extras`，RET-1/RET-2 都以 `ReferenceError: extrasResult is not defined` 变红，错误文本与生产完全一致 → 测试有真实约束力。

### 同时修正的两处「把 bug 写成规格」的断言

- `test/tool-backup-extras.test.js` 的 TBX-5 原先断言 `extras:\s*extrasResult\.extras` —— **那正是崩溃形态**。改为「extras 引用的标识符必须在 runBackup 的 try 之前以 let/const/var 声明」，作用域违规即失败。
- `test/transfer-timeout-wiring.test.js` CTW-2 与 `test/local-space-precheck.test.js` LSP-5 用 `src.indexOf('downloadAll(')` 定位调用点，注入点改名后取到 -1 导致 `precheck < -1` 为假。改为 `/[Dd]ownloadAll\(/`。

### 验证

- 全量串行单测 **747 / 747 通过**（86 个测试文件，v0.2.3 为 745）。
- `node --check` 覆盖 `index.js`、`client.js`、`lib/*.js` 全干净。

## [0.2.3] — 2026-11-21

**热修：v0.2.2 装不上 —— `index.js` 用了 schemastery 不存在的 `.nullable()`。**

### 修复

- **插件条目激活失败（`1 entry did not activate`），设置页整个不可用。** `index.js` 里 `extraPaths[].maxBytes` 写成 `z.number().nullable().default(null)`，而 `@deepseek-ai/schemastery` 的 `z` 没有 `.nullable()` 方法。入口模块在 **import 阶段**就抛 `TypeError: z.number(...).nullable is not a function`，DSH 于是在激活时放弃整个 `odoo-backup` 条目 —— 不是功能降级，是插件完全加载不了。
- 改为 `z.union([z.number(), z.const(null)]).default(null)`。三种输入都实测正确：省略字段 → 不写该键；`maxBytes: null` → 保留 `null`；`maxBytes: 1024` → 保留 `1024`。

### 为什么 742 个单测没抓到

**没有任何测试 import `index.js`。** 插件目录没有 `node_modules`，测试环境解析不到 `@deepseek-ai/schemastery`；真实加载只发生在 DSH profile 里。所以这个缺陷在单测里不可见 —— 只有真正装进 profile 才会炸。

现在补了源码级守卫 `test/config-schema-loadable.test.js`（SCH-1~SCH-3）：断言 `index.js` 不出现 `.nullable(` / `.optional(` / `.nullish(`，且 `maxBytes` 必须是 `union+const` 形态。变异验证：把 `union+const` 改回 `.nullable()` → 3 例全红。

### 验证

- `node --import` 真实加载实测：修前 `IMPORT FAIL: TypeError`，修后 `IMPORT OK, exports: Config,apply,inject,name,unwrapVolatile`。
- 全量串行测试：745 / 745 通过。

## [0.2.2] — 2026-11-21

**新增「额外路径」打包：知识库与 Hermes 现在与数据库走同一条加密备份链路。**

### 背景

Odoo 的 chatbot 回答业务问题要调用知识库，而知识库（`/root/Documents/Obsidian Vault`，实测约 111 MiB）与 Hermes 的配置/状态（`/root/.hermes`，全量约 6.04 GiB）**都不在数据库里**。此前插件只备 `dump.zip` / `addons` / `pydeps` / `odoo.conf` 四项，外层 tar 顶层实测仅 5 个条目，无任何 vault / hermes 字样 —— 数据库恢复得回来，回答问题的知识却回不来。服务器上现存的 vault 包只有 2026-10-08～10 的一次性迁移产物，`crontab -l` 也没有任何 vault / hermes 条目，等于长期无自动备份。

### 新增

- 服务器配置新增 `extraPaths`：每项含 `name` / `path` / `exclude` / `maxBytes`，最多 8 条。设置页服务器编辑表单内可直接增删，复用既有 `saveServers` 写通道（不新增后端路由）。
- 远端打包阶段为每条额外路径单独产出 `<name>-<ts>.tar.zst`（或 `.gz`），放进与 dump 相同的 workDir，随外层 tar 一起下载，走**同一个** `encryptFile`（`DSHODOO1`，AES-256-GCM + scrypt）。
- `MANIFEST.json` 新增 `extras` 数组（每项 `name` / `path` / `file` / `bytes` / `sha256` / `exclude`），并把 `formatVersion` 由 `2.1` 升为 **`2.2`**。不含额外路径的包仍是 `2.1`，旧包照常读取与恢复（`lib/package-meta.js` 只读 `source` 字段）。
- 进度新增 `packing-extras` 阶段（28% → 44%）。
- Agent 工具 `odoo_backup`：`listServers` 每台服务器带 `extraPaths` 条数（不泄露路径与密钥）；`backup` 回执在原始 JSON 前追加 `额外路径：vault 111.0 MB sha256 b51ca028…` 一行。
- 备份完成回执在 UI 上追加「额外路径：N 项 / 合计体积」；无额外路径时不显示任何提示（老配置零噪音）。

### 设计取舍

- **每条路径独立成包**，不合并成一个大包：单条失败或校验失败时其余条目仍可独立验证与手工恢复，且排除集可按路径各自设置。
- **fail-closed，三处硬闸门**：① 路径不存在即整个备份失败并逐条列出（不像 addons 那样记「缺失」照样出包 —— 那会让人误以为知识库进包了）；② 远端空间预算 `额外体积×1.5 + dump×2 + 512 MiB`，不足即拒绝并给出所需/可用两个可读数字；③ 本地下载前预检 `包体积×2.2`，不足同样拒绝。
- **本版不做额外路径的自动恢复**：恢复链路仍只处理数据库 / filestore / addons / conf。知识库是活文档，自动覆盖有丢数据风险，手工 `tar -x` + `sha256` 核对更安全（README 给出完整命令）。
- **排除集采用 tar 的 `./` 顶层锚定语义**：`./.git` 只排根目录的 `.git`，不会误伤子目录同名项；实测 `--exclude=vault`（不带 `./`）匹配的是任意路径分量，行为与直觉不同，故文档明确要求写 `./` 前缀。

### 修复

- **备份缺失本地磁盘空间预检**：下载前只算远端可用空间，本地目录塞满时报错发生在下载中断之后。现在下载前用 `ensureLocalSpace` 校验 `包体积 × 2.2`；`statfs` 不可用（如 ENOSYS）时**跳过而不阻断**备份。
- **`test/backup-failclosed.test.js` 有一处空转断言**：向 `runBackup` 传 `_execRemote` 却从未被读取，该用例实际什么都没验证。`runBackup` 现在真正接受 `_execRemote`（统一远端执行入口 `exec`），断言恢复有效。

### 验证

- 新增测试覆盖：`extra-paths.test.js`（39 例）、`extras-runner.test.js`（11 例）、`extras-wiring.test.js`（7 例）、`local-space-precheck.test.js`（5 例）、`config-extra-paths.test.js`（4 例）、`client-extra-paths.test.js`（5 例）、`client-backup-extras-receipt.test.js`（2 例）、`tool-backup-extras.test.js`（5 例）、`docs-extra-paths.test.js`（5 例）。
- 每个任务都做了变异验证：放宽名称校验、允许 `..`、关闭空间预检、丢弃 sha 校验、解析失败默认成功、去掉存在性检查、额外体积按 0 计、吞掉打包失败、`LOCAL_SPACE_FACTOR` 2.2→1.0、schema 字段改名、UI 保存改成空数组 —— 全部被测试杀死。

## [0.2.1] — 2026-11-16

**桌面端恢复可保存服务器：同源校验现在认得 `dsh-app://` 协议转发。**

### 修复

- **Electron 桌面端每次保存都报 `仅允许同源设置页访问`（403）。** DSH 宿主把 `dsh-app://app` 的请求转发到插件 HTTP 路由前，会删掉 `host`、`origin`、`cookie`、`sec-fetch-site` 四个请求头。自 DSH `0.2.2-rc.3` 起**不再补回 `origin`**（旧版 `lib/web-document.js:162` 有 `headers.set("origin", target.origin)`），于是只剩 Chromium 自动生成的 `Referer: dsh-app://app/…`。原逻辑拿 `new URL(referer).host` 与路由的 `host` 比较 —— `app` 永远不等于 `127.0.0.1:<端口>`，因此 `POST /odoo-backup/save-servers` 与 `/trust-host` 恒返回 403，配置从不落盘。现在桌面端的「添加 / 编辑 / 删除 / 信任主机」恢复正常。

### 安全

- 豁免范围刻意收窄：仅当 **`req.socket.remoteAddress` 为回环地址**（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`）时才接受 `dsh-app://app` 的 referer。来自其他来源的伪造 `dsh-app://app` referer 仍被拒绝；其余组合（外部 origin、外部 referer、把 `dsh-app://app` 作为 `Origin` 发送、畸形 referer、无任何同源信号的回环请求）判定一律不变。回归测试 `ORIGIN-E1`–`ORIGIN-E8` 覆盖该矩阵的全部八格。

### 验证

- `test/origin-electron-forward.test.js` 对真实 handler 复刻桌面端请求头形态：修复前为红（E1 → 403），修复后转绿（8/8）。
- 在运行中的桌面宿主上端到端实测：仅带 `Referer: dsh-app://app/`、无 origin → `GET /odoo-backup/servers` 200，`POST /odoo-backup/save-servers` 200 且 profile patch 文件确实被更新。
- 全量测试：659 项全部通过。

## [0.2.0] — 2026-11-16

**改名为 `dsh-odoo-backup`；Odoo 20 已验证 —— 仅支持同一大版本内备份/恢复。**

### 变更

- 包名、仓库名与安装 spec 由 `dsh-odoo19-backup` 改为 `dsh-odoo-backup`。运行时 entry id（`odoo-backup`）、UI 路由前缀与设置分区 id 均未变，服务器列表、口令与设置可原样保留 —— 先在插件管理里卸载旧 bundle，再安装新包。
- 两份 README 明确写出支持矩阵：**支持 Odoo 19 与 Odoo 20；备份与恢复必须在同一大版本内进行；跨大版本恢复（19 ↔ 20）不支持**，由预检版本闸门直接拒绝并列出源/目标两个版本。
- 设置页文案简化：`Odoo19 备份与恢复` → `Odoo 备份与恢复`、`Odoo19 Backup & Restore` → `Odoo Backup & Restore`；页面副标题与工具描述不再暗示「仅 Odoo 19」。
- 版本闸门文档化为「按大版本」判定（19→19、20→20 放行，19 ↔ 20 拒绝）；注释与提示措辞由「19 → 20」泛化为「跨大版本（如 19 ↔ 20）」。

### 验证

- 运维实测（用户报告）：在真实 Odoo 20 实例上完成备份与恢复（同一大版本）。
- 新增回归：`20.0 → 20.0` 以 `same-major` 放行；`20.0 → 19.0` 以 `cross-major` 拒绝；19→19 与 19→20 行为不变。
- 改名契约测试（包名、client id、locale 标题、发布脚本、两份 README、两份 CHANGELOG）全绿。
## [0.1.27] — 2026-11-12

**分片 SCP 下载终于有超时和真实进度：挂死的传输会失败，而不是永远静默地停在 64%。**

### 背景（2026-11-12 真机事故：备份下载中途停住，界面不报错）

对 `toogel`（47.121.205.143）发起备份：

- 16:34:19 任务创建；16:36 远端 dump/打包/切片完成（6 片，590,888,960 B）。
- 16:40:59 第 1 片（100 MiB）下载完成并通过 SHA-256 校验（进度 64%）。
- **此后第 2 片一个字节都没进来，`transfer-state.json` 再没被写过，界面停在 64% 且不报错。**
- 16:43:19 DSH 自动更新尝试安装 rc.2，失败（`MoveFileExW` error 32，`K:\DSH` 被占用）。
- 16:47:27 DSH 重启 → 宿主进程内 `spawn` 的 `scp` 子进程被连带杀掉 → 任务永久 `running`
  （非终态），服务器锁 fail-closed，用户无法直接重跑。

根因是**两条下载路径的护栏不对等**：

| 路径 | 超时 | 进程终止 | 进度 |
|:--|:--|:--|:--|
| 单文件 `scpDownload`（`lib/backup.js`） | ✅ `setTimeout` | ✅ `kill('SIGKILL')` | ✅ 每 2s 轮询本地文件增长 |
| 分片 `realScp`（`lib/chunk-transfer.js`） | ❌ | ❌ | ❌ 只有 `child.on('close')` |

而生产备份包稳定在 ~590 MB，**必然走分片路径** —— 恰好永远落在没有护栏的那条路上。
更关键的是：**`transferTimeoutMs` 当时是死配置** —— 只在 `index.js` 的 schema 里定义
（默认 3600000，描述「传输超时（毫秒）」），**全插件没有任何消费者**。
用户以为配了 1 小时超时，实际永不生效。

### 修复

- **`lib/chunk-transfer.js` 的 `realScp`**：把 `scpDownload` 已验证的三件套复用过来 ——
  `timeoutMs` 超时即 `kill('SIGKILL')` 并 reject（文案含「超时」）；按本地 tmp 文件
  **真实增长**轮询上报 `onProgress`（`expectedBytes` 未知时不上报，绝不编造百分比）；
  正常完成 / 异常退出 / 超时三条路径**统一走 `finish()` 收尾**，定时器一律清理（无泄漏）。
- **`downloadAll`**：把 `timeoutMs` / 每片 `expectedBytes` / 分片内 `onProgress` 透传给 scp，
  并把片内字节增长换算成整体进度实时转发；**中间态 `downloadedBytes` 单调递增且
  始终 < totalBytes，`percent` 最多 99%，只有全部 `verified` 才允许 100%**（不虚报）。
- **`lib/backup.js`**：`runBackup` 接收 `transferTimeoutMs` 并传给 `downloadAll`。
- **`lib/service.js`**：`backup()` 消费 `config.transferTimeoutMs`，未配置/非法值回退
  3600000。**死配置正式接通。**

### 测试

**646 / 646 通过，0 失败**（基线 632 + 新增 14）。

新增 `test/chunk-timeout-progress.test.js`（9 条，CTP-1..9）：超时 kill 与 reject 文案、
异常退出带退出码、正常完成/超时后轮询必须停止、真实文件增长的多次进度上报、
未知总大小不编造、透传参数、中间态存在性、片内谎报不改变最终状态。

新增 `test/transfer-timeout-wiring.test.js`（4 条，CTW-1..4）：config → service → runBackup
→ downloadAll 的全链路接线，含「未配置时回退 1 小时」；并做过变异验证（把接线改回旧代码
测试即变红），确保不是假绿。

顺带同步 2 条因 0.1.27 恢复路径改动而过期的旧断言：`buildTempRestoreScript` 默认
**不带 `-n`**（新增 `neutralize:true` 才带的用例）、V8 用 `curl -sL` 需匹配「跟随重定向」
而非字面 `-L`。

### 兼容性

**零破坏**：manifest 格式、分片命名、SHA-256 校验、断点续传（`findResumableBackup`）、
任务锁（`server-lock.json`）、六态状态机、恢复流程**全部未改**。
本次不实施开机自动续传，不重构状态机。

### 已知限制

- **重启不会自动接回正在下了一半的任务**：续传仍由「用户重新发起备份」触发
  （`findResumableBackup` 扫描 `manifest.json` + 已落盘分片），这是既定设计而非缺陷。
- **任务若在重启时处于 `running`，锁仍 fail-closed**：需 `/task-cancel`（`server` 参数
  传**服务器名**，不是 serverConfigId）显式置终态并释放锁，或 `/task-lock/confirm-stale`。
- 超时是**整片级**的（默认 1 小时/片），不是「无字节增长」的静默看门狗；
  进度心跳只解决可观测性，不改变超时语义。

### 安全 / 未变

授权、主机指纹闸门、加密（R10 强制）、confirmToken、neutralize 选项、
版本闸门均未改动。

---

## [0.1.26] — 2026-11-11

**修复 V7 探针：漏传数据库连接参数，导致它静默地什么也没返回。**

### 背景
0.1.25 把 V7 改成「在 Odoo 内读 `ir.attachment.raw` 的 sha1 与 filestore 文件名比对」——思路对，但生成的 shell 命令漏了 `--db_host/--db_user/--db_password`。容器内的 `odoo shell` 于是回退去连本地 unix socket（`/var/run/postgresql/.s.PGSQL.5432`），当场失败；又因为该块以 `grep … || true` 结尾，失败时**一行输出都没有**，解析器只能报「附件校验未返回结果」。

手工验证：补上连接参数后同一探针返回 `V7_SHA == V7_NAME`（140688 字节）；对真实临时库完整跑 `verifyInstance`，**V1–V7 全部通过**。

### 修复
- `lib/verify.js` 的 V7：显式从容器环境传 `--db_host/--db_user/--db_password`。
- V6HTTP 参考探针不再在 curl 已拿到状态码时又拼接一个多余的 `000`（`/|302|00`，不再是 `/|302000|00`）。

### 测试
**615 / 615**。发布前真机验证（对 `tg-odoo-restore-20261111055448` 跑 `verifyInstance`）：
`PASS V1 / V2 (167 = 基线) / V3 / V4 (缺失=0) / V5 / V6 (167 模块全部可载入) / V7 (sha1 匹配, 140688 字节)`。

### 安全 / 未变
纯验证改动；授权、加密、令牌、状态机均未变。

---
## [0.1.25] — 2026-11-11

**V6/V7 验证改为直接问 Odoo 本身，不再靠猜 HTTP 路由；V6 也终于检查了它本来要拦的那类故障。**

### 背景（重建后的目标机上恢复被验证卡住）
0.1.24 之后恢复终于走到验证阶段，却报 `临时环境验证失败：V6 站点可访问, V7 附件内容寻址`——尽管临时库是健康的（167 个已安装模块），所有自建模块也都已部署。

目标机取证：

- 容器**确实被 0.1.23 新增的重启阶段重启过**（`StartedAt` 变成 13:44:10），`website_clarity` 已加载——`'clarity_project_id' in env['website']._fields` → `True`。
- `GET /` 返回 **303**、`/shop` → **404**、`/web/content/<id>` → 299 字节错误页。而 V6 要求 HTTP 200 且 >10 KB，V7 比对下载文件的 sha1。两个探针还都**不带 `?db=` 参数**，只能落到 Host 头解析出的那个库——本机 `dbfilter` 被注释，于是落到一个空库，而不是临时库。

结论：验证测的是「部署相关的重定向路由」和「错误的库」，而不是站点本身。

### 变更
- **V6 —— 「模块代码已载入」**：在容器内对临时库执行 `odoo shell`，对每个已安装模块做 `importlib.import_module("odoo.addons.<模块>")`，导不进来的按名字点名。这正是「代码在进程启动后才部署」这一类故障，且不需要 HTTP/request 上下文。（先前尝试渲染 `web.login_layout` 报 `KeyError: 'website'`——模板需要 request，用模板探测是错误的工具。）
- **V7 —— 「附件内容寻址」**：在 Odoo 内读 `ir.attachment.raw` 的 sha1，与 filestore 文件名比对，不经过 `/web/content` 路由。
- HTTP 状态探测保留为 V6 明细里的**参考信息**（`HTTP 参考：…`），不再作为通过条件。
- `odoo shell` 显式传 `--db_host/--db_user/--db_password`（取容器 env）——不传它会去连本地 unix socket 而失败。

### 测试
**615 / 615**（基线 608 + 11：`V6-P1..P3` 模块代码检查含点名失败、`V7-P1..P4` 附件 sha1、0.1.23 的 `RS-1..5` 保留）。发布前已在真机验证：`MODCHECK_TOTAL=167`、`MODCHECK_BAD=none`、`V7_SHA` == `V7_NAME`（140688 字节）。

### 安全 / 未变
授权、加密、令牌、部署与重启、切换/回滚状态机全部未改。只是让验证更诚实。

---
## [0.1.24] — 2026-11-11

**修复：配置里的 `dbName` 从未到达 discovern（被 `serverConnection` 剥掉），导致 `dbfilter` 被注释的机器上恢复被拒。**

### 背景（0.1.23 后第一次真实恢复被挡住）
恢复被拒绝：

```
无法确定目标数据库名：该服务器的 odoo.conf 未设置有效的 dbfilter（可能被注释或为 .*），
插件不会猜测要覆盖哪个库。请在「服务器」页把该服务器的「数据库名」填成实际库名后重试。
```

但这台服务器**明明配置了 `dbName: tg-odoo`**。根因：`requireTrusted()` 返回的是 `serverConnection(完整条目)`——那个函数只保留 SSH 字段，于是 `dbName`、`odooContainer`、`pgContainer`、`addonsPath`、`dataPath` 在 `discover()` 运行之前就被丢掉了。容器 `dbfilter` 又被注释掉，`resolveDbName()` 无从回退，只能返回空。这条其实在 0.1.19 的「已知限制」里记过一笔（`serverConnection()` 剥掉 `dbName`，配置库名到不了自动发现）。

### 修复
- `lib/service.js` 的 `requireTrusted()`：**指纹闸门仍然只拿连接字段**（SSH 层不该看到插件字段），但函数改为返回**完整配置条目**，于是 `discover()` / `runRestore()` 能看到 `dbName` 与容器/路径提示。

### 测试
**608 / 608**（基线 605 + 3：`SVC-SRV-1` 断言 `discover` 收到 `dbName` 与 `odooContainer`；`SVC-SRV-2` 断言 `guardHostKey` 仍只收到连接对象——配置不泄漏进 SSH 层；`SVC-SRV-3` 断言在 dbfilter 缺失路径下 `runRestore` 仍拿到配置库名）。

### 安全 / 未变
没有放宽任何限制：主机指纹闸门仍喂同样的连接投影，SSH 层看不到任何配置专有字段或凭据。变的只是进程内传给 discover 的对象。

---
## [0.1.23] — 2026-11-11

**恢复在部署 addons/pydeps 之后现在会重启 Odoo——否则刚部署的模块永远不会被导入。**

### 背景（new.toogel.cn 全新部署的真机失败）
恢复到临时库验证阶段失败：`临时环境验证失败：V6 站点可访问`。目标机取证：

- `GET /` 与 `/web/login` 返回 **500**：`QWebError: AttributeError: 'website' object has no attribute 'clarity_project_id'`
- 备份库引用了模块 `website_clarity`（已安装，`19.0.1.0.0`）及其字段
- 磁盘上 `/mnt/extra-addons/website_clarity` **确实存在**（23 个模块已部署）——部署本身是成功的
- 但 Odoo 只在**进程启动时**导入模块 Python：容器 11:59 启动、部署 12:04 才发生，运行中的进程里没有 `website_clarity` 的模型 → 模板渲染 500

0.1.14 的修复把顺序做对了（先部署 addons 再碰数据库），但漏了一点：**Odoo 进程必须重启才能看到新代码**。在老的长生命周期容器上这一点被掩盖，全新容器立刻暴露。

### 新增
- `lib/restore.js`：`buildRestartOdooScript()`、`parseRestartResult()`、`shouldRestartAfterDeploy()`，以及阶段 A0b `phaseRestartOdoo()`——`docker restart` Odoo 容器后轮询 `/web/login`（60×2 秒）直到响应。**只在本次真的部署了 addons/pydeps 时执行**（不制造无谓停机），容器起不来时 fail-closed 并给出明确消息。
- 进度提示说人话：「正在重启 Odoo 以载入新部署的模块（期间站点短暂不可访问）」。
- `lib/diagnose.js`：新增 `object has no attribute` / `QWebError` / `Some modules are not loaded` 模式 → 解释「代码在启动后才部署」的原因并指向重启。

### 测试
**605 / 605**（基线 599 + 6：`RS-1..5` 重启脚本/解析/触发条件，`DIAG-9` 缺模块签名）。

### 安全 / 未变
授权、加密、令牌、切换/回滚状态机、数据库处理全部未改。重启发生在部署之后、数据库被触碰之前。

---
## [0.1.22] — 2026-11-11

**修复 0.1.21 引入的回归：重新挂载凭证时对只读 getter 赋值抛错。**

### 背景（用户在 0.1.21 后第一次真实恢复时命中）
点恢复立刻失败：

```
失败：Cannot set property credentials of #<Object> which has only a getter
```

0.1.21 把 `credentials` 的活引用 getter 装回了依赖袋（让 `ctx.inject(['credentials'])` 的延迟注入可见），但这个属性**没有 setter**。Host 路由每次请求都会调 `service.attachCredentials(credentials)`，内部执行 `d.credentials = credentials` —— 对只读 getter 属性赋值在严格模式（ESM 恒为严格）下是非法的。于是 `/precheck`、`/restore`、`/backup` 等所有 UI 请求都在动手前就抛错。

这是同一个底层错误的第三次出现（0.1.15 的 `.volatile()` 快照、0.1.21 的 getter 快照、这一次是**向 getter 写入**）：**在边界上把活引用当成普通值——这次发生在写方向。**

### 修复
- `lib/service.js`：只读 getter 依赖改为「getter + 影子槽 setter」成对安装——getter 优先返回活引用，活引用为空时回落到影子值。`attachCredentials()` 因此可用，同时不削弱延迟绑定。

### 测试
**599 / 599**（基线 597 + 2：`SVC-CRED-3` 在只读 getter 依赖上挂载凭证并证明挂载值确实被使用；`SVC-CRED-4` 忽略 null/非法参数且不破坏既有引用）。修复前 `SVC-CRED-3` 复现的正是线上原文。

### 安全 / 未变
凭据存储、加密、主机指纹闸门、令牌、恢复状态机全部未改。本修复只是让注入通道重新可写。

---
## [0.1.21] — 2026-11-11

**修复：`deps` 的 getter 在创建 service 时被快照，导致后注入的凭证服务对 Agent 工具永远不可见。**

### 背景（0.1.20 真机验收时发现）
0.1.20 的版本闸门对同一个备份包报 `源（备份包）：(未知)`，但直接读该包的 `MANIFEST.source.odooVersion` 明明是 `19.0-20260619`。闸门于是退化成「未知 → 放行 + 警告」，没有拦住 19→20 这一对。

根因：`createService()` 用 `{ ...defaults, ...deps }` 组装依赖。**展开会立刻求值 getter**，而 `index.js` 里 `get credentials() { return credsRef.current; }` 正是为 `ctx.inject(['credentials'])` 设计的延迟绑定通道——它在创建瞬间被冻结成 `undefined`。UI 路由没受影响是因为每次请求都显式 `service.attachCredentials(credentials)`；Agent 工具路径没有这个钩子，于是 `requirePassphrase()` 直接抛「凭证服务不可用」，工具读到的每个备份包都成了「无版本」。

这与 0.1.15 的 `.volatile()` 快照是同一类缺陷：**活引用在展开边界上被静默冻结成了值。**

### 修复
- `lib/service.js`：展开之后，把 `deps` 上自有属性的 getter/setter 按原描述符装回，后注入立即可见。普通值行为完全不变。

### 测试
**597 / 597**（基线 595 + 2：`SVC-CRED-1` 创建后才注入凭证，断言下一次调用即可读到；`SVC-CRED-2` 值变化后仍读到新值，并覆盖「展开后才定义 getter」的写法）。修复前 `SVC-CRED-1` 报的正是线上原文「凭证服务不可用（ctx.credentials 未注入）」。

### 安全 / 未变
凭据存储、R10 加密、主机指纹闸门、令牌、恢复状态机全部未改。本修复只是让「本来就存在的延迟注入」真正到达需要它的代码。

---
## [0.1.20] — 2026-11-11

**恢复前先用 Odoo 版本做闸门，且每次失败都必须自带解释。**

### 背景（用户实测的真实失败）
把 Odoo 19 的备份（`tg-odoo`，来自 `toogel` / `19.0-20260619`）恢复到 `new.toogel.cn` 失败，界面上只有一段原始堆栈：

```
odoo db load 失败 (rc=1)：… neutralize.py", line 47 …
psycopg2.errors.UndefinedColumn: column "is_live" of relation "payment_provider" does not exist
```

背后其实是两个独立缺陷：

1. **版本闸门是死代码。** `lib/verify.js` 的 `checkVersionCompatible()` 存在、也有单测，但**恢复链路从未调用它**。README 写着「跨大版本（19 → 20）按设计拒绝」，实际没有任何地方拒绝。目标机实测是 **Odoo 20**（`20.0-20261102`，镜像 `odoo:20.0`），于是 Odoo 20 自带的 `payment/data/neutralize.sql`（`UPDATE payment_provider SET is_live = False`）打在 Odoo 19 的表结构上——该表没有 `is_live` 列，`odoo db load -n` 在恢复中途崩掉。
2. **失败是黑盒。** 用户原话：「当备份或者恢复过程中有问题，应该有提示，然后再报失败，不能直接报失败」。一段堆栈不会告诉操作者下一步该做什么。

### 新增
- `lib/version-gate.js`：把备份包 `MANIFEST.source.odooVersion` 与目标机 `discover()` 到的 `odooVersion` 对比。跨大版本 → **在任何远端写操作之前拒绝**，并给出两个版本、原因和两条可选路径（换同大版本目标机 / 把 19→20 当升级项目做）。版本未知 → **放行但显式警告**（很早的备份包没有 `odooVersion`，不能因此永远无法恢复）。
- `lib/diagnose.js`：按模式解释失败。已知故障（neutralize/表结构不匹配、库已存在、磁盘满、SSH 指纹失败 vs SSH 认证失败、数据库连不上、超时）统一渲染成「原始错误 + 【诊断】原因 + 【建议】下一步」；未命中规则的错误**原样透出**，绝不伪装成已知原因。
- 预检给出结论：`GET /precheck` 返回 `sourceVersion` / `targetVersion` / `versionCheck` / `versionWarning`；版本可证明不兼容时返回 **409** 且**不发行 `confirmToken`**（注定失败的恢复无法被确认执行）。`odoo_restore` Agent 工具同样处理，并在渲染里打印「源（备份包）：… 目标机：…」。
- 恢复 Tab 在开始前显示版本行（`19.0-20260619 → 19.0-20261102（同大版本）`）。

### 修复
- `lib/service.js` 的 `runGuarded`（含无 stateDir 分支）把解释后的文本写入任务状态并重新抛出，UI 与 Agent 工具都能看到原因 + 建议。
- `lib/server-lock.js` 的 `saveAll`：状态目录在异步写途中被删除时，`rename` 会抛 `ENOENT`（表现为并发测试偶发失败）。锁只是指针而非真相源，改为优雅退化，不再让清理动作把正常流程判失败。

### 测试
**595 / 595**（基线 577 + 18：`DIAG-1..8`、`VG-1..6`、`SVC-VG-1/2`、`SVC-DIAG-3/4`）。`SVC-VG-1` 断言跨大版本时 `runRestore` **一次都不许被调用**；`SVC-DIAG-3` 断言真实失败文本现在必须带【诊断】与【建议】；`SVC-DIAG-4` 断言未知错误原样保留。

### 安全 / 未变
`guardHostKey` / `pinnedFingerprint`、R10 加密、口令凭据、`confirmToken` 语义、恢复状态机、任何授权边界**全部未改**。本版只增加了「动手前拒绝」与「人话解释」。

---
## [0.1.19] — 2026-11-11

**安全收敛：工具出口必须可无损 JSON 化；目标状态未知时，中立化卡片不再提供任何操作按钮。**

### 背景
2026-11-11 真机排障暴露三个互相独立的缺陷：

1. `discover()` 在发现实例时组装 `note: undefined`。DSH 对工具返回值做 lossless-JSON 校验，
   `undefined` 值会被整包拒绝——于是**发现成功**反而报 "value is not lossless JSON"，
   连接失败（note 为字符串）反而正常，出现「失败能用、成功报错」的误导签名。
   `lib/imports.js` 的 `error: ... : undefined` 同款。
2. 中立化卡片对**每一台**配置的服务器渲染（含生产机），且两个操作按钮不管状态是否
   读得出来都照样渲染。生产机没被误操作，只是因为状态读取恰好失败——是偶然防线，
   不是设计防线。
3. `/neutralize-status` 响应 `send(200, { ok: true, ...status })`：解析失败返回的
   `{ ok: false, reason }` 展开后覆盖 `ok`，且没有 `error` 字段，客户端只能显示
   无用的 "HTTP 200"。

### 修复
- `lib/discover.js` / `lib/imports.js`：可选的 `note`/`error` 键改为条件展开——没话可说就
  不出键，从构造上保证可无损 JSON 化。
- `client.js`：两个中立化操作按钮整体包裹进 `statusKnown`
  （`!st.err && stat && stat.ok !== false`）。状态未知时卡片只剩错误提示 + 刷新按钮——
  没有「保持中立化」，也没有「解除中立化（接管生产）」。
- `index.js` `/neutralize-status`：状态不可读改为 400 并携带真实原因，不再是 200 吞掉
  `ok:false`。
- `index.js` `/neutralize-apply`（release）：token 校验后追加 `status.ok` 复核，堵住
  precheck→apply 之间状态恶化仍放行 SQL 的窗口。

### 测试
**577 / 577**。新增：`LOSSJSON-1..4`（出口契约套件，含 helper 自证）、`NEUROUTE-9/10`
（status/apply 的状态不可读闸门）、`NEUUI-9`（状态未知不出操作按钮）。

### 已知边界（如实记录，本次刻意不捆绑）
- 「恢复目标机」语义目前用「状态可读」近似表达。持久化恢复任务记录作为显式的服务端
  授权边界，计划于 0.1.20 落地。
- `serverConnection()` 仍会剥掉 `dbName`，配置兜底库名传不进自动发现（既有问题，单独跟踪）。

---

## [0.1.18] — 2026-11-11

**修复 0.1.17 在真实运行验证中暴露的回归：重启后刷新页面看不到最近一次终态。**

### 背景
0.1.17 把 `transfer-state.json` 按服务器隔离后，无参 `/status`（设置页默认轮询口径）
只返回**活动**状态（`running`/`paused`）；全部任务结束后返回 `taskId: null`。
同一 Host 进程内不会暴露问题（内存指针仍指向该服务器），但只要 DSH 重启再刷新页面，
上一次 `completed` 就再也显示不出来 —— 违反规格 §6.1「刷新后 UI 从该文件读取并正确恢复
最终状态（completed/failed/cancelled 均持久化，不回退成 0% 或『进行中』）」。

### 修复
- `lib/service.js` 的无参 `status()`：先取 `updatedAt` 最新的活动状态（避免刚完成的旧终态
  盖住正在跑的任务）；无活动任务时回落到 `updatedAt` 最新的终态。`running` 仍严格由
  `status === 'running'` 决定，终态绝不误报为进行中。
- 旧全局文件的归属过滤保持不变（`serverConfigId` 与已配置服务器不符时跳过）。

### 测试
**570 / 570**。`V17-S3` 改为断言「重启后无参 `status()` 必须能返回某个服务器的真实终态，
且 `running === false`」——这条断言正是本次回归的直接护栏。
---

## [0.1.17] — 2026-11-11

**任务状态轮询修复 + 状态文件按服务器隔离。**

### 背景（真机缺陷）
备份跑得很正常，但界面在「点击开始备份」后**看不到进度条**；必须退出插件设置页再重新进入，进度条才出现。

根因是客户端两个缺陷叠加，且都有一个共同前提：`transfer-state.json` 从未被清理（终态会长期残留）。

1. **终态停表**：组件首次轮询读到磁盘残留的 `completed`，立刻 `clearInterval`，此后不再请求 `/status`。新任务开始后，磁盘里的 `running` 与 `percent` 再也没有人读。
2. **旧终态阻挡新任务**：即使轮询继续，接管条件 `prev.taskId === data.taskId || !terminal.includes(prev.status)` 也会因为「上一轮是终态」而拒绝写入新 taskId。

服务端写入一直是正常的（`progressReporter` 每次进度事件都原子落盘）——故障只在客户端消费环节。

### 修复（用户裁决范围）
- **移除终态停表**：轮询只在组件卸载时清理；1.5s 本地请求成本极低且天然自愈。
- **修复不同 taskId 的状态接管**：新任务按可解析的 `updatedAt` 判新旧后接管；时间戳缺失/无效时不以旧终态无限期压制新任务。
- **防旧请求乱序覆盖**：轮询加入单调递增请求序号（`pollSeq`），晚返回的旧响应直接作废，不落状态。
- **开始任务时清旧终态**：点「开始备份/恢复」立即清除上一次的终态显示。
- **状态文件按服务器隔离**：`<stateDir>/<serverConfigId>/transfer-state.json`，取代全局单文件 `transfer-state.json`。两台服务器并发备份不再互相覆盖状态；锁键同步升级为稳定的 `serverConfigId`（摘要只含 `host/port/user/sshConfigAlias`，**不含可改名的 `name`**），服务器改名后任务归属、锁与状态目录不变。
- **旧全局状态文件兼容读取**：仅当旧文件的 `serverConfigId` 与请求者一致（或无该字段、视为未归属）时才回读，绝不把旧全局文件复制成所有服务器的状态；旧文件保留在磁盘，不自动删除、不自动迁移。

### 明确不做（裁决保留项）
- HTTP 202 异步化、WebSocket/SSE 实时推送：暂缓。
- 终态状态文件自动清理：不做（残留终态本身无害，轮询已不再依赖它停止）。

### 测试
**570 / 570**（基线 559 + 新增 11：`V17-C1..C4` 客户端轮询/接管/乱序，`V17-S1..S7` 按服务器隔离、两服务器并发、改名后归属不变、旧全局文件兼容读取、`status(server)` 重启恢复）。既有 `SVC-1..SVC-6` 改为按服务器目录读取后全部通过。

---

## [0.1.16] — 2026-11-10

**Agent 工具输出契约修复：`listServers` 返回裸数组，而 `output.schema` 声明的是 `type: object`。**

### 背景（真机缺陷，距 0.1.15 发布仅数分钟）
volatile 修复到位后，`odoo_backup { action: "listServers" }` 越过了崩溃，却在下一层被拦住：

```
Error: tool "odoo_backup" returned invalid output: "value" must be an object
```

Host 会用工具自己声明的 `output.schema` 校验返回值，而 `odoo_backup` 声明的是 `type: object`，但 `listServers` 分支返回的是普通数组。这个缺陷被 0.1.14 的崩溃**掩盖**了：代码根本走不到输出校验那一步。其他 action 返回的都是对象（service 的结果），只有 `listServers` 例外。

### 修复
- `lib/tools.js`：`listServers` 改为返回 `{ ok: true, servers: [...] }`，与其他 action 及声明的 schema 一致。
- `listServers` 的 `render` 改为读 `value.servers`（仍兼容旧的裸数组），空列表提示保留。

### 测试
**559 / 559**（基线 557 + 新增 `TOOLVOL-7` 对照 `output.schema.type` 的对象形态契约、`TOOLVOL-8` 对象形态与空列表的 `render`）。`TOOLVOL-1/5/6` 与「`listServers` 只暴露非敏感字段」先改为对象形态并**先失败**，正是这一步让契约不一致暴露出来。`node --check` 30/30 文件通过。

### 安全边界 / 未变
授权、加密、`confirmToken`、恢复状态机与全部 Host 路由均未改动。

---

## [0.1.15] — 2026-11-10

**Agent 工具崩溃修复：`Config.servers` 在运行时是 `.volatile()` 的 `{ get() }` 活引用，而 `lib/tools.js` 把它当普通数组读了。**

### 背景（真机缺陷）
v0.1.14 按 GitHub pin 装好、重启后，两个 Agent 工具第一次真实调用就报错：
- `odoo_backup { action: "listServers" }` → `((intermediate value) ?? []).map is not a function`
- `odoo_backup { action: "test", server: "toogel" }` → `list.find is not a function`

根因：`Config.servers` 带 `.volatile()`（`dsh-settings` 只允许运行时写 volatile 字段），所以运行时读到的是 `{ get(): T }` 活引用而不是数组。Host 路由层早就处处解包（`v0.1.13` 就修过同类问题：`/precheck`），但 `lib/tools.js` 的 `findServer()` 与 `listServers` 分支仍是 `config?.servers ?? []` 后直接 `.find()` / `.map()`。两个工具的**每个**动作都要过 `requireServer()`，所以 **Agent 工具整条路径都不可用**，而设置页因为走 HTTP 路由一直正常。

测试为什么没测出来：单测注入的是普通数组，从未经过 volatile 包装。

### 修复
- 新增 `lib/config-value.js`：把 `unwrapVolatile()` 从 `index.js` 移出（工具层可直接 import，不产生循环依赖），并新增 `unwrapVolatileList()` 保证返回数组。
- `lib/tools.js`：`findServer()` 与 `listServers` 分支改为 `unwrapVolatileList(config?.servers)`；字段缺失/为空时返回 `[]` 而不是抛错。
- `index.js`：改为从 `lib/config-value.js` 导入并 re-export，所有既有调用点与按源码断言的测试口径不变。

### 测试
**557 / 557**（基线 551 + 新增 `TOOLVOL-1..6`：volatile 下的 `listServers`、其他动作按 volatile 配置解析服务器、未知服务器仍按「未找到」拒绝、`odoo_restore precheck` 在 volatile 配置下可用、普通数组回归、`servers` 缺失/为空返回空数组）。新增测试在修复前**逐字复现**真机报错（`list.find is not a function`、`((intermediate value) ?? []).map is not a function`），修复后全绿。`node --check` 30/30 文件通过。

### 安全边界 / 未变
`requireTrusted` / `guardHostKey` / `pinnedFingerprint`、R10 加密、Passphrase Credentials、`confirmToken` 语义、恢复状态机与全部 Host 路由**均未改动**；只是工具层读取配置字段的方式变了。

---

## [0.1.14] — 2026-11-09

**恢复包路径易用性修复：粘贴带引号路径不再报「备份包不存在」，备份成功后自动回填最终 `.tar.enc` 路径。**

**界面宿主迁移：整个操作界面从「已安装插件」的配置卡片，迁到 DSH 原生设置页的独立页面。**

### 恢复后中立化状态管理：保持 / 解除（用户裁决 2026-11-10）
- **背景**：恢复出来的库若在 Odoo 里做过 neutralize（或恢复时勾选中立化），邮件外发、定时任务、支付提供商全被停掉并写入 `database.is_neutralized`。此前要接管生产必须登服务器手改数据库，闭环断在最后一公里。
- **能力**：设置页「恢复」页新增**中立化状态卡片**——展示目标库名、是否中立化、cron 启用/停用数、占位与真实邮件服务器数、支付启用/禁用数，并提供**「保持中立化」与「解除中立化（接管生产）」两个按钮**。
- **安全边界（关键）**：
  - **解除必须过 confirmToken 闸门**（绑定 `server` + `action` + `dbName`，一次性、5 分钟有效）。「保持」不写库、不触达远端，因此不需要 token。
  - **解除前先预检**，把全部不可逆事项逐条列在 UI 上，用户再点独立的「确认解除」才提交。不使用 `window.confirm`（Electron 不实现）。
  - **绝不猜支付提供商**：Odoo 的 `payment/data/neutralize.sql` 只做 `UPDATE payment_provider SET state='disabled'`，不记录原本哪些 enabled，恢复库无法推知。因此**默认全部保持禁用**，只有用户在输入框显式给出 code（逐项 `^[a-z0-9_]{1,64}$` 校验）才启用。
  - **SMTP 凭据不可还原**：中立化时 `smtp_user`/`smtp_pass` 已被清空，解除后必须人工到 Odoo 后台重填，UI 明确告出。
  - **启用全部 cron 是既定行为**：`UPDATE ir_cron SET active=true` 会连同原本就 disabled 的一起启用（真机源库 36 启用 / 7 停用），UI 展示将启用的数量并由用户确认。
  - 解除后自动 `docker restart` 目标 Odoo 容器，并提示确认 `max_cron_threads ≥ 1`（该值在未挂载的 conf 里，插件不改 conf）。
- **真机验证（只读）**：目标机 `toogel` 状态探针实测 `flag=true`、cron 1/42、占位邮件 1、真实邮件启用 0、支付 0/26，`parseStatus` 解析全对。
- **测试**：NEU-1..12、NEUSVC-1..7、NEUROUTE-1..8、NEUUI-1..8 全部经 RED→GREEN；全量 551/551。

### 恢复必须部署 addons / pydeps（真机缺陷修复，2026-11-09 第二次恢复失败）
- **现象**：恢复报 `临时环境验证失败：V6 站点可访问`。数据库已恢复（133 MB）、filestore 已建立，但站点返回 500。
- **根因**：恢复流程**只检查 addons 权限，从不部署 addons/pydeps**。备份包内明明有 `addons-*.tar.zst`（45 MB）与 `pydeps-*.tar.zst`，却被丢弃。目标机 addons 目录为空 → `website_clarity` 等自建模块缺失 → registry 加载时字段不存在 → `website.layout` 渲染报
  `AttributeError: 'website' object has no attribute 'clarity_project_id'` → 首页 500。
- **修复**：
  - `extractBundle()` 同时抽出 `dump.zip` / `addons-*.tar.zst` / `pydeps-*.tar.zst` 三个组件（原先只抽 dump.zip）。
  - 新增**阶段 A0 部署组件**，严格位于数据库恢复之前（registry 加载时扫描 addons，代码不在的模块被静默跳过，只在渲染时才 500）。
  - `detectAddonsPrefix()` 按包内首项判定是否 `--strip-components`：备份用 `tar -C "$ADDONS" -cf - .` → `./` 前缀 → **不 strip**；若为 `addons/` 前缀则 strip 1。
  - 部署后 `chown -R <容器 uid>:<gid>`、补齐目录执行位（缺执行位会让 Odoo 静默跳过整个模块目录）。
  - 校验模块数：**为 0 判失败**并中止，绝不带着空 addons 继续做数据库恢复。
  - zstd 缺失、解压失败、包不存在 → 明确报错，不静默跳过。
- **真机验证**：真实 45 MB addons 包上传后部署 → 23 个模块、`website_clarity` 就位、`clarity_project_id` 定义存在；重启后 `/`=200(68456) `/shop`=200(292458) `/web/login`=200(39224)，日志无 error。

### 恢复后数据库签名密钥隔离（用户裁决 2026-11-09）
- **问题**：备份包把来源库的 `database.secret` 一并带到目标库，恢复后两套环境共用同一签名密钥（用于 CSRF token、Portal 访问令牌、退订链接、附件签名）。Odoo 的 `neutralize.sql` **不会**重签它。
- **能力**：新增「恢复后重新生成数据库签名密钥」，**默认开启**，允许用户主动取消。
- **作用范围**：只改目标库那一个 `database.secret` 行；生产库不读不写，其已发出的链接照常有效。失效的仅是目标库中少量用旧密钥签发的令牌——这正是环境隔离的目的。
- **随机性**：用 PostgreSQL `gen_random_uuid()`（PG13+ 内建强随机），**不用**时间戳/`random()`/库名派生。
- **时机**：阶段 D 停机切换之后、阶段 E 最终验证之前（目标库已是正式库、站点对外开放前）。
- **失败处理**：`rc≠0`、`changed=f`、密钥为空、无 `database.secret` 行，一律判失败并抛出 → 走既有回滚，恢复结果如实反映，绝不静默显示成功。
- **不记录明文**：脚本只回报 `before_len`/`after_len`/`changed`；结果对象、状态文件、UI 均不含密钥。
- **未做**（按裁决）：不重生成 `database.uuid`、不改 1Panel Compose、不做其他环境中和。

### 数据库名自动化：源库名读包、目标库名自动发现（2026-11-09）
- **源库名不必手填**：备份包内 `MANIFEST.json` 本就记录了 `source.dbName`（实测该包为 `tg-odoo`）。新增 `lib/package-meta.js` 只读抽取该成员（加密包先解密），**未新增任何元数据格式**。
- **目标库名自动发现**：新增 `lib/dbname-autodiscover.js`，按 `server.dbName`（显式，最高优先）→ `dbfilter` → `db_name` → PostgreSQL 库列表（排除系统库与超级用户同名库，恰一个才采用）逐级解析。
- **概念严格分离**：`pgSuperUser`（实测该机为 `pgsql`）是 PostgreSQL 角色，不是数据库名，其同名库被排除；`dbfilter` 与 `db_name` 是两种配置，分别解析。
- **源/目标边界**：`sourceDbName` 只说明备份来自哪里、仅用于展示与同名提示；`targetDbName` 才决定覆盖哪个库。两者同名也**不会**用源库名去决定覆盖位置。
- **自动持久化**：`/discover` 与 `/precheck` 在自动识别成功且该服务器未手填库名时，把**目标**库名写回服务器配置；人工已填写的值绝不被覆盖；歧义（多候选）时 fail-closed 不写，并给出可操作提示。
- **预检展示**：`/precheck` 返回 `sourceDbName` / `targetDbName` / `conflict` / 原因；恢复页先展示「来源库 / 目标库」，目标库无法可靠确定时**不发起** `/restore`。token 仍只绑定服务器与包路径，库名不进绑定。

### 目标库名解析（真机缺陷修复，2026-11-09）
- **根因**：目标机 `odoo.conf` 的 `dbfilter` 被注释掉 → `parseDbFilter()` 返回空串；而 `discover()` **从不读取服务器配置里的 `dbName`**（该字段声明了却从未被使用）。于是恢复带着空库名进入执行阶段，报出无法定位的 `不安全的数据库名：（空值或过长）`。
- **修复**：
  - 新增 `resolveDbName({ configured, confText })`：**显式配置优先**，其次 `dbfilter`；两者都没有返回空串，**绝不猜测**要覆盖哪个库。
  - `discover()` 的 Docker/裸机两条路径都改走它。
  - 恢复入口新增 `requireTargetDbName()` 前置校验：库名为空时在解密/上传/动库**之前**就失败，错误明确指向「服务器页填写数据库名」并解释 `dbfilter` 缺失。
  - 服务器表单新增「数据库名」输入框（留空=从 dbfilter 解析）。
- **顺带修复配置丢失**：编辑服务器时 `nextServer` 改为先展开既有配置，避免「只想填库名」却把 `odooContainer`/`pgContainer`/`dataPath` 等未展示字段清空。

### 恢复健壮性（真机缺陷修复，2026-11-09）
- **空白目标机不再 `DUMP_FAIL`**：阶段 A「安全备份」原先无条件对目标库执行 `odoo db dump`，而全新服务器的库是空壳库（0 张表、无 `ir_module_module`），`dump_db_manifest` 必然 `UndefinedTable` 失败，导致整单恢复中止。
- **「缺 Odoo 系统表」不等于「库为空」**（边界修正）：安全备份现在区分四种情况，只在前两种跳过——
  1. 库不存在 → 跳过（`no_db`）；
  2. 库存在且 **0 张用户表** → 跳过（`empty_db`）；
  3. **库存在、有表、但没有 Odoo 系统表** → 这是真实数据，**绝不跳过**，改用 `pg_dump -Fc` 做逻辑备份（`format=pgdump`，无 filestore 语义）；
  4. 正常 Odoo 库 → `odoo db dump`（zip，含 filestore）。
  
  判定空库只认「用户表数量确实为 0」；探测失败（空值）绝不等于空库，会继续走备份让真实错误暴露。
- **不再吞掉 dump 的 stderr**：原实现 `2>/dev/null` 只留一个 `DUMP_FAIL`，无法诊断；现在把 stderr 落盘并在失败时回传尾部若干行。
- **恢复后自动切换站点域名**：备份来自生产库，`website.domain` / `web.base.url` 仍是 `www.toogel.cn`，原样恢复到另一台服务器会与生产抢同一域名。新增阶段 D2：把目标站点域名改为**设置页配置的「恢复目标域名」**（留空则自动用服务器名，仅当服务器名形如 `odoo.toogel.cn`）；同时改 `web.base.url` 并写入 `web.base.url.freeze=True`，随后重启容器使缓存失效。域名切换失败**不触发回滚**（数据已切换成功，域名可人工更正），只在结果与进度里明确报告。
- **设置页新增可编辑「恢复目标域名」**：留空 = 自动用服务器名；填写值必须是主机名（前端与 Host 双侧校验，非法值不落盘、不发送）。域名在恢复执行时由 Host 读取配置，**不从前端请求体注入**。对应路由 `GET/POST /odoo-backup/restore-domain`，写入 `restoreDomain`（volatile）。
- 新增 `lib/site-domain.js`：`isHostname` / `resolveTargetDomain`（显式 override 需通过主机名校验，防注入）/ `buildDomainPatchScript` / `parseDomainPatch`。

### 界面宿主迁移（Settings Host Migration）
- 注册宿主由 `plugins.bundle.config`（已安装插件里的配置卡片）改为 `settings.section`（DSH 原生设置页，`id: odoo-backup`、`order: 210`），并注册同 id 的 `settings.section.icon` 导航图标。
- 旧入口移除：`apply` 内不再出现 `plugins.bundle.config` 注册，避免同一功能两处入口。
- 页面内仍是原有三个 tab（服务器 / 备份 / 恢复）与全部既有能力：服务器增删改、SSH 指纹信任、连接测试、Passphrase Credentials、本地备份目录、备份与真实进度条、断点续传、取消任务、互斥锁、恢复预检与执行、最近备份回填。
- 后端零改动：`lib/service.js`、`lib/backup.js`、`lib/restore.js`、`lib/task-state.js`、`lib/server-lock.js`、`lib/crypto.js`、`lib/knownhosts.js` 与 `index.js` 全部路由未改。
- 接口依据（安装源码实证）：`settings.section` 为 list 型 root 作用域插槽，注册项 `{ id, order, label }`，组件收 `{ close }`；`slots.inject` 与 `register` 均返回 disposer，重挂前先 dispose 保证刷新不重复注册。
- 新增 `locale/*.json` 的 `settings.nav` 文案（zh: Odoo19 备份与恢复 / en: Odoo19 Backup & Restore）。

### 背景（真机缺陷）
用户从日志/JSON 复制路径时连引号一起粘贴（`"K:\Backup\odoo\...\odoo-backup-202609.tar"`），或误选分片工作目录中的**明文 `.tar`** 中间产物，恢复直接报 `备份包不存在："K:\..."`。根因：四处入口都只把输入原样传给 `stat()`，既不去引号，也没有把「最终加密产物」明确告知用户。

### 新增
- `lib/restore-path.js`：`normalizeRestorePath()` 纯函数——`trim` 首尾空白、**仅**移除一对完整匹配的英文双引号、Windows 场景把 `/` 统一为 `\`；单侧/不匹配引号一律保留，不猜路径。
- `lib/completed-package.js`：`resolveLastBackup()` 只读解析磁盘 `completed.json`，返回权威 `localPath`；必须同时满足 `completed===true`、路径以 `.tar.enc` 结尾、文件存在且非空、`detectFormat()` 确认加密，否则拒绝回填（**绝不回填分片目录中的明文 `.tar`**）。
- Host 路由 `GET /odoo-backup/last-backup`：只依据磁盘状态与服务端校验，不信任前端传入路径。
- 恢复页明确提示：正确格式 `.tar.enc`、不要选分片目录中间文件、执行前确认备份时间点与目标数据库；placeholder 改为真实 `.tar.enc` 示例。

### 变更
- 恢复入口统一规范化：`service.restore`、Agent 工具 `odoo_restore`、Host `/precheck` 与 `/restore`、Client 恢复按钮，全部复用同一规则（Client 侧内联同语义实现，因两侧模块作用域隔离）。
- `odoo_restore` 的 `confirmToken` 绑定值改为规范化后的路径，因此「引号版 precheck + 无引号版 restore」也能正确配对，而**换包仍被拒绝**。
- 备份成功后由 UI 调用 `/last-backup` 回填恢复输入框；仅在备份后端确认成功时调用，失败/取消分支不调用、不覆盖用户已填路径。
- 规范化之后仍执行原有存在性、格式与加密检查，顺序不变。

### 安全 / 保持不变
`requireTrusted`/`guardHostKey`/`pinnedFingerprint`（SSH 主机指纹）、R10 `encryptFile`/`decryptFile`、Passphrase Credentials、`confirmToken` 一次性+5 分钟+绑定目标、明文备份拒绝、`runRestore()` 状态机与 verify-then-switch 流程**全部未改**。路径规范化只改变字符串表示，不降低任何校验。

### 测试
**410 / 410**（基线 377 + 新增 33：`PATH-1..11` 规范化边界、`CP-1..9` completed.json 校验与拒绝回填、`FLOW-1..12` 四入口一致性与安全不变量、`FILL-1..3` 行为级回填）。`FILL-1` 经「临时移除回填 → 失败 → 恢复 → 通过」验证测试有效；全量套件无回归。

---

## [0.1.13] — 2026-11-09

**SCP 大文件分片、断点续传、统一任务状态、P0 服务器互斥、真实进度条。**

### 新增
- `lib/chunks.js`：分片计划（100 MiB 片、≥100 MiB 阈值）、Manifest、分片/全量 SHA-256 校验、组装顺序守卫。
- `lib/chunk-transfer.js`：远端 `split` → 逐片 SCP（复用 `buildScpArgs`）→ 临时片 → 大小+SHA 校验 → 原子 rename → 重验真实文件续传 → 组装 → 全量 SHA；全部通过后**才**走现有 `encryptFile`（R10 时机/格式/恢复入口不变）。
- `lib/chunk-control.js`：真实暂停/继续/重试/取消（终止 SCP 子进程、同 taskId 单活动执行者）。
- `lib/task-state.js`：`transfer-state.json` 唯一持久化状态源；六态生命周期；taskId/kind 隔离；原子写；`completed` 仅后端确认后置位。
- `lib/server-lock.js`：**P0 服务器级互斥**——同一服务器一个备份/恢复任务；原子获取；锁关联 taskId/kind/status；终态释放；重启遗留/损坏锁 fail-closed，未经确认不判空闲。UI 与 Agent 工具全部入口经过。
- `lib/backup-directory.js` + `backupDirectory` 配置：验证/创建/可写探测、fail-closed、旧任务绑定原目录。
- 前端：备份与恢复**真实进度条**、轮询 `/status`（磁盘状态、非 localStorage）、网络中断≠失败、终态停轮询、暂停冻结、互斥按钮禁用+原因、目录面板。
- `/status`、`/task-lock`、`/task-lock/confirm-stale`、`/backup-directory` 路由。

### 安全 / 保持不变
`guardHostKey`、`pinnedFingerprint`、`requireTrusted`、`buildScpArgs` 安全参数、R10 `encryptFile`/`decryptFile`、Passphrase Credentials、备份格式、`detectFormat()`、`runRestore()` 状态机、fail-closed 全部未改。不引入密码认证、不 `accept-new`。SHA-256 只验证完整性，不证明 Manifest 来源真实性。

### 测试
**364 / 364**（70+ 条 v0.1.13 新用例覆盖规格 37 项矩阵）。真机验收（≥500 MB、人为中断、DSH 重启、已校验片不重复下载、恢复入口）单独记录，**不以单测通过冒充验收通过**。

### 规格与源码的最小调整（记录原因，以保护数据安全为前提）
1. `completed` 以 `result.ok === true` 作为后端确认；分片/加密证据由 chunk-transfer 写入后再收紧，不伪造 integrity 标记。
2. `chunk-transfer` **不**自行写 `transfer-state.json`；状态返回给 `service.progressReporter` 统一写盘（避免两套状态源互相矛盾）。
3. 失败时**保留**远端 tar/分片供续传（旧代码会删除），符合 §13。
4. `backupDirectory` 标记 `.volatile()`，复用既有 `settings.update` 机制持久化（与 `servers` 相同）。

---

## [0.1.12] — 2026-11-07

**scp 支持 sshConfigAlias，传输进度真实可见。**

### 问题
真机备份 `toogel`（靠 `sshConfigAlias: toogel-vault` 认证）SSH 命令能连上，但 scp 阶段 `Permission denied (publickey,password)`——`scpDownload`/`scpUpload` 只用 `keyPath`，而 `buildSshArgs` 早已支持别名。另外 563.8MB 传输期间进度卡在 `transferring 60%` 约 24 分钟。

### 新增 / 修复
- `lib/ssh.js`：`buildScpArgs(server, {direction, remotePath, localPath})`——别名机型用 `<alias>:<path>`，由 `~/.ssh/config` 提供 HostName/User/IdentityFile；`BatchMode=yes` 与 `StrictHostKeyChecking=yes` 始终保留。`parseScpProgress()`、`computeTransferPercent(localBytes, expectedBytes)`。
- `backup.js` / `restore.js`：两处 scp 都改用 `buildScpArgs`，不再手工拼 `user@host`。
- `backup.js` 的 `scpDownload`：进度以**轮询本地文件大小**对比远端 `outerSize` 为准（OpenSSH 的 `%` 进度条只在 tty 输出，我们 spawn 用 pipe 时静默）；百分比映射到 transferring 阶段 60–80%，显示「正在下载备份单元 N%」；成功/失败/超时均清理定时器。

### 安全
- 不引入密码认证、不 `accept-new`；`guardHostKey`、fail-closed、R10、加密、恢复状态机全部未改。别名信任仍由用户自己的 `~/.ssh/config` 承担。
- 新增 12 条测试（SCP-1..12）；全套 **293 / 293**。

---

## [0.1.11] — 2026-11-07

**备份加密口令迁移到 DSH 官方 Credentials 服务。**

### 问题
「开始备份」被拒「未配置加密口令…请先在插件设置页填写」——但该入口**不存在**：自定义卡片没有口令输入框，原生设置页只渲染 `.volatile()` 字段（仅 `servers`），口令无处可填。

### 新增
- `lib/service.js`：`requirePassphrase()` 每次执行时从注入的 `credentials` 服务解析 `ODOO_BACKUP_PASSPHRASE`（不缓存）；备份与恢复共用；调用方 `opts.passphrase` 不再静默覆盖统一凭证；遗留 `config.passphrase` 值被忽略。
- `index.js`：`POST /passphrase-status`（只回 `{configured, source}`，绝不回值）、`POST /set-passphrase`（空值拒绝、响应不回显）、`POST /unset-passphrase`（删除后重读状态）；注入扩展为 `['webServer','settings','credentials']`。
- `client.js`：备份 Tab 口令区块（状态行 + `type="password"` 输入 + 保存/更新/清除），`useEffect` 加载状态；**成功后才清空输入**，失败保留并报错；恢复 Tab 显示共用状态；离线保管警告（口令丢失则历史备份无法解密）。

### 安全
- 口令不进 `cordis.patch.yml`、不出现在 `/servers`、状态响应或日志（CRED-8/13/14 断言）。DSH Credentials 存储为 `$DSH_HOME/.credentials.yaml`（0600/0700、所有者校验）——明确接受为「权限保护的明文存储」，**不是加密保险库**。
- R10 强制加密、加密格式、恢复状态机、`guardHostKey`、`volatile` 机制不变。指纹闸门仍在任何远端访问前拒绝；口令检查现在最先执行（不触达任何远端）。
- 新增 14 条测试（CRED-1..14）；全套 **278 / 278**。

---

## [0.1.10] — 2026-11-07

**本机私钥路径改为文件浏览器选择，不再需要自己输入路径。**

### 变更
- 信任面板的「本机私钥路径」手输框改为**「选择私钥文件」**按钮 + 隐藏 `<input type="file">`。
- 选中后用桌面端官方桥 `globalThis.__DSH_HOST_PATHS__.pathFor(file)`（Electron `webUtils.getPathForFile`）取得**真实绝对路径**，回写面板 `keyPath` 状态；路径显示在**只读**框里。
- 保留**「手动输入路径」**降级入口：非桌面/浏览器环境拿不到真实路径时给出明确内联提示。
- 隐藏 input 用 `data-trust-file-input="<服务器名>"` 精确归属，多台服务器同时展开不会点错。

### 安全
- **只取路径**：私钥文件绝不读取、绝不上传、绝不进入任何请求体——无 `FileReader`、无 `readAsText`、无文件对象入 body（`PICK-3` 断言）。
- `guardHostKey` 三放行、fail-closed、`requireTrusted`、`/trust-host`、`/client-pubkey`（只读 `keyPath + '.pub'`）、`.volatile()` 机制**全部未改**。
- `PICK-1..6` 回归测试；全套 **265 / 265**。

---

## [0.1.9] — 2026-11-07

**信任面板内自助填写 keyPath** —— 修掉「以后每台新主机都会卡住」的引导断点。

### 问题
新主机 `new.toogel.cn` / `154.21.201.22` 上，信任面板的「读取本机公钥」报「未配置 keyPath…请先填写私钥路径」，
但**面板里没有 keyPath 输入框**——用户得关掉面板、点「编辑」、在别处填私钥路径、再重新打开。每台新主机都会重演。

### 修复
- `TrustHostPanel` 内联新增「本机私钥路径」输入框，打开面板时自动带入该服务器已有的 `keyPath`。
- `doLoadPubkey` 改用面板里的 `keyPath`；为空时给出**面板内**引导（指向上方输入框），不再发注定失败的 API 请求。
- 面板文案明确区分两个方向相反的公钥：扫描值是**服务器主机公钥**（服务器证明自己是谁），
  发给所有者的是**本插件客户端公钥**（我们证明自己持有私钥），不再混为一谈。

### 安全
- `guardHostKey` 三放行、fail-closed、`requireTrusted`、`/trust-host`、`/client-pubkey`、`volatile` 机制**一行未改**。
- `/client-pubkey` 仍只读 `keyPath + '.pub'`；私钥绝不读取、返回或记录。
- `UI-8..12` 回归测试（含「安全逻辑未改动」断言）；全套 **258 / 258**。

### 验证
- 全套 258/258；语法干净；`RELEASE_BUILD=PASS`；产出 `dsh-odoo19-backup-0.1.9.tgz`。

---

## [0.1.8] — 2026-11-07

**SSH 主机安全接入体验完善** —— 首次主机信任与公钥认证在界面内成为两套清晰分离、可自助完成的流程。

### 新增
- `lib/trust.js`：`normalizeFp`、`verifyFingerprint`（SHA256 + 公钥类型双重比对）、`confirmTrust`（重新核对 host/port/user 与扫描时一致、拒绝复制扫描值自证）、`applyTrust`（**只**写 `pinnedFingerprint`）、`isTrustValid`（信任不迁移到变更后的目标）、`validatePublicKey`、`publicKeyPathOf`（只构造 `.pub` 路径）、`fingerprintCommand`，以及**幂等**的 `authorizedKeysCommand`（不覆盖、去重、chmod 700/600、执行后自查）。
- Host 路由：`POST /client-pubkey`（只从 `keyPath + '.pub'` 读公钥，**绝不读取/返回/记录私钥**）、`POST /trust-host`（重新扫描 → 身份重核 → 指纹/类型比对 → 只更新 `pinnedFingerprint`）、`/servers` 增量返回信任字段。
- Client `TrustHostPanel`：每台服务器「信任主机 / 编辑 / 重新扫描」按钮，分离显示**主机身份**与**登录认证**状态，给出本机公钥、幂等安装命令、`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`、所有者回传指纹输入框，且仅回传值与扫描值一致时才启用确认。

### 修复
- 删除误导性的 `action=pin` 指引：`pin` 只写 `known_hosts`，从不写 `pinnedFingerprint`，照做永远无法建立信任。拒绝文案现明确区分主机身份核验与登录认证。
- `classifySshError` 对认证失败 / 主机密钥失败 / 超时 / 拒绝连接分别给出提示。

### 安全
- 主机指纹核验与客户端公钥认证保持**两套独立机制**；不自动信任、不以 `known_hosts` 为信任依据、任何 API 响应与日志都不含私钥。
- `guardHostKey` 三条放行路径、fail-closed、`requireTrusted`、`volatile` 配置机制**均未改动**。
- 新增 27 条测试（TRUST-1..14、API-1..6、UI-1..7）；全套 **253 / 253**。
- `/pin` 路由保留兼容旧 Agent 调用，但不再从界面暴露。

### 真机验证
- 正确指纹 + 正确公钥 → `/test` 200 `ok=true`；错误指纹 → 400「主机密钥与固化值不一致，可能被中间人攻击」；错误/未授权公钥 → `Permission denied` / `Identity file not accessible`（认证错误，非指纹错误）；既有 `toogel`（sshConfigAlias）仍 200 `ok=true`。

---

## [0.1.7] — 2026-11-06

**首个公开 GitHub 版本。全量小写，可直接从 GitHub 安装。**

### 新增
- 公开仓库 `SamHo7524/dsh-odoo19-backup`，tag / Release `v0.1.7`，发布包 `dsh-odoo19-backup-0.1.7.tgz`（SHA256 `5adf7093929642aa3d129e99a9f1438503dee0e55ba0ace37d86bf5445dd2b97`），已验证匿名下载且哈希一致。
- 中英文 `README.md` / `README.zh-CN.md` 与 `CHANGELOG.md` / `CHANGELOG.zh-CN.md`。
- `LOWER-1..7` 回归测试：全库大写标识扫描 + 包名 / patch / client / locale / 构建脚本名称一致性。

### 变更
- 包名 `@local/DSH-ODOO19-Backup` → **`@local/dsh-odoo19-backup`**；locale 标题、界面标题、console 前缀、tgz 名、patch name、契约测试断言全部小写。
- profile 安装从 `link:` 切换为 **`github:SamHo7524/dsh-odoo19-backup#v0.1.7`**；重启后实测 `list_bundles` 为 `enabled=true, installed=true`、`list_plugins` 为 `fiberPhase: active`。
- `manual-release-build.mjs` 与发布校验脚本对齐到 `0.1.7`（见「修复」）。

### 修复
- **批量替换误伤**：PowerShell 数组展开导致 3 个文件发生 `d→s` 字符级误替换（`node:`→`nose:`、`mkdir`→`mksir` 等）。重写 `manual-release-build.mjs`，精确修复 `manual-release-verify.mjs` 与历史方案文档；语法检查 + 全套测试确认无损。
- **GitHub 安装三阻塞**：移除 `~/.gitconfig` 中失效的全局代理 `127.0.0.1:7890`（端口无服务，已备份）；用 `cmd /c rmdir` 删除 `node_modules/@local/` 下 3 个残留 junction（只删链接，工作区源码完好）；5 秒 github-spec 超时抖动通过重试解决；运行中 Loader 旧路径缓存通过**完全重启 DSH** 清除。

### 验证
- 226 / 226 单测通过、0 失败；语法检查干净；`RELEASE_BUILD=PASS`。
- 重启后运行中 Host：`/servers` 200（`toogel` 配置保留）、`/fingerprint` 200（真实指纹 `ssh-ed25519 SHA256:oSJdaZy…`）、`/test` 200（Ubuntu 24.04.5 LTS / Docker 29.8.2）。

---

## [0.1.6] — 2026-11-06

**指纹闸门死路与表单字段脱节。**

### 新增
- `service.fingerprint(name)` / `service.pin(name, fingerprint)` 接线到既有 `lib/knownhosts.js` 的 `scanHostKey` / `pinHostKey`（deps 注入；只读扫描不经过 `requireTrusted`）。
- `odoo_backup` 工具新增 `fingerprint` / `pin` 两个 action（含 `fingerprint` 参数）。
- Host 路由 `POST /fingerprint`、`POST /pin`（缺参数 400、不误触 service）。
- 设置表单补 `sshConfigAlias` / `pinnedFingerprint` 字段并随服务器保存；服务器行新增「扫描指纹」按钮，**只显示不自动固化**（人工核对是安全前提）。

### 修复
- `guardHostKey` 的拒绝文案指向**不存在**的 `action=fingerprint` / `action=pin`；改为给出两条真实可行路径：填 `sshConfigAlias`，或扫描 → 人工核对 → pin → 填入 `pinnedFingerprint`。**fail-closed 语义不变**。
- 按 `docs/superpowers/plans/2026-11-06-fingerprint-flow.md` 五任务方案逐任务 TDD 执行。

### 验证
- 219 / 219 测试；重启后 `/fingerprint` 路由生效。

---

## [0.1.5] — 2026-11-06

**`settings.update` 的 volatile 写入门禁。**

### 新增
- `unwrapVolatile()` 解包 `{ get(): T }` 活引用；`createService` 通过 getter 读 `servers`，`settings.update` 落盘后运行中立即生效、无需重启。

### 修复
- 运行中 Host 实测 `400 {"ok":false,"error":"Plugin entry \"odoo-backup\" has no volatile fields"}`。根因：`dsh-settings` `write()` 只放行 `volatile` 节点下的路径（`volatileForm(schema)` 为空即抛错）。为 `servers` 字段加 **`.volatile()`**（schemastery ≥ 3.18.3，对齐 `dsh-connect-workbuddy` 的 `asVolatile()` 模式）。
- 路由注入改为 `ctx.inject(['webServer','settings'], …)` 直接取官方 settings 服务；handler 不再手工赋值 `config.servers`（会破坏活引用）。
- `SCHEMA-1..3` + `HANDLER-2` 回归测试。

### 验证
- 202 / 202 测试；重启后 `POST /save-servers` 返回 200、`/servers` 反映已保存服务器。

---

## [0.1.4] — 2026-11-06

**可靠的写配置通道。**

### 新增
- Host 路由 `POST /save-servers` → `ctx.settings.update('odoo-backup', { servers })`，含数组 / 非空 `name` 校验，保留同源守卫（跨站仍 403）。
- `HOST-1..3`、`CLIENT-1..2`、`HANDLER-1..5` 回归测试。

### 变更
- 前端 `saveServers` 优先调 Host 路由，`configForms` 降为兜底；`scope` 缺失不再直接静默 return，而是显示可见的 `保存失败：…`。

### 修复
- 保存原先唯一押在前端 `configForms` 的 namespace 猜测上，猜不中则 scope 永远绑不上、保存无声失败。

---

## [0.1.3] — 2026-11-06

**Electron 不实现 `window.prompt`。**

### 新增
- 「添加服务器」内联表单（名称 / 主机 / 用户名 / 私钥 + 保存 / 取消），含必填与重名校验。
- 「恢复」内联路径输入框（替代 `prompt` + `confirm`；更严格的一次性 `confirmToken` 仍是确认闸门）。
- `ctx.inject(['configForms'], …)` 等待者：服务晚到仍能绑 scope并重挂卡片 —— 卡片注册**绝不**被它 gate。
- `ADD-1..3`、`SCOPE-1..2`、`FORM-1..4` 回归测试。

### 修复
- **代码层移除全部 `window.prompt` / `confirm` / `alert` 调用**。Electron 不实现 JS 对话框（调用恒返回 `null`），导致「添加服务器」`if (!name) return` 静默无反应。现在零调用，仅注释说明原因。

### 验证
- 189 / 189 测试。

---

## [0.1.2] — 2026-11-06

**React `useSyncExternalStore` 崩溃。**

### 修复
- `scope` 缺席时 `getSnapshot` 返回字面量 `{}`，违反 React 稳定引用硬要求 → 抛 `The result of getSnapshot should be cached to avoid an infinite loop` → 组件崩溃被错误边界吞掉 → **配置区整块空白（连「未就绪」提示都没有）**。
- 引入模块级 `EMPTY_SNAPSHOT = Object.freeze({})` 与 `NOOP_UNSUB`；卡片注册**前置**到所有配置服务交互之前，整段绑定包进 `try/catch`，任何服务异常只降级为可见提示。
- `STORE-1..2`、`REG-6..8` 回归测试。

### 验证
- 184 / 184 测试；真机上配置卡片重新出现。

---

## [0.1.1] — 2026-11-06

**配置卡片消失。**

### 修复
- 卡片注册被包进 `ctx.inject(['configForms'], …)`；服务缺席时子 inject fiber 回调永不执行、整卡静默消失。注册移出、`ctx.get('configForms')` 软取（缺席返回 undefined、不阻塞）、namespace 由 `describe()` / `whileServed()` 按运行时动态确认（不再硬编码 `odoo-backup`）、增加可见「配置服务未就绪」提示 + 5 秒点名 `configForms` 的诊断告警。
- 快照读取修正为 `snapshot.value.servers`（`ConfigFormController.getSnapshot()` 真实形状）。
- manifest `dsh.client.inject` 依赖逐项核实，移除无关的 `@deepseek-ai/dsh-client-ui-conversation`。
- `REG-1..5` 回归测试（RED 10 失败 / GREEN 20 通过 / 回退复现失败 / 恢复复现通过）。

### 验证
- 178 / 178 测试；`RELEASE_BUILD=PASS`。

---

## [0.1.0] — 2026-11-05

**内部首版**（大写包名 `@local/DSH-ODOO19-Backup`）。

- 完整插件：Host `index.js` + `lib/`（ssh、knownhosts、discover、backup、restore、verify、crypto、dbguard、service、tools、tokens），Client `client.js` 设置界面，`odoo_backup` / `odoo_restore` Agent 工具与 `confirmToken` 闸门。
- R1 恢复状态机、V1–V7 验证、备份强制加密（fail-closed，不生成明文包）、UI 路由同源守卫。
- 156 / 156 测试；独立源码快照 + SHA256 + 安装包（`DSH-ODOO19-Backup-0.1.0.tgz`），`private: true`，无 git / 不公开发布。
- staging 实测：SSH、指纹闸门、discover、包完整性、加密往返、沙箱临时库恢复、V1–V7、confirmToken 全生命周期。**未执行**：真实 R1 停机切换、浏览器视觉确认、生产部署。

---

## 跨版本备注

- **方法论教训**：前五轮反复猜 `configForms` 的 namespace；直到对运行中 Host **直接发 HTTP 请求**拿到真实报错（`400 has no volatile fields`）才定位。React / `prompt` / `scope` 的单测 mock 三次掩盖了平台真实行为。
- **平台事实**：Electron 无 `window.prompt`；React `useSyncExternalStore.getSnapshot` 必须返回稳定引用；DSH `settings.update` 只写 `volatile` 字段；Host 半侧改动必须完全重启 DSH。
- **生产**：所有版本全程只读。U1（真实 R1 切换）、U2（agent 浏览器点击验证）、U3（生产部署）仍未执行 / 未授权。
