# Changelog

[中文更新日志](./CHANGELOG.zh-CN.md) · [README](./README.md) · [中文 README](./README.zh-CN.md)

All notable changes to `dsh-odoo19-backup` are documented here. Versions `0.1.0`–`0.1.6` were internal snapshots (uppercase package name `@local/DSH-ODOO19-Backup`); `0.1.7` is the first public GitHub release with the fully lowercased name.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Dates are in Asia/Shanghai (UTC+8).

## [0.7.2] — 2026-12-29

**Fix (three real issues found in the settings UI): auto-fill preview counts, sensitive-file leakage through directory-type extra paths, and the missing master-key entry that blocked the three-channel artifacts.**

### Fixed

- **Auto-fill preview always showed "0 added / 0 removed":** `client.js` read `plan.added` / `plan.removed`, but `planAutoFill()` returns those lists under `plan.diff.added` / `plan.diff.removed`. The preview now uses a single `planDiff()` helper for both the summary and the item list, so the six actionable paths are actually shown instead of an empty plan.
- **Sensitive files leaking through directory-type `extraPaths`:** `.env` / private keys were correctly rejected as standalone candidates, but adding their parent directory (e.g. `/root/.hermes/profiles/cs-main`) caused `tar -C <dir> .` to pack every file inside, bypassing the `secrets_bundle` boundary. The remote extra-path pack script now **unconditionally** excludes `.env`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, `shadow` and `passwd` at any depth, independent of caller-supplied `exclude` patterns. Shared basename rules are exported for JS-side use. Verified on real Linux (Ubuntu 24.04 / GNU tar 1.35) and Git Bash: nested `.env`, keys and certs are excluded while normal files and user exclusions remain intact.
- **Master key for `secrets_bundle` had no entry point:** `prepareThreeChannels` could never run from the UI because it requires `masterKey` and no input existed. The master key is now stored in **DSH Credentials** under `ODOO_BACKUP_SECRETS_MASTER_KEY` (separate from the backup passphrase, never written into plugin config or echoed back), with `/secrets-master-key-status`, `/set-secrets-master-key`, `/unset-secrets-master-key` routes, a password-field card in the settings page, and automatic resolution in `service.prepareThreeChannels` (explicit tool parameter still takes precedence).

### Verification

- `test/v072-extras-sensitive-exclude.test.js` (V072-1..3) and `test/v072-ui-masterkey.test.js` (V072-UI1..3, V072-MK1..4) added; V072-UI3 extracts `planDiff` verbatim from `client.js` and runs it against real `planAutoFill` output.
- Full suite: 1436 pass, 0 fail, 2 skip.

## [0.7.1] — 2026-12-28
## [0.7.1] — 2026-12-28

**Fix (complete the three-channel execution chain): v0.7.0 shipped the channel model and preflight wiring but no way to actually produce the channel artifacts, so `E_SECRETS_BUNDLE_REQUIRED` / `E_SQLITE_SNAPSHOT_REQUIRED` pointed at a channel that could never be filled. v0.7.1 adds the remote retrieval chain, the entry points, and package distribution.**

### Added

- **`lib/three-channel-remote.js`** — the remote execution chain:
  - `snapshotSqliteRemote`: the remote host runs Python's SQLite Online Backup API to produce a consistent snapshot, which is then pulled back to the local staging directory; the activity database (`.db` / `.db-wal` / `.db-shm`) is never copied raw.
  - `fetchSecretsRemote`: sensitive files are returned base64-encoded **into memory only** and checked for path-set and order consistency; a mismatch fails the whole batch.
  - `downloadRemoteFile`: SCP download built on `buildScpArgs` (`ssh.js` does not export `scpDownload`).
  - `prepareThreeChannels` now walks this chain: snapshots are generated remotely and pulled back, sensitive files are encrypted in memory (plaintext never touches disk) and zeroed afterwards.
- **Package distribution** — `lib/backup.js` raises MANIFEST to `formatVersion 2.3` and registers the redacted `sqliteSnapshots` / `secretsBundle` entries; `service.backup` passes the verified channel manifest through. Older 2.2 packages remain readable.
- **Path semantics split** — `validateRemoteLogicalPath` (POSIX only, rejects drive letters / UNC / backslashes) and `validateLocalPath` (host-platform semantics) are now separate; `validateAbsPath` remains as the local alias, and `packSecretBuffer` encrypts an in-memory plaintext directly.
- **Entry points** — the discovery governance panel gains a "生成三通道受控产物" button plus an artifact list (channel / path / digest); `odoo_backup` gains a `prepareThreeChannels` action and `/three-channel/prepare` gains a confirm gate. Both require explicit `confirm=true`.

### Fixed

- **v0.7.0 dead end:** the two blocking preflight errors now point at a channel that can actually be filled, instead of at artifacts that could never be produced.
- **Cross-platform path validation:** remote logical paths and local landing paths are validated separately, so a Linux remote path and a Windows local path no longer share one rule.

### Verification

- `test/v071-three-channel-remote.test.js` (V071-1..10): path split, remote snapshot script direction, fetch path/order double-check, digest mismatch, round trip, injected exec/scp, entry points, MANIFEST 2.3 and zero hard-coded host or business names.
- Real Linux (Ubuntu 24.04 / Python 3.12.3): the generated remote scripts actually run — a WAL database under concurrent writes produced `integrity=ok`, 801/801 rows, mode `600`; sensitive-file fetch returned the expected base64 and digest.
- Full suite: 1426 pass, 0 fail, 2 skip.

## [0.7.0] — 2026-12-28

**Feature (complete restore path): three backup channels — `extra_paths`, `sqlite_snapshots`, `secrets_bundle` — with controlled, transactional restore. Discovery now distinguishes "cannot be added to extraPaths" from "not covered", so a required dependency is no longer a dead end.**

### Added

- **Channel model (`lib/discovery-model.js`):** every candidate carries a `channel` derived from generic evidence (`sqlite_db` → `sqlite_snapshots`; `sensitive_file` → `secrets_bundle`; otherwise `extra_paths`). No host or business name is hard-coded.
- **Coverage by verified artifacts (`lib/discovery-governance.js`):** `analyzeCoverage` accepts verified `sqliteSnapshots` (integrity check `ok` + strict SHA-256) and `secretsBundle` (encrypted + strict SHA-256) and marks those candidates `covered_full` with evidence. A candidate whose artifact summary is malformed stays fail-closed.
- **Actionable preflight errors (`lib/discovery-preflight.js`):** required `.env`-style files now raise `E_SECRETS_BUNDLE_REQUIRED` and required active SQLite databases raise `E_SQLITE_SNAPSHOT_REQUIRED` (instead of the misleading `E_REQUIRED_NOT_COVERED`); `requiredBlocking` stays `true`.
- **`lib/sqlite-snapshot.js`:** SQLite Online Backup API snapshots with strict path validation, `PRAGMA integrity_check`, SHA-256 verification, `0600` permissions and automatic cleanup of partial artifacts. Verified on real Linux (Ubuntu 24.04 / Python 3.12): a WAL database under concurrent writes produced `integrity=ok`, 501/501 rows and mode `600`.
- **`lib/secrets-bundle.js`:** controlled encrypted channel for sensitive configuration — HKDF-SHA256 key derivation, AES-256-GCM AEAD with the logical path bound as AAD (cross-path ciphertext swapping fails), permission bits preserved, manifests and logs contain no plaintext.
- **`lib/controlled-restore.js`:** transactional three-channel restore — role assertion (`role=restore`), explicit non-root `targetRoot`, path-escape rejection, preview → explicit confirmation, transaction journal (unfinished or corrupt blocks) and automatic rollback on failure.
- **Service wiring (`lib/service.js`, `index.js`):** the verified channel manifests are persisted per server and fed back into every preflight, so a completed backup turns the preflight green on evidence rather than by excluding candidates. New routes `/three-channel/prepare`, `/three-channel/restore-preview` and `/three-channel/restore-execute` expose the channel preparation and controlled restore.

### Fixed

- **SQLite snapshot direction:** the generated Python called `backup()` on the destination connection with a read-only source, which produced an empty snapshot or `attempt to write a readonly database`. The source connection now performs `backup(destination)`.
- **Cross-platform path validation:** `validateAbsPath` accepted POSIX-only absolute paths, which broke the Windows-hosted local restore endpoint; POSIX, drive-letter and UNC absolute paths are now accepted while relative paths, roots, `..` traversal and control characters are still rejected.

### Verification

- `test/v070-three-channel.test.js` (TC-1..11): channel classification, actionable preflight codes, evidence-based green preflight, malformed-summary fail-closed, snapshot parser fail-closed, real WAL snapshot, encrypted-channel zero-plaintext and AAD binding, transactional restore, all safety gates, rollback, and zero hard-coded host/business names.
- Full suite: 1415 pass, 0 fail, 2 skip.

## [0.6.5] — 2026-12-28

**Fix (discovery governance UI): accurate statistics — `autoFillableCount` and `blockedCount` are now derived from the real auto-fill plan and preflight result. Governance rules are unchanged.**

### Fixed

- **`autoFillableCount`:** previously `client.js` read `summary?.autoFillableCount ?? '—'`, but `summarizeState()` never computed that field, so the panel always showed `可写自动填充 — 项`. It now calls `planAutoFill()` and uses the actual `autoSelectedPaths.length` (current policy, preview-only; actual apply still requires two-step confirmation). This count is distinct from candidate count and from required-dependency gaps.
- **`blockedCount`:** `getDiscovery` / `listDiscovery` inject `preflight.summary.errors` into `summary.blockedCount`, and the panel displays `阻断 N 项` alongside the preflight status.
- **No governance relaxation:** `requiredBlocking` stays `true`; `.env` (`sensitive_file`) and active SQLite databases (`sqlite_online_backup_required`) remain rejected by auto-fill and remain required-blocking in preflight. Two new governance tasks (sensitive config channel and SQLite Online Backup API snapshot) are tracked separately.
- **Regression:** `test/discovery-summary.test.js` (SUM-1..5) verifies the counts come from the real plan and that safety rules are unchanged. Full suite: 1405 pass, 0 fail, 1 skip.

## [0.6.4] — 2026-12-28

**Feature (settings UI): the plugin settings page now displays the actual version in use.**

### Added

- **Version badge in settings page header:** `OdooBackupPanel` renders `dsh-odoo-backup v<version>` (monospace, `data-testid="plugin-version"`, `aria-label="插件版本"`). Initial value is the compile-time fallback `PKG_VERSION` kept in sync with `package.json`; on mount the page fetches the Host route `GET /odoo-backup/version` and updates to the version of the actually loaded package.
- **Host `/odoo-backup/version` route:** read-only, same-origin guarded; returns `{ ok: true, version }` where `version` comes from the loaded plugin's `package.json` (exported `PLUGIN_VERSION` read via `readFileSync(new URL('./package.json', import.meta.url))`), so the displayed version is the one actually running and cannot drift from the release.
- **Regression test:** `test/plugin-version.test.js` covers the Host route, the client version badge rendering, and `PKG_VERSION` staying in sync with `package.json`.

All 0.6.2 security hardening and the 0.6.3 `DiscoveryPanel` scope fix are unchanged.

## [0.6.3] — 2026-12-28

**Bug fix (settings UI): `DiscoveryPanel` scope repaired so the "额外路径发现与治理" panel expands without crashing the settings section.**

### Fixed

- **Settings page blank on "额外路径发现与治理":** in `client.js`, `function DiscoveryPanel({ server, onClose })` had been accidentally placed inside `TrustHostPanel`'s `<input type="file" onChange>` callback, between `if (!realPath) { ... return; }` and the subsequent `patch({ keyPath: realPath, ... })`. Clicking the governance button rendered `h(DiscoveryPanel, ...)` from `OdooBackupPanel` (`apply(ctx)` scope), throwing `ReferenceError: DiscoveryPanel is not defined` and crashing the `settings.section` slot (`slot.crashed`, `abdicated: true`), leaving the entire settings page blank. `node --check` could not catch it because the syntax was valid. Moved the 218-line `DiscoveryPanel` block verbatim out of the callback to `apply(ctx)` scope after `TrustHostPanel` closes and before `OdooNavIcon`, with no logic changes.
- **Regression coverage:** added `test/client-discovery-scope.test.js` with scope-depth assertions and real React 18 `renderToStaticMarkup` rendering of `settings.section`, `DiscoveryPanel` expansion and `TrustHostPanel`; RED before fix (4 failures, scope depth `disc=7 trust=4`), GREEN after fix (4/4). Full suite: 1396 pass, 0 fail, 1 skip.

All 0.6.2 security hardening (task-owned `.dsh-task-owner`, closed deletion scope, tar SHA-256 + member inventory, stdin integrity) is unchanged.

## [0.6.2] — 2026-12-26

**Security patch (fail-closed): plaintext cleanup is now bound to a verifiable task identity and a closed deletion scope. Real Linux Shell attack validation found four cross-task / arbitrary-directory deletion defects in the initial 0.6.2 cleanup guards; all four are fixed and re-verified. No production deployment was performed before this release.**

### Security

- **Task identity before deletion:** new remote backup tasks create a CSPRNG ownership token (`.dsh-task-owner`, `randomBytes(16)`) after the outer tar is built, so it never enters the user's backup archive. The token is persisted in `taskNonce` on the chunk manifest and reused on resume. Cleanup requires the token to be a regular (non-symlink) file whose contents match the caller's nonce, distinguishing the current task from another otherwise identical valid task.
- **Closed deletion scope:** removed `rm -rf "$W"` from both remote cleanup paths. The script verifies the authenticated tar's SHA-256, requires the tar name to be paired with the task workDir, compares the tar member list against the workDir top-level inventory (rejecting absolute paths, `..`, extra files, subdirectories, symlinks, hardlinks, FIFOs and devices), then deletes exact names with `rm -f "./$name"` and closes with `rmdir "$W"`.
- **stdin integrity and strict naming:** reject extra stdin lines (newline injection field shift), control characters in paths, and workDir names that do not match the producer's `odoo-backup-YYYYMMDD-HHMMSS` format. Both chunked and single-file paths share one `ownershipGuardLines()` source of truth.
- **Real Linux Shell acceptance:** WSL2 Ubuntu 24.04.5 LTS / dash, 37 scenarios (4 normal + 26 guard + 7 attack). Before hardening, all 7 attack cases deleted foreign files with `rc=0` and `===CLEANUP_OK===`; after hardening, 4/4 normal cleanups succeed, 33/33 rejections delete nothing, 135/135 protected sentinels remain intact, and no `/PWNED` marker is created. Full suite: 1392 pass, 0 fail, 1 skip.
- **Honest boundary:** POSIX shell cannot eliminate TOCTOU directory replacement by an attacker with equal write permission to the task parent; an ownership token alone cannot prove directory ownership against such an attacker. See `technical-review.md` and the DSH Resource Deletion Security Principle.

### Added

- Local plaintext cleanup (P1, AC-CLEAN-1..8) and chunk transfer retry with exponential backoff (P2, AC-RETRY-1..7), configurable through `chunkRetryMaxAttempts` / `chunkRetryBaseDelayMs` / `chunkRetryMaxDelayMs` with backward-compatible defaults (`maxAttempts=1`, zero delay).
- `verifyEncryptedPackage` fail-closed check before any plaintext removal; cleanup results are reported in `runBackup`'s `cleanup` and `remoteCleanup` fields without masking a successful encrypted backup.

## [0.6.1] — 2026-12-24

**Security patch (fail-closed): automatic remote restore of extra paths, announced in 0.6.0, is withdrawn. Backup of extra paths and core database/filestore/addons/config restore are unchanged.**

### Security

- **Remote extras restore disabled:** a standard installation has no target-host execution endpoint whose real host identity, approved target mapping and local staging scope can be trusted. Requests carrying `extrasRestore` are rejected with `E_EXTRAS_REMOTE_UNSUPPORTED` before core restore or target writes. The old request fields remain accepted only so they can be explicitly refused, never treated as authorization. Extra paths found by restore precheck are informational only and must be recovered manually as described in the README.
- **Restore UI:** the extra-path restore control is disabled and labelled unavailable in 0.6.1; precheck text no longer invites users to enable it. The recovery page continues to restore the core database package normally when `extrasRestore` is omitted.
- **Defense in depth in the local executor:** server identity must be verified from strong evidence; cross-UUID restores require explicit per-entry target mapping; the confirmed MANIFEST is bound to the archive actually opened; archive entries, links, types and sizes are validated before writing; staging is restricted to owned paths; interruption recovery uses strict journal schemas and idempotent state transitions. These controls protect the local transaction engine and do not make remote extras restore available.
- **Documentation corrected:** README and README.zh-CN.md no longer describe the 0.6.0 opt-in remote restore as usable. Earlier 0.6.0 changelog entries remain as history and are superseded by this release.

## [0.6.0] — 2026-12-24

**Theme: discovery is evidence, not permission — scan and preview are read-only; only an explicit human-confirmed apply writes official `extraPaths` or restores extras.**

### Added

- Discovery governance (`lib/discovery-model.js`, `lib/discovery-adapters.js`, `lib/discovery/collectors.js`, `lib/discovery-governance.js`, `lib/discovery-store.js`, `lib/discovery-preflight.js`): read-only scans collect Docker mounts, addons roots, configuration references and known software roots; candidates carry path, source, evidence, existence/readability, size, coverage, coverage evidence, duplicate relation, risk and recommendation.
- Relevance filtering for discovery scope is derived generically from addon source URLs, service units, configuration references and Odoo/PostgreSQL container evidence; Odoo container paths (for example `/mnt/extra-addons/...`) are mapped to their host mount sources before coverage analysis, so container aliases are not misreported as missing.
- Candidate states distinguish covered / uncovered / partial / duplicate / missing / permission-denied / unknown / risky. `scanExternalDeps` coverage is reconciled with discovered candidates; paths that cannot be proven covered stay `unknown` or `partial`, and scan failure never marks anything covered.
- Human governance actions: `add` / `edit` / `remove` / `exclude` / `unexclude` / `restore-auto`, with audit records. Manual edits are protected from automatic overwrite. Discovery state is stored locally under the backup state directory, never in production config by scanning alone.
- Server `discoveryPolicy` (`autoFill`, `maxAutoExtras`, `maxBytes`, `allowedDataTypes`, `requiredBlocking`, `allowRebuildable`, `optionalWarn`, `rebuildableWarn`, `includeLegacyManual`) is supported without hardcoding a particular server, host or IP.
- `applyDiscoveryAutoFill`: blocks on required uncovered/unknown/risky/missing candidates; **previews by default**; writes official `extraPaths` only with `confirm: true` **and** `applyToServer: true`, then re-reads the server config and verifies persistence.
- Opt-in extra-path restore (v0.6.0): restore precheck reports `extrasInPackage` and `manifestDiscovery`; the Restore tab has an unchecked-by-default **Restore extra paths from package** option and optional `targetRoot` mapping. With `extrasRestore` + `confirm: true`, extras are restored transactionally into per-entry staging directories; a pre-existing non-empty target is refused, never overwritten. Without the option, behavior stays DB / filestore / addons / conf only.
- Host routes: `/discovery/state|list|status`, `/discovery/preflight`, `/discovery/audit`, `/discovery/scan`, `/discovery/action|governance`, `/discovery/apply`; Agent tools `scanDiscovery`, `listDiscovery`, `preflightDiscovery`, `governanceAction`, `applyDiscoveryAutoFill`; native settings UI `DiscoveryPanel`.

### Changed

- `odoo_restore` accepts optional `extrasRestore` only for confirmed restore actions; restore precheck remains one-time-token bound and keeps old package format readable.
- Discovery scanning and candidate listing never write formal `extraPaths`; all writes are explicit and audited.

### Verification

- Full `node --test "test/**/*.test.js"`: 1260 tests, 1260 pass, 0 fail. `node --test "test/v060-*.test.js"`: 77 tests, 77 pass. `node --check` clean on changed modules; authoritative production hosts and files were read-only throughout.
- `node --check` clean; authoritative production files were read-only throughout.

## [0.5.0] — 2026-12-22

**Theme: a default backup directory is platform data, not a hardcoded drive letter.**

### Added

- `lib/backup-directory.js`: `defaultBackupDirectory()` resolves a user-home-based `DSH-Odoo-Backups` directory; `resolveBackupDirectory(config)` applies `backupDirectory || localBackupDir || default` consistently; `validateDirectory` checks existence/creation on both Linux and Windows.
- Preflight validation of the backup directory and write access before SSH/remote work; clear error reporting for invalid paths.

### Changed

- Removed hardcoded `K:/Backup/odoo` defaults from schema/service paths; `backupDirectory` and `localBackupDir` now default to empty and fall back to the platform-independent default unless explicitly configured.
- A local config containing only `localBackupDir` is honored; the obsolete `backupDirectory` override can no longer silently replace it.
- Backup state/task/lock paths resolve through `resolveBackupDirectory`; `resolveLastBackup` and directory precheck use the same resolver.

### Verification

- v0.5.0 directory/precheck/no-hardcoded-dir suites pass; 1183 tests at release.

## [0.4.0] — 2026-11-26

**Theme: a backup source and a restore target must never share a screen — hiding a button in the GUI is not a safety boundary, asserting the server's role at the service layer is.**

### Added

- Servers now carry an explicit `role`: `backup` (备份服务器, the default) or `restore` (恢复目标). The two are **mutually exclusive** — there is no `both`. A server can only be one or the other, so the production backup source can never appear in the restore list.
- `lib/server-role.js`: `normalizeServerRole` (strict validation at config-write time; illegal values are rejected and reported with the offending value), `roleOf` (runtime judgment — only an exact `'restore'` counts as a restore target, everything else falls back to `backup`; pure, never mutates or persists config), `canBackup`/`canRestore`, `assertBackupServer`/`assertRestoreTarget`, and `partitionServers`.
- Service-layer role assertions at every destructive entry point — `backup`, `inspectRestore`, `restore`, `neutralizeStatus`, `applyNeutralize` (including the `keep` early-return path). Assertions run **after the local server config is read and before any side effect**: on failure, zero calls to credentials, host-key guard, discover, execRemote, scp, stat, format detection or package-meta reads, and no token is issued. `requireTrusted` itself is unchanged — it is shared by read-only operations.
- GUI: a role badge per server, a role selector on the server form (switching to `restore` requires typing the server name to confirm), the backup page lists only backup sources, the restore page and the neutralize card list only restore targets, with explanatory empty states.

### Changed

- **Existing configs are migrated by default to `backup`**: old servers without a `role` keep backing up normally. Only a server explicitly set to `restore` can be restored to, so a typo or wrong-case value can never put the production server into the restore list.
- `applyNeutralize(keep)` is tightened: it now resolves the server first and refuses a `role: backup` server (and a nonexistent server name), where it previously returned `ok:true` for any name it was handed.
- Restoring from the GUI: the "last backup" path is now filled into all restore targets rather than into the backup source's name (the backup source no longer appears on the restore page, so the old key was dead).

### Verification

- 1166 / 1166 unit tests pass (119 files).
- New: `server-role.test.js` (SR-1~SR-13), `server-role-config.test.js`, `server-role-gate.test.js` (GATE-1~9: nine dependency counters all zero on rejection), `server-role-tool.test.js` (TOOL-1~3: restore tool rejects a backup source and issues no token), `client-role-ui.test.js` (CRUI-1~8), `server-role-render.test.js` (RR-1~4, react-dom real render when resolvable).
- **Mutation 4/4 KILLED**: flip `roleOf`'s default to `restore`, move the restore assertion after `requireTrusted`, delete the `inspectRestore` assertion, revert the restore page to the unfiltered `servers.map` — all four are caught.
- Production audited read-only throughout: no restore/old DBs, 169 installed modules, web 200, WAF unchanged (`off`).

### Lesson

"Write a filter in the page" and "the page no longer shows the production server" are different claims. Source grep proves the first; only a real render (or a service-layer assertion that holds without the GUI) proves the second. Assertions belong at the entry point that can do damage, not in the view that merely displays it.

## [0.3.2] — 2026-11-25

**Theme: the parser disagreed with the collector about what "success" looked like, because of a character nobody prints on purpose.**

### Fixed

`parseDepsLockResult` read remote output with `split('\n')` and matched marker lines with `(.*)$`. JavaScript's `.` does not match `\r` — it is a line terminator — so a single `DLOCK_RC=0\r\n` never matched. The metadata lines still parsed (`split('\t')` plus `parseInt` happily eats `34\r`), which produced the worst possible shape of failure:

- the lock file **was** generated, hashed, and reported;
- the parser still returned `ok: false, reason: '远端依赖快照脚本没有输出 DLOCK_RC，未拿到结果（可能被杀或被截断）'`.

A successful snapshot was reported as **no result at all**, with a reason pointing at a killed process — i.e. it pointed the investigation at the wrong subject entirely.

Found by re-reading the same remote output back through the release build: `parseDepsLockResult(crlf)` → `ok:false`, `parseDepsLockResult(lf)` → `ok:true`, same bytes otherwise.

All remote-text parsing in this module now goes through one `normalizeLines()` that folds `\r\n` and lone `\r` to `\n` before splitting. `parseLockFile` already did this; the marker and entry loops had simply been missed.

### Verification

- 1129 / 1129 unit tests pass (113 files, 98 s).
- New: `DL-P11` (CRLF must parse identically to LF), `DL-P12` (a `rc=96` failure must stay a failure under CRLF, and `venvPath` must not keep a trailing `\r`), `DL-P13` (lone-`CR` output must still split into lines), `DL-P14` (two snapshots must not collapse into one line under any of LF / CRLF / lone CR).
- **Mutation 3/3 KILLED**: revert `readMarks` normalization, revert the entry-loop normalization, and narrow `normalizeLines` to `\r\n` only.
- `DL-P14` exists because `DL-P13` alone was not enough: with a single entry, `DLOCK\t…\t65\rDLOCK_RC=0\r…` still yields the right first six fields, so the collapse was invisible. **A one-element fixture cannot detect a line-joining bug.** Adding the second snapshot made the collapse measurable.

### Lesson

Line endings are a property of the **transport**, not of the program that produced the text. When a parser trusts the transport, "collect the same data through a different path" silently becomes "get a different answer" — and the wrong answer looks like a legitimate failure mode that the code was explicitly designed to report.

## [0.3.1] — 2026-11-24

**Theme: a restored service is not restored just because its files are back. `/opt/web_cs` came back complete — `server.py`, `kb_config.json`, embeddings, `query_log.db` — and still could not start, because nothing recorded which 65 Python packages it needs.**

### Added

- **Dependency snapshots** (`lib/deps-lock.js`, `lib/deps-lock-runner.js`). A server can now declare `depsLocks`, each pointing at a virtualenv; the backup runs `<venv>/bin/pip freeze` **on the live environment** and ships the result inside the encrypted package as `<name>-requirements.lock`.
  - Every lock file carries the exact **Python version**, pip version, UTC generation timestamp, package count, and a `# restore:` line with the command that rebuilds it. A snapshot without the interpreter version cannot tell you whether rebuilding is even possible.
  - `MANIFEST.depsLocks` records name / file / bytes / SHA-256 / pythonVersion / packages per snapshot. Bytes and SHA-256 are computed **remotely** so the manifest describes what is actually on disk.
  - Zero packages is a **failure**, not a success: an empty lock file looks like a delivered dependency record while guaranteeing the service will not come back.
  - Config shorthand: `depsLocks: ['/opt/web_cs/venv']` derives the name `web-cs` (walks up one level when the last segment is a generic `venv` / `.venv` / `env` / `virtualenv`).
- **`buildDepsRestoreScript`** — rebuild path for drills: create the venv, `pip install -r` the lock, then read `pip freeze` back **from the target venv** so the result can be diffed against the lock. `compareFreezeToLock` reports both `missing` and `extra`; extra packages matter because a different numpy build changes numeric results.

### Why this is not just another file in the package

- `extraFiles` collects files that **already exist** (a `.env`, a start script): the remote side `stat`s them and tars them.
- `depsLocks` collects a **snapshot generated on the spot**: the artifact does not exist until the backup runs, and it can fail in ways a missing file cannot (no venv, no `bin/pip`, `pip freeze` broken, empty result).

Keeping them separate is deliberate — merging them would force one failure model onto two different problems.

### Fixed — found by running the restore script on a real host, not by any unit test

The restore script returned:

```
DREST_RC=98
DREST_ERR=venv 创建失败（退出码 1）：
/tmp/_drestore.sh: line 41: /tmp/dlock-restore/venv.venv-err.98344: No such file or directory
```

Two independent defects, and the second **swallowed the first one's explanation**:

1. The script never created the target's parent directory. `python -m venv /tmp/dlock-restore/venv` fails outright when `/tmp/dlock-restore` does not exist — and a drill almost always targets a fresh path.
2. The stderr capture file was written as `"$TARGET.venv-err.$$"`, i.e. **inside the directory that does not exist yet**. The redirection itself failed, so `VMSG` was always empty and the error message came out as a bare colon. The script failed, and its own logging mechanism destroyed the reason.

Both write paths now create the parent first (`mkdir -p "$(dirname "$TARGET")"`, `DREST_RC=97` if that fails) and put capture files under `${TMPDIR:-/tmp}`. When no message can be captured at all, the error now says so explicitly instead of printing nothing.

### Verification

- 1125 / 1125 unit tests pass (`node --test --test-concurrency=1`, 113 files, 95 s).
- **Mutation testing 15/15 KILLED** for this release: 12 on the dependency-snapshot path, 3 on the two restore-script defects.
- **Real host, real venv** (test host only; production read-only): generated a lock from `/root/attendance-system/venv` → `34` packages, `951 B`, `python 3.12.3`, `pip 24.0`, SHA-256 `064fea01…`. Rebuilt into a fresh venv and read `pip freeze` back: **34 / 34 identical, `diff` empty**. Then removed every artifact.

### Lesson

A mutation survived because every assertion about the new call site was a **source-text** check: replacing the call with `await Promise.resolve(...); void packDepsLocks; if (false) await packDepsLocks({` left the literal `await packDepsLocks(` in the file, so all three assertions stayed green while no lock was ever produced. This is the third time in this project that a static assertion could not distinguish "the code is written" from "the code runs" (see `RET-1`, `RET-3`). The fix is always the same: **execute the real function through to its `return` and look at the value**.

## [0.3.0] — 2026-11-24

**Theme: a real full-restore drill on a scratch host found four restore-path failures that every unit test had been happy to call green. All four are fixed here, and each fix is locked by mutation-verified tests.**

### Background (user hard constraint m06530)

The drill ran **only** on the test host `odoo.toogel.cn` (134.175.51.9); the production host was **read-only throughout**, verified afterwards: `tg-odoo` still 169 installed modules / 68 partners / 37 orders, zero `%restore%` or `%-old-%` databases, filestore byte-identical, container start time unchanged, site 200.

The drill restored over the existing `toogel` database and covered the full business state: dump + addons + pydeps + `odoo.conf` + 8 `extraPaths` + the encrypted single files. Core data came back correct on the first attempt — 169 installed modules, `res_partner 68 / product_template 20 / sale_order 37 / blog_post 7`, attachments `DB_REFS=1747 / FS_FILES=1941 / MISSING=0`, `filestore` byte-for-byte equal to the manifest. The failures were all in the **finishing steps**, i.e. exactly the steps that decide whether the site actually runs afterwards.

### Fixed

- **`odoo.conf` is now actually restored** (`lib/restore.js`: `buildConfRestoreScript` / `parseConfRestore` / `phaseRestoreConf`, new stage A0c).
  - The backup side had captured `conf.present=false` on the live host for a whole release cycle because it looked at two hard-coded paths, while the real file was at `/opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf` (`odoo19`, not `odoo`).
  - Restore previously had **no** odoo.conf handling at all — `extractBundle` only picked `dump.zip` / `addons-*` / `pydeps-*`. A restored site therefore came up with the target host's own tuning instead of the backed-up tuning.
  - Stage A0c runs **before** the safety backup, because `workers` / `limit_memory_soft` / `proxy_mode` decide whether the newly loaded database can run stably.
- **`dbname`-filter write-back now targets the real file on the host** (`lib/restore.js`: `buildResolveConfHostPathScript` / `parseConfHostPath`).
  - Root cause: `sed -i` **cannot** rewrite a single-file bind mount. Measured on the live host: `sed: cannot rename /tmp/bmtest/dst/sed6Lj7rI: Device or resource busy`, exit 4. The mount is also `rw=false` and shows up as `ro` in `/proc/mounts`, so no write from inside the container could ever succeed.
  - The old code wrote to the writable-but-unread `/etc/odoo/odoo.conf` and then read the value back from that same file, reporting `applied: true`. **The check could not fail.** It has been failing silently since it was written.
  - The new code resolves the container path to its host mount source via `docker inspect`, edits the host file, **restarts Odoo** (`odoo/cli/server.py:97` parses config once at startup — the previous comment claiming "dbfilter takes effect per request, no restart needed" was wrong), then reads back **from inside the container**.
  - Best-effort by design: if the host path cannot be resolved the switch still proceeds (data is already restored) and the failure is reported instead of pretending success.
- **`odoo.conf` path discovery follows `$ODOO_RC`** (`lib/discover.js`: `resolveConfPath`, four-tier candidate search in `lib/backup.js`: `buildConfCandidateShell`).
  - Discovery hard-coded `/etc/odoo/odoo.conf` while the container ran `ODOO_RC=/etc/odoo/odoo-hardening.conf`. Because the hard-coded file also existed, probing did not error — the defect stayed hidden and produced false-positive `dbfilter` read-backs.
- **V3 "runtime dependencies importable" no longer false-positives on unit tests** (`lib/imports.js`).
  - The scanner imported every `*.py` under addons, including `tests/`. In `tugou_currency_ecb_sync/tests/test_ecb_rate_logic.py:17` the module does `from ecb_rate_logic import (...)` after inserting `../models` into `sys.path` — a legitimate sibling import inside a unit test, not a third-party dependency.
  - The same file and line exist on the production host, so **this would have blocked a production disaster recovery too**.
  - The scan now emits `IMP\t<rel>\t<import>` records, resolves sibling names **per module**, and skips `tests/` / `test/` segments when computing runtime imports.
- **`admin_passwd` must never be written as `<REDACTED>`** (defence in depth in `buildConfRestoreScript`).
  - The upload side already strips the placeholder, but a sandbox run proved the remote script would happily write `admin_passwd = <REDACTED>` into the live config on its own — silently downgrading the admin password to a publicly known value.
  - Both write paths (overwrite and create) now filter again remotely, and `grep -v`'s "everything filtered" exit code 1 is treated as success rather than failure.

### Changed

- `web-stack` exclude `*/log` → **`*/log/*`**. The previous pattern removed the `log` **directory**, and nginx refuses to start without it: `[emerg] open() "/www/sites/kq.toogel.cn/log/access.log" failed (2: No such file or directory)` → `openresty -t` failed outright. Creating the two directories alone (with no log files at all) restores `syntax is ok` / `test is successful`. Member counts on the live host: no exclude 27, `*/log` 24 (0 log members), `*/log/*` 25 (1 — the directory itself).
- Profile `extraFiles` grows to 3: `/root/.hermes/profiles/cs-main/.env` joined the two attendance files.
  - `webchat.service` uses `EnvironmentFile=/root/.hermes/profiles/cs-main/.env`; without it the service fails to start (`start_rc=1`, `activating (auto-restart)`).
  - `GATEWAY_ALLOW_ALL_USERS` exists **only** in that profile `.env`. It has no other source anywhere on the host.
  - The two `.env` files are **complementary, not redundant**: `QQ_APP_ID` and `QQ_CLIENT_SECRET` hold *different* values in each, so "let home overwrite profile" would break one of them.

### Verification

- 1063 / 1063 unit tests pass (`node --test --test-concurrency=1`, 110 files, 98 s).
- **Mutation testing 21/21 KILLED** across the four fixes: conf restore 13, dbfilter write-back 8. Three initially survived and each exposed a genuinely weak assertion — `M43` (write without restart) was masked by an earlier `docker start` in the script; `M44` (not resolving the mount source) was satisfied by merely *containing* the strings `docker inspect` / `Destination`; `M47` (`rc=97` → `0`) turned a missing host path into a reported success.
- Live sandbox on the test host, three scenarios: overwrite existing conf → 0 `<REDACTED>` lines, exactly 1 `admin_passwd` line, real value preserved last, backup copy created; create-from-scratch → 0 `<REDACTED>`; no host path → `CONF_RC=97` with nothing written.

### Lesson

**"The code ran" and "the code worked" produce identical output when nobody reads the value back from the place the application actually reads it.** The `dbfilter` write-back reported `applied: true` for months by reading a file the application never opens. The drill only caught it because we verified from inside the container.

## [0.2.9] — 2026-11-24

**Theme: narrow the disaster-recovery boundary from "the whole server" to "business state" — adds a four-way disposition classification and an encrypted channel for scattered critical single files.**

### Background (user rulings m05737 / m06047)

Before v0.2.8, whenever Discovery found a directory it leaned toward suggesting it for the backup package. Three real misplacements surfaced on the live host:

| Misplacement | Measured |
|---|---|
| `web-stack` packed 262.7 MB of raw access logs into the main backup | `/opt/1panel/www/sites/www.toogel.cn/log` = 262,692,528 B |
| `waf-data` was packed whole, of which 251 KB is WAF program resources and 1.36 MB is runtime state DBs | `geo` 27.9 MB + `rules`/`default`/`html`/`db` |
| `hermes-home` did not exclude `.env`, relying entirely on the encrypted package (correct, but must be stated) | 24 keys |

The user's redefinition: **"Infrastructure is provisioned in advance; the DR system restores business state."**

They explicitly rejected classifying by directory: `1pwaf/data` holds four different dispositions inside one directory.

### Added

- **Discovery four-way disposition** (`lib/discovery/disposition.js`): `RESTORE_REQUIRED` / `PREINSTALLED_RUNTIME` / `REBUILDABLE_DEPENDENCY` / `EXCLUDED`.
  - Order **EXCLUDED → REBUILDABLE → PREINSTALLED → default RESTORE_REQUIRED**; the default is last because a missed backup is unrecoverable.
  - `WAF_SUBDIR_DISPOSITION` decides per subdirectory (`sites`/`conf` → restore, `rules`/`default`/`html` → preinstalled, `db` → excluded, `geo` → rebuildable).
  - **Orthogonal** to the existing `coverage` states: `PREINSTALLED_RUNTIME + coverage:none` is a **correct** state; only `RESTORE_REQUIRED + none` is a real gap.
- **Fifth report bucket `inventory`**: assets not needing backup are listed separately instead of being mixed into "suggested" or "confirm". Report header gains two lines: `职责分布：…` and `不需要备份（清单另列）：…`.
- **Encrypted single-file mechanism** (`lib/extra-files.js` + `lib/extra-files-runner.js`) for container `.env` and startup scripts.
  - Does not consume `extraPaths` slots (16 vs 8); goes only into the encrypted main package, **never** into the unencrypted L2 package.
  - MANIFEST records `path/bytes/mode/uid/gid/sha256` only — **never content**.
  - Any missing / non-regular / unreadable file → **fail-closed as a whole**, naming each offending file; never silently skipped.
  - The remote script `stat`s every file before packing; members drop the leading `/` so `tar -C / -xzf` restores in place.
- **Config schema declares `extraFiles`**: without it schemastery silently strips the field.

### Changed

- `web-stack` exclude `./log` → **`*/log`** (the old pattern was top-level anchored and matched nothing — a dead rule); removed `./index` (it holds Bing/Google verification files and `llms.txt`, which are site assets).
- `web-cs` exclude `./__pycache__` → **`*/__pycache__`** (also a dead rule: only `scripts/__pycache__` exists).
- `waf-data` exclude `./geo` → **`./geo` + `./rules` + `./default` + `./html`**; `db` is **kept per the user ruling** — "the WAF database is not just logs. Even if the event tables are empty now, that does not prove future databases hold no state worth restoring."
- Fixed a real design flaw: `excludedByExtraPath` was evaluated before the disposition check, so directories that *should* be excluded (like `venv`) landed in confirm with "please modify that exclude rule" — when that rule was correct. Non-`RESTORE_REQUIRED` now goes to inventory first.

### Fixed

- The report's "ignored" counter is deduped by `${bucket}:${path}` (`/etc/default` was hit repeatedly by multiple units' `EnvironmentFile` parents).
- `renderInventory` renders empty groups as "共 0 条" rather than omitting the section (otherwise "no preinstalled items" and "this section is unimplemented" look the same).

### Verification

- 1001 / 1001 unit tests pass (`node --test --test-concurrency=1`, 105 files, 98.8 s).
- **Mutation testing 6/6 KILLED**: not passing `extraFiles` to runBackup / silently skipping a missing file / MANIFEST claiming a package that was never built / allowing a count mismatch / switching the script to `set -e` / allowing duplicate paths.
- Live host (toogel): `counts={"covered":20,"suggest":0,"confirm":2,"overflow":0,"inventory":10}`, `disposition={"RESTORE_REQUIRED":22,"PREINSTALLED_RUNTIME":9,"REBUILDABLE_DEPENDENCY":0,"EXCLUDED":1}`; confirm is down to 2 real gaps (attendance's two single files, now covered by the encrypted mechanism).

### Lesson

**"Not found" and "confirmed absent" must be different words.** Writing "not discovered" gets read as "confirmed fine", so every inventory group carries a note that its `coverage:none` is the correct state.

## [0.2.8] — 2026-11-23

**Theme: bring "standalone business systems" into the dependency graph — Discovery no longer sees only services referenced by Odoo modules.**

### Background (user ruling m05214, item 5)

> "Discovery must not look only for Odoo module dependencies; it must also identify business systems that run independently on the server. The second kind must not be silently ignored just because no Odoo module references it. We cannot wait until disaster recovery to discover a fourth or fifth business system that was never covered."

Real-machine validation proved the point immediately: `attendance` (a `python:3.14.0` container running an attendance system) had been running on this host for over a month and **nobody had ever added it to the backup scope**. It has no systemd unit and no Odoo module references it, so the old implementation dropped it entirely.

### Defects fixed (five, all surfaced by real output)

1. **`buildServices()` accepted `containers` and then wrote `void containers;`** — it only walked systemd units, so container-hosted services vanished. Fix: a container assembly section marking `origin:'container'` / `standalone:true` / `link:'unknown'` (no invented module edges), mount sources into `files`, env key names into `api`.
2. **Odoo's own database container was misreported as a standalone system** — the real report listed `1Panel-postgresql-3eaO`, whose data is already covered by the main package's logical `dump.zip` export. Fix: skip a container whose name equals `instance.pgContainer` (`DSV-C12`).
3. **Image-shipped install trees leaked into `files`** — 13 of the openresty container's 15 mounts are `conf`/`modules`/`root`. Fix: `isInstallTreePath()` filter (`DSV-C9`), applied **only in asset assembly**; the candidate layer still keeps them with `category:'install-tree'` (the user asked for "visible beats clean").
4. **Image-shipped env keys leaked into `api`** — `PATH`/`LANG`/`PYTHON_VERSION`/`PYTHON_SHA256`/`GPG_KEY` are not "business variables you must reconfigure on restore". Fix: an exact-match `isImageEnvKey()` exclusion (`DSV-C10`); business keys such as `SECRET_KEY`/`EXEC_SCRIPT` stay.
5. **One duplicate recovery line per asset missing a recovery method** — attendance's recovery section had 10 lines, 9 of which were the same sentence. Fix: deduplicate per asset class (`DSV-C14`).

### New: `attendance` and `1panel-openresty` recovery recipes

- `attendance`: 5 config entries (`requirements.txt` / `requirements-full.txt` / `attendance.service` / the container's `.env` and `run.sh`), 1 data entry (`attendance.db`, explicitly requiring a **SQLite Online Backup API consistent snapshot + `PRAGMA integrity_check`**), 3 recovery entries (source with 15 uncommitted changes that git history cannot replace / `SECRET_KEY.txt` restored from the encrypted package then rotated / container rebuild and acceptance steps).
- `1panel-openresty`: 2 config entries (`1pwaf/data/sites` and `conf` — the latter holds the `token`/`.secret`/`.aes_key` key files), 2 data entries (stats db and geo), 2 recovery entries (restore sites then restart and verify / re-download geo and compare sha256 against `waf-geo-<TS>.txt`).
- Recipe lookup gained two fallbacks: the image's first segment (`1panel/openresty:…` → `1panel-openresty`) and **the container name with 1Panel's random suffix stripped** (`1Panel-openresty-OI6y` → `1panel-openresty`). The latter is essential — `DSV-C13` passed only because the image name happened to match, and mutation `M22` surviving exposed that the fallback itself was untested; adding `DSV-C15` killed it.

### Report changes

The dependency graph gained a second group titled `## 独立业务系统（无 Odoo 模块引用，但运行在同一台业务服务器上）` (standalone business systems) with an explainer block answering "what else on this host is not covered". `buildDependencyGraph` now passes `origin` / `standalone` / `image` through `services[]`.

`recovery` fallback: even when all six asset classes are empty, one "unknown, needs manual confirmation" entry is kept — otherwise "not found" in the report reads as "confirmed fine" (`DSV-C8`).

### L2 script updated (`scripts/aux-snapshot.sh`, 6,943 → 18,804 B)

- New `do_snapshot_attendance()`: Python opens the DB via `file:...?mode=ro` and uses the `sqlite3` Online Backup API; if `PRAGMA integrity_check` is not `ok` the snapshot is deleted and the script `die`s. It also records per-table row counts, Python/venv versions, `requirements` contents and `GIT_HEAD`/`GIT_DIRTY`. **`SECRET_KEY.txt` deliberately never enters L2** (L2 is an unencrypted tar.gz); it travels through extraPaths into the encrypted main package.
- New WAF geo record: `waf-geo-<TS>.txt` captures size/sha256/mtime for the three mmdb files plus recovery instructions; geo itself stays out of the package (27.9 MB, re-downloadable).
- Real-machine result: snapshot 274,432 B, `integrity_check=ok`, `attendance` table 2,423 rows; all 7 artifacts' sha256 verified; **zero secret-value hits anywhere under `/srv/backups/aux`**.

### Verification

- Full serial run: **925 / 925 pass** (102 test files).
- Mutation checks: `M18` disable install-tree filter → `DSV-C9` red; `M19` disable env noise filter → `DSV-C10` red; `M20` drop the recovery fallback → `DSV-C8` red; `M21` stop skipping the pg container → `DSV-C12` red; `M22` drop the suffix fallback → `DSV-C15` red; `M23` stop deduplicating recovery → `DSV-C14` red. **All six killed.**
- toogel real scan (8 extra paths): `covered 20 / suggest 0 / confirm 12 / overflow 0`, `coverage = main 3 / extraPaths 9 / l2 8 / none 12`, `warnings=[]`.

### Lesson

**"Not found" and "confirmed absent" must be different words in the report.** The old implementation treated "no Odoo module references it" as "not important", so systems like attendance stayed invisible to disaster recovery for over a month. Now: when no link can be established, mark `link: unknown` and put it in its own group. Better to add a section saying "these I could not classify" than to let them disappear silently.

---
## [0.2.7] — 2026-11-23

**Theme: fix a defect that made v0.2.6 fail with `value is not lossless JSON` the moment it was installed. `scanExternalDeps` itself was fine — its return value carried one `undefined` field.**

### The defect

After v0.2.6 was released and installed into the profile, the very first real call

```
odoo_backup action=scanExternalDeps server=toogel
```

failed outright:

```
Error: tool "odoo_backup" returned invalid output: value is not lossless JSON
```

### Root cause

In `tierCandidates()` (`lib/discovery/scan.js`), `category` was taken from `deriveCategory(path)`, which returns **`undefined` for the vast majority of paths**:

```js
const category = c.category ?? deriveCategory(c.path);
...
base = { path, sources, confidence, coverage, coverageReason, recoveryRisk, absorbed, category };
```

`JSON.stringify` **drops any own property whose value is `undefined`**. So the structured object DSH received had 8 fields, while the serialized-then-parsed copy had 7 — judged not round-trippable, and the tool call was rejected.

**Why 900+ passing unit tests missed it**: not a single test ever did a JSON round-trip on a tool return value (`JSON.parse(JSON.stringify(res))` compared against the original). They all asserted *field contents*, never *whether the object survives DSH's serialization check*.

### Fix

1. `lib/discovery/scan.js`: `category,` → **`category: category ?? null,`**. It must be `null`, not `undefined` — the key has to exist and be serializable so the shape matches before and after serialization.
2. New `test/discovery-lossless.test.js` (LOSS-1~LOSS-3) that lifts DSH's actual check into the suite:
   - **LOSS-1**: the full scan result, `JSON.parse(JSON.stringify(res))`, must `deepEqual` the original;
   - **LOSS-2**: every item in the four buckets (covered/suggest/confirm/overflow) must round-trip identically, and `'category' in item` must be true with `item.category !== undefined`;
   - **LOSS-3**: `report` must be a string with no `undefined` in its body, and `discoveryWarnings` must round-trip.
   - The tests inject a fake `discoverInstance` and a fake `exec`, so no remote connection is made (the first version did not inject them and took 5.5 s per case).
3. Mutation check: reverting `category: category ?? null,` to `category,` turns **both LOSS-1 and LOSS-2 red**; restoring it returns 3/3 green. LOSS-3 stays green under the mutation (report rendering uses `if (it.category)`, so it never prints `undefined`) — which is precisely why asserting on report text alone is not enough; the data structure itself has to be asserted.

### Verification

Full serial run: `910 / 910 pass` (100 test files).

### Lesson

**"Does the tool return value survive a JSON round-trip?" has to be its own assertion, not something you eyeball in a rendered report.** This is the third incident of the same family in this task: v0.2.2 had a plugin entry that was never imported, v0.2.3 had a `return` statement that was never executed, and v0.2.6 had a return value that was never serialized. In all three cases the tests ran the function but never reached the step that actually broke.

---

## [0.2.6] — 2026-11-23

**Theme: external-dependency discovery Phase 1 (`scanExternalDeps`, read-only), plus closing a packaging gap in the release gate.**

### New: `odoo_backup action=scanExternalDeps` (read-only)

Scans a server's external dependencies and reconciles them against the backup coverage, emitting four buckets — **suggest / covered / confirm / overflow** — plus a "Odoo module → external service → six asset classes" dependency graph. **Writes no configuration**, starts/stops no services, never modifies `extraPaths`.

- **Four evidence layers**: L1-odoo (`addonsPath` / `dataPath` / `pydepsPath`, high) / L2-config (code path literals + the L2 packed list, **low — may never produce a suggestion on its own**) / L3-runtime (container `Mounts.Source`, high, **no container-internal path mapping**) / L4-systemd (`WorkingDirectory` + `EnvironmentFile`, high, `--state=running` only).
- **Five coverage states**: `main` / `extraPaths` / `l2` / `none` are mutually exclusive; `unverified` is an **additive risk flag** (a directory appearing in a backup list does not mean the feature can be fully restored).
- **Six asset classes**: `config` / `data` / `files` / `db` / `api` / `recovery`. A missing class is rendered as "not found" rather than omitted. Link strength is `explicit > inferred > unknown` — no guessed edges. `api` reports key names and `shape=***` only, never values.
- **Overflow is never truncated**: entries beyond `MAX_EXTRAS` stay fully listed — capacity limits writes, not discovery. Paths excluded by an `extraPaths` rule land in "confirm" with "fix that exclusion rather than adding a new path", instead of silently vanishing.
- **Decision chain**: covered → actively excluded → probe failed → not probed → missing → unreadable → static-literal-only → single file → DB physical directory → image install tree → suggest / overflow. **Every "confirm" carries an actionable reason.**

### Fixed: five classes of false positives found on the real host

| False positive | Fix |
|:--|:--|
| `/etc/default`, `/etc/sysconfig`, `/etc/localtime` treated as business data | New `pathKind='system'` with **precise** system areas (8 prefixes + 15 exact files). Never a bare `/etc` prefix — that would wrongly swallow `/etc/systemd/system` and `/etc/cron.d/*` |
| 11 openresty `log` / `root` / `modules` / `conf/*` entries | New `'nondata'` (11 basenames, **exact basename match only** — `query_log.db`'s basename is not `log`) + `isInstallTreePath()` |
| The already-backed-up `odoo.conf` reported as "not backed up at all" | `discover()` returns the **container** path while candidates are host paths. Added `mapContainerPathToHost()` + `hostConfPath`; both are now checked |
| PostgreSQL physical data directory (953 MB) suggested for packaging | `isDbPhysicalData()` → confirm, "covered by pg_dump / dump.zip logical export" |

### Fixed: `package.json` `files` missed a subdirectory (**the new feature would fail to import after install**)

`files` listed only `lib/*.js`, and in npm/pnpm glob semantics `*` **does not cross directories** — so all 8 new `lib/discovery/*.js` files were absent from the tarball (measured: `discovery` hits **0** inside the tgz). All 907 local tests passed and the release gate passed too, because the gate used a **hard-coded list** that happened to omit them.

- `files` now also lists `lib/discovery/*.js` (measured: tgz 43 → **51** entries, `lib/` 34 → **42**, discovery **8/8**).
- `scripts/publish-release.mjs`'s `=== verify packed artifact ===` now **walks the workspace `lib/`** and checks each module exists inside the tgz, failing with the full list; the hard-coded list is gone.
- New `test/package-files-coverage.test.js` (PKG-1…PKG-4): `files` must cover every `.js` under `lib` (including subdirectories); the whole `lib/discovery` directory must be covered; every relative `.js` import between `index.js` and `lib` must exist and be covered; and the release gate must derive rather than hard-code.

### Verification

- Full serial suite: **910 / 910 pass** (99 test files; v0.2.5 was 759).
- The 10 discovery test files total **144 cases**: paths(25) / coverage(12) / graph(12) / collectors(24) / scan(21) / services(13) / index(5) / noise(24) / l2-scope(3) / tool(5).
- **Mutation testing: 12/12 killed** — silent overflow drop, missing reason, static literals leaking into suggestions, no degradation on probe failure, suggesting non-existent paths, no single-file degradation, no db-physical degradation, no install-tree degradation, broken system-area detection, broken host-conf detection, broken nondata detection, guessing `isDir` when unknown, and skipped de-duplication of ignored entries.
  - **2 of them survived the first round**, both because the assertion was too loose: `>= N` instead of an exact set, and checking only the bucket instead of the reason (that path fell through to the "unreadable" branch — same bucket, different reason). Tightened to exact sets plus per-item reason text.
- **Real-host acceptance (AC-1…AC-10): 10/10**. All five coverage states have samples (`main 3 / extraPaths 7 / l2 8 / none 14`); bucket and state counts both equal the total of 32; with `maxExtras=3` both overflow entries stay fully listed; zero secret values; zero static-literal entries in suggestions.
- **AC-6 (scan writes nothing) took three attempts**, each a measurement mistake: ① the fingerprint window was polluted by a temporary unit → reordered; ② comparing `/root/.hermes` entry counts — the hermes gateway was writing it (4 entries changed mtime within 12 s) → live directories no longer participate in mtime/entry-count comparison, replaced by "key file md5 unchanged + our temp-script leftovers == 0"; ③ a leftover of `1` was an **observer effect** (the acceptance script's own `ssh()` had written `/tmp/.dsh-ac-$$.sh`) → exclude `$0`.
- **Real-host result (8.3 s, 0 warnings)**: suggest **2**, covered **18**, confirm **12**, overflow **0**; 32 discovered; ignored (outside the four buckets) 10 system release files, 1 log/cache dir, 0 over-broad paths.
- Backup core `lib/backup.js` / `lib/service.js` / `lib/extras-runner.js` / `lib/extra-paths.js`: **zero changes**.

### What the scan surfaced (a system fact, not a code defect)

The scan found a **fourth business system nobody had mentioned**: an `attendance` container (`python:3.14.0`, Flask attendance app) at `/root/attendance-system`, 122.2 MB — of which `venv` is 98%, leaving 2,109,328 B of real data. Its `attendance.db` is still being written, `SECRET_KEY.txt` is plaintext, and `.git` holds 15 uncommitted changes. **Whether to back it up is pending a business decision.**

This is exactly the problem the feature exists to solve: coverage must no longer depend on human memory and hand-picked directories.

### Still open (7 items)

Whether `/root/attendance-system` joins `extraPaths`; whether WAF `1pwaf/data` is backed up; `web-cs` needs a `./scripts/__pycache__` exclude; automated scheduling for L2; a GUI entry hint for the extra-path editor; the unexpanded `/etc/default/%p` specifier in the dependency graph; and **L2-config static literals yielding 0 hits on the real host — currently the weakest layer**.

---
## [0.2.5] — 2026-11-21

**Not a feature release — it closes the gate that should have caught the last three bad releases, and fixes the receipt bug that exposed it.**

Three consecutive versions (0.2.2 / 0.2.3 / 0.2.4-hotfix) shipped with full green test suites and still broke on install. The post-mortem identified one structural cause:

> **The tests never actually executed the code under test.** They asserted against source text (regex matching), not behaviour.

| Version | Symptom | Why the suite missed it |
|:--|:--|:--|
| 0.2.2 | Entry failed to activate: `TypeError: z.number(...).nullable is not a function`; settings page vanished | **No test ever imported `index.js`**. The plugin dir has no `node_modules`, so `@deepseek-ai/schemastery` was unresolvable and that line never ran |
| 0.2.3 | Backup data fully succeeded, artifact complete, yet the task reported `failed` with `ReferenceError: extrasResult is not defined` | **No test reached the final `return` of `runBackup`**. Existing integration tests were source regexes; fail-closed tests throw before the return |
| 0.2.5 (fixed here) | `listServers` returned `extraPaths: 2`, but the rendered text was only `toogel → root@...:22` | Assertions checked the data structure, **never the final rendered text** |

### New: real load and activation gates

**`test/config-loads-and-parses.test.js` (LOAD-1 … LOAD-6)**
- Actually `import('../index.js')` and assert the export contract (`name` / `inject` / `apply` / `Config` / `unwrapVolatile`).
- Actually runs `Config`: real server config with `extraPaths` and `maxBytes: null`, all-defaults, and numeric `maxBytes`.
- Reads values through `unwrapVolatile(parsed.servers)` the way production does — `servers` is a volatile field, and direct indexing yields the wrapper object (this is exactly the v0.1.15 `list.find is not a function` trap).
- **Never skips on a missing dependency**: it locates the real `@deepseek-ai/schemastery` inside the local DSH profile, junctions it into the plugin's `node_modules`, and retries. Only then does it fail with actionable instructions. Silent skipping is precisely why these bugs shipped.

**`test/apply-activates.test.js` (APPLY-1 … APPLY-5)**
- Runs `apply()` end to end with a fake Cordis ctx: creates the service, registers both agent tools, registers the `/odoo-backup` UI route prefix.
- Asserts both tools exist and `output.schema.type === 'object'` (v0.1.16 hit `"value" must be an object` in production).
- Asserts the route is `kind: 'prefix'` at `/odoo-backup` with a function handler.
- Re-runs with an empty config — apply must survive a fresh install with zero servers.
- Finally invokes the registered `odoo_backup` tool for `listServers`, exercising the whole execute path and asserting `keyPath` / `pinnedFingerprint` are not leaked.

### New: verify the artifact that actually ships

`scripts/publish-release.mjs` gains a `=== verify packed artifact ===` step, run on both dry-run and real publish:
- unpacks `dsh-odoo-backup-X.Y.Z.tgz`;
- checks all required files are present (`index.js`, `client.js`, `cordis.patch.yml`, `lib/extra-paths.js`, … 11 items);
- checks the packed `package.json` version equals the target version;
- checks the tarball contains no `node_modules` and no `test`;
- loads the **packed** `index.js` with the real schemastery in a child process and runs `Config` on it.

This targets 0.2.2 directly: the workspace ran fine, only the installed copy exploded. Now the shipped package is what gets verified.

### Fixed: readable failure output when the gate fails

Previously a failing suite made `execFileSync` throw and the console showed an escaped blob — blocked, but unreadable. It now prints the failing test names and first-line errors:
```
  pass=744 fail=10
失败用例：
  ✖ LOAD-1 …
错误摘要：
  TypeError: z.number(...).nullable is not a function
```

### Fixed: `listServers` receipt shows the extra-path count

The `listServers` renderer appends a bracketed count when `n > 0`:
```
toogel → root@47.121.205.143:22（2 条额外路径）
```
New `TBX-2b` asserts toogel's line carries the count and staging's (0) line does not.

### Verification

- Full serial suite: **759 / 759 pass** (88 files; 747 in v0.2.4).
- Mutation checks (the gates are not decorative, all killed):
  - `z.union([z.number(), z.const(null)])` → `z.number().nullable()`: all 6 LOAD + 3 SCH + CXP-2 go red with the exact production error text;
  - injecting `throw` inside `apply()`: all 5 APPLY go red;
  - removing the junction auto-repair: the LOAD gate still self-heals instead of skipping.
- `scripts/publish-release.mjs --dry-run`: `pass=759 fail=0` → pack → `✓ packed index.js loads; Config parses real config (maxBytes=null)`.

### Lessons

1. **"Tests pass" ≠ "the code runs"**. Regex-over-source tests prevent regressions, not wrong API usage.
2. **Verify the artifact you ship**, not the workspace.
3. **Gates must not skip.** Fix the dependency; a skip is a cover for the next incident.
4. **Assert on the layer the user sees.** Correct data that never renders is, to the user, not done.

## [0.2.4] — 2026-11-21

**Hotfix: the v0.2.3 end-to-end backup crashed on the very last line — `extrasResult` had gone out of scope, `ReferenceError`.**

### Defect

The first real end-to-end backup on v0.2.3 (toogel, 601 MB across 7 chunks) completed dump, packing, download, assembly, verification and encryption **successfully**, then threw from the function's final `return`:

```
ReferenceError: extrasResult is not defined
```

Root cause: `extrasResult` was a `const` declared inside the `if (!resumePlan) { ... }` block, while `extras: extrasResult.extras` sat in the `return` at the end of `runBackup` — **two different scopes**. `node --check` was clean and all 745 unit tests were green, because **no test ever executed that return statement**.

Consequence: one real backup wasted 27 minutes (dump + packing + 600 MB chunked download + encryption all done), the task was recorded as `failed`, `integrity` was all-false, yet the **`.tar.enc` artifact was actually complete** (630,313,012 B = 630,312,960 plaintext + 52 B header/trailer) and `completed.json` had been written. "Data succeeded but reported failure" is more misleading than a real failure.

### Fixed

- `lib/backup.js` now holds `let extrasRecords = [];` in function scope, sets `extrasRecords = extrasResult.extras;` after packing inside the block, and returns `extras: extrasRecords`. The resume path has no packing result for this run, so it naturally stays an empty array.
- `lib/backup.js` gained download-layer injection points `deps.scpDownload` / `deps.downloadAll` / `deps.assemble` (matching the existing `deps.execRemote` / `deps.statfs`). **These are not for test cosmetics — they let the integration test actually reach the final return**, which is exactly what this bug slipped through.

### Tests added

`test/backup-return-extras.test.js` (RET-1 / RET-2): drives the whole chain — mkdir → dump → pack → extras → MANIFEST → outer tar → download → encrypt → cleanup → return — with injected remote executor and downloader, and asserts the returned `extras` is the real packing record.

**Mutation verification**: reverting `extras: extrasRecords` to `extras: extrasResult.extras` turns RET-1/RET-2 red with `ReferenceError: extrasResult is not defined`, matching production exactly → the test has real binding force.

### Two assertions that had encoded the bug as the specification

- `test/tool-backup-extras.test.js` TBX-5 asserted `extras:\s*extrasResult\.extras` — **that is the crashing form**. Now it asserts the identifier referenced by `extras` is declared with let/const/var before `runBackup`'s `try`, so a scope violation fails.
- `test/transfer-timeout-wiring.test.js` CTW-2 and `test/local-space-precheck.test.js` LSP-5 located the call site via `src.indexOf('downloadAll(')`, which returned -1 once the injectable was renamed. They now use `/[Dd]ownloadAll\(/`.

### Verified

- Full serial suite: **747 / 747 pass** (86 test files; v0.2.3 was 745).
- `node --check` clean across `index.js`, `client.js`, `lib/*.js`.

## [0.2.3] — 2026-11-21

**Hotfix: v0.2.2 would not install — `index.js` used a `.nullable()` that schemastery does not have.**

### Fixed

- **The plugin entry failed to activate (`1 entry did not activate`) and the settings page was entirely unavailable.** `index.js` declared `extraPaths[].maxBytes` as `z.number().nullable().default(null)`, but `@deepseek-ai/schemastery`'s `z` has no `.nullable()` method. The entry module threw `TypeError: z.number(...).nullable is not a function` at **import time**, so DSH abandoned the whole `odoo-backup` entry during activation — not a degraded feature, an unusable plugin.
- Now `z.union([z.number(), z.const(null)]).default(null)`. All three inputs verified: omitting the field writes no key, `maxBytes: null` stays `null`, and `maxBytes: 1024` stays `1024`.

### Why 742 unit tests missed it

**No test imports `index.js`.** The plugin directory has no `node_modules`, so the test environment cannot resolve `@deepseek-ai/schemastery`; real loading only happens inside a DSH profile. The defect was invisible to unit tests and only fired once installed into the profile.

A source-level guard now exists in `test/config-schema-loadable.test.js` (SCH-1–SCH-3): it asserts `index.js` contains no `.nullable(` / `.optional(` / `.nullish(` and that `maxBytes` uses the `union+const` form. Mutation-verified: reverting `union+const` to `.nullable()` turns all three red.

### Verification

- Real load test with `node --import`: `IMPORT FAIL: TypeError` before the fix, `IMPORT OK, exports: Config,apply,inject,name,unwrapVolatile` after.
- Full serial suite: 745 / 745 passing.

## [0.2.2] — 2026-11-21

**Extra-path packing: the knowledge base and Hermes now travel inside the same encrypted backup pipeline as the database.**

### Background

The Odoo chatbot answers business questions by consulting a knowledge base, and neither that knowledge base (`/root/Documents/Obsidian Vault`, measured ≈ 111 MiB) nor Hermes' configuration and state (`/root/.hermes`, ≈ 6.04 GiB when complete) lives inside the database. The plugin previously backed up only `dump.zip` / `addons` / `pydeps` / `odoo.conf` — the outer tar had exactly five top-level entries and no vault or hermes artifact anywhere. The database could be restored; the knowledge that answers the questions could not. The only vault archives on the server were one-off migration artifacts from 2026-10-08–10, and `crontab -l` contained no vault or hermes entry at all, so there had been no automated backup for a long time.

### Added

- New per-server `extraPaths` config: each entry has `name` / `path` / `exclude` / `maxBytes`, up to 8 entries. They are edited inline in the server form and written through the existing `saveServers` channel (no new backend route).
- The remote packing stage emits one `<name>-<ts>.tar.zst` (or `.gz`) per extra path into the same work directory as the dump, downloads it inside the same outer tar, and encrypts it with the **same** `encryptFile` (`DSHODOO1`, AES-256-GCM + scrypt).
- `MANIFEST.json` gains an `extras` array (`name` / `path` / `file` / `bytes` / `sha256` / `exclude`) and `formatVersion` moves from `2.1` to **`2.2`**. Archives without extra paths stay at `2.1` and older archives remain readable and restorable (`lib/package-meta.js` only reads `source`).
- New `packing-extras` progress phase (28% → 44%).
- Agent tool `odoo_backup`: `listServers` now reports the `extraPaths` count per server (never the paths or keys), and the `backup` receipt prepends a `额外路径：vault 111.0 MB sha256 b51ca028…` line before the raw JSON.
- The UI backup receipt appends "额外路径：N 项 / 合计体积"; with no extra paths nothing is shown, so older configurations stay noise-free.

### Trade-offs

- **One archive per path, not one merged blob**: a single failing or failing-verification entry leaves the others independently verifiable and manually restorable, and exclude sets can differ per path.
- **Fail-closed, three hard gates**: (1) a missing path fails the whole backup and lists every offender — unlike the addons step, which records "missing" and still produces an archive, which would make you believe the knowledge base is included when it is not; (2) the remote space budget is `extra × 1.5 + dump × 2 + 512 MiB`, refused with both readable numbers when short; (3) the local pre-download check requires `archive size × 2.2`, likewise refused with both numbers.
- **Extra paths are not automatically restored in this release**: restore still handles only database / filestore / addons / conf. A knowledge base is a living document and blind overwrites risk data loss, so a manual `tar -x` plus `sha256` comparison is safer (the README has the full command sequence).
- **Exclude patterns use tar's `./` top-level anchoring**: `./.git` excludes only the root `.git` and does not hit same-named nested directories. Measured behaviour: `--exclude=vault` without `./` matches any path component, which is not what most people expect, so the docs require the `./` prefix.

### Fixed

- **The backup path had no local disk-space precheck**: only remote free space was considered, so a full local volume surfaced as a mid-download failure. `ensureLocalSpace` now validates `archive size × 2.2` before downloading; when `statfs` is unavailable (e.g. ENOSYS) the check is **skipped rather than blocking** the backup.
- **A vacuous assertion in `test/backup-failclosed.test.js`**: `_execRemote` was passed to `runBackup` but never read, so the test verified nothing. `runBackup` now genuinely accepts `_execRemote` (the single remote-exec entry point `exec`) and the assertion is meaningful again.

### Verification

- New test coverage: `extra-paths.test.js` (39), `extras-runner.test.js` (11), `extras-wiring.test.js` (7), `local-space-precheck.test.js` (5), `config-extra-paths.test.js` (4), `client-extra-paths.test.js` (5), `client-backup-extras-receipt.test.js` (2), `tool-backup-extras.test.js` (5), `docs-extra-paths.test.js` (5).
- Every task was mutation-tested: relaxed name validation, allowed `..`, disabled the space precheck, dropped the sha check, defaulted parse failures to success, removed the existence check, counted extras as zero bytes, swallowed packing failures, `LOCAL_SPACE_FACTOR` 2.2→1.0, renamed the schema field, and saved an empty array from the UI — all were killed by the tests.

## [0.2.1] — 2026-11-16

**Desktop app can save servers again: same-origin check now understands the `dsh-app://` forward.**

### Fixed

- **`仅允许同源设置页访问` (403) on every save in the Electron desktop app.** The DSH host forwards `dsh-app://app` requests to the plugin's HTTP route after deleting the `host`, `origin`, `cookie` and `sec-fetch-site` headers. Since DSH `0.2.2-rc.3` it no longer restores an `origin` header (older `lib/web-document.js:162` did `headers.set("origin", target.origin)`), so the only same-origin signal left is Chromium's `Referer: dsh-app://app/…`. The previous check compared `new URL(referer).host` against the route's `host` — `app` never equals `127.0.0.1:<port>`, so `POST /odoo-backup/save-servers` and `/trust-host` always returned 403 and the settings were never persisted. Adding, editing, deleting and trusting a server now work in the desktop app again.

### Security

- The exemption is deliberately narrow: a `dsh-app://app` referer is accepted **only when `req.socket.remoteAddress` is loopback** (`127.0.0.1` / `::1` / `::ffff:127.0.0.1`). A forged `dsh-app://app` referer from any other source is still refused, and every other combination (external origin, external referer, `dsh-app://app` sent as `Origin`, malformed referer, loopback without any origin signal) keeps its previous verdict. Regression tests `ORIGIN-E1`–`ORIGIN-E8` cover all eight cells of the matrix.

### Verified

- `test/origin-electron-forward.test.js` reproduces the desktop header shape against the real handler: red before the fix (E1 → 403), green after (8/8).
- End to end on a running desktop host: `Referer: dsh-app://app/` with no origin → `GET /odoo-backup/servers` 200, `POST /odoo-backup/save-servers` 200 and the profile patch file actually updated.
- Full suite: 659 tests pass.

## [0.2.0] — 2026-11-16

**Renamed to `dsh-odoo-backup`; Odoo 20 verified — same-major backup/restore only.**

### Changed

- Package, repository and install spec renamed `dsh-odoo19-backup` → `dsh-odoo-backup`. Runtime entry id (`odoo-backup`), UI route prefix and settings-section id are unchanged, so existing servers, passphrase and settings survive the upgrade — uninstall the old bundle first, then install the new one.
- Both READMEs now state the support matrix explicitly: **Odoo 19 and Odoo 20 are supported; backup and restore must stay within the same major version. Cross-major restore (19 ↔ 20) is not supported** and is refused by the precheck version gate with both versions named.
- Settings label simplified: `Odoo19 备份与恢复` → `Odoo 备份与恢复`, `Odoo19 Backup & Restore` → `Odoo Backup & Restore`; page subtitle and tool descriptions no longer imply Odoo-19-only.
- Version gate documented as major-version-scoped (19→19 and 20→20 pass, 19 ↔ 20 refused); comment/message wording generalized from “19 → 20” to “cross-major (e.g. 19 ↔ 20)”.

### Verified

- Reported by the operator: Odoo 20 backup and restore exercised on a real Odoo 20 instance (same major version).
- Regression added: `20.0 → 20.0` passes as `same-major`; `20.0 → 19.0` refused as `cross-major`; 19→19 and 19→20 behaviour unchanged.
- Rename contract tests (package name, client id, locale title, publish scripts, READMEs, CHANGELOGs) all green.
## [0.1.27] — 2026-11-12

**Chunked SCP downloads finally have a timeout and real progress: a wedged transfer now fails instead of silently sitting at 64% forever.**

### Background (2026-11-12 production incident: backup stalled mid-download with no error)

A backup of `toogel` (47.121.205.143) was started:

- 16:34:19 task created; 16:36 the remote dump/pack/split finished (6 chunks, 590,888,960 B).
- 16:40:59 chunk 1 (100 MiB) downloaded and passed its SHA-256 check (progress 64%).
- **After that, chunk 2 never moved a single byte. `transfer-state.json` was never written again,
  and the UI sat at 64% without reporting any error.**
- 16:43:19 DSH's auto-updater tried to install rc.2 and failed (`MoveFileExW` error 32, `K:\DSH` in use).
- 16:47:27 DSH restarted → the `scp` child spawned in the host process was killed with it → the task
  stayed `running` (non-terminal) forever, the server lock stayed fail-closed, and the user could not
  simply retry.

The root cause is an **asymmetry between the two download paths**:

| Path | Timeout | Process kill | Progress |
|:--|:--|:--|:--|
| Single-file `scpDownload` (`lib/backup.js`) | ✅ `setTimeout` | ✅ `kill('SIGKILL')` | ✅ polls local file growth every 2s |
| Chunked `realScp` (`lib/chunk-transfer.js`) | ❌ | ❌ | ❌ only `child.on('close')` |

Production backup packages are consistently ~590 MB, so they **always take the chunked path** —
precisely the path with no guardrails. Worse: **`transferTimeoutMs` was a dead config** — defined only
in `index.js`'s schema (default 3600000, described as "transfer timeout (ms)") with **no consumer
anywhere in the plugin**. Users believed they had a 1-hour transfer timeout; it never took effect.

### Fixed

- **`realScp` in `lib/chunk-transfer.js`**: the three mechanisms already proven in `scpDownload` are
  now reused — `timeoutMs` rejects after `kill('SIGKILL')` (message contains "timeout"); `onProgress`
  reports **real local file growth** (no percentage is invented when `expectedBytes` is unknown);
  and success / non-zero exit / timeout all funnel through a single `finish()` that clears every timer
  (no leaks).
- **`downloadAll`**: forwards `timeoutMs`, per-chunk `expectedBytes` and the in-chunk `onProgress` to
  scp, translating per-chunk byte growth into overall progress. **Intermediate `downloadedBytes` is
  monotonic and always < totalBytes; `percent` is capped at 99% and only reaches 100% once every chunk
  is `verified`** (no fake completion).
- **`lib/backup.js`**: `runBackup` accepts `transferTimeoutMs` and passes it to `downloadAll`.
- **`lib/service.js`**: `backup()` consumes `config.transferTimeoutMs`, falling back to 3600000 for
  missing/invalid values. **The dead config is now wired end to end.**

### Tests

**646 / 646 passing, 0 failing** (baseline 632 + 14 new).

New `test/chunk-timeout-progress.test.js` (9 cases, CTP-1..9): timeout kills and rejects with the
expected message; non-zero exit carries the exit code; polling must stop after success and after
timeout; real file growth produces multiple progress reports; unknown total size invents nothing;
parameter pass-through; intermediate states exist; an in-chunk over-report does not change the final
state.

New `test/transfer-timeout-wiring.test.js` (4 cases, CTW-1..4): the full config → service → runBackup
→ downloadAll chain, including the "unset falls back to 1 hour" case. Verified by mutation testing
(reverting the wiring to the old code makes them fail), so they are not false greens.

Also synced 2 stale assertions left behind by the 0.1.27 restore-path changes:
`buildTempRestoreScript` no longer passes `-n` by default (added a case that `neutralize:true` does),
and the V8 check uses `curl -sL` so it must match "follows redirects" rather than a literal `-L`.

### Compatibility

**Zero breakage**: manifest format, chunk naming, SHA-256 verification, resumable download
(`findResumableBackup`), the server lock (`server-lock.json`), the six-state machine and the restore
flow are all unchanged. This release does not add boot-time auto-resume and does not refactor the
state machine.

### Known limitations

- **A restart does not automatically reattach a partially downloaded task**: resuming is still
  triggered by the user re-initiating a backup (`findResumableBackup` scans `manifest.json` plus the
  chunk files already on disk). That is by design, not a defect.
- **A task left `running` across a restart still keeps the lock fail-closed**: it must be resolved
  explicitly via `/task-cancel` (the `server` parameter takes the **server name**, not the
  serverConfigId) or `/task-lock/confirm-stale`.
- The timeout is **per chunk** (1 hour by default), not a "no bytes for N seconds" silent watchdog.
  The progress heartbeat improves observability only; it does not change timeout semantics.

### Security / unchanged

Authorization, the host fingerprint gate, encryption (mandatory R10), confirmToken, the neutralize
option and the version gate are untouched.

---

## [0.1.26] — 2026-11-11

**Fix the V7 probe: it was missing the DB connection parameters and silently produced no result.**

### Background
0.1.25 moved V7 to "read `ir.attachment.raw` inside Odoo, compare sha1 with the filestore filename" — correct idea, but the generated shell command omitted `--db_host/--db_user/--db_password`. Inside the container `odoo shell` then fell back to a local unix socket (`/var/run/postgresql/.s.PGSQL.5432`), failed immediately, and because the block ends with `grep … || true` the failure left **no output at all** — the parser therefore reported `附件校验未返回结果`.

Verified by hand: with the connection parameters present the same probe returns `V7_SHA == V7_NAME` (140688 bytes), and a full `verifyInstance` run against the real temporary database now passes **V1–V7**.

### Fixed
- `lib/verify.js` V7: explicit `--db_host/--db_user/--db_password` from the container environment.
- V6HTTP informational probe no longer concatenates a stray `000` when curl already produced a status code (`/|302|00` instead of `/|302000|00`).

### Tests
**615 / 615**. Real-machine verification before release (`verifyInstance` against `tg-odoo-restore-20261111055448`):
`PASS V1 / V2 (167 = baseline) / V3 / V4 (缺失=0) / V5 / V6 (167 模块全部可载入) / V7 (sha1 匹配, 140688 字节)`.

### Security / unchanged
Verification-only change; no authorization, encryption, token or state-machine changes.

---
## [0.1.25] — 2026-11-11

**V6/V7 verification now asks Odoo itself instead of guessing HTTP routes — and V6 checks the failure class it was meant to catch.**

### Background (blocked restores on the rebuilt target)
After 0.1.24 the restore finally reached verification and failed with `临时环境验证失败：V6 站点可访问, V7 附件内容寻址`, even though the temporary database was healthy (167 installed modules) and every custom module had been deployed.

Evidence from the target:

- The container **had** been restarted by the new 0.1.23 stage (`StartedAt` moved to 13:44:10), and `website_clarity` was loaded — `'clarity_project_id' in env['website']._fields` → `True`.
- `GET /` returned **303**, `/shop` → **404**, and `/web/content/<id>` → a 299-byte error page. V6 demanded HTTP 200 with >10 KB, V7 compared a downloaded file's sha1. Both probes also ran **without a `?db=` parameter**, so they hit whatever database the host header resolved to — on this deployment `dbfilter` is commented out, so that was an empty database, not the temp DB.

So the verification was measuring the wrong thing: deployment-specific redirect routes and the wrong database.

### Changed
- **V6 — "模块代码已载入"**: run `odoo shell` inside the container against the temp DB and `importlib.import_module("odoo.addons.<module>")` for every installed module; any module that fails to import is reported by name. This is exactly the "code deployed after process start" class the check exists for, and it needs no HTTP or request context. (An earlier attempt to render `web.login_layout` failed with `KeyError: 'website'` — templates need a request; probing through the template was the wrong instrument.)
- **V7 — "附件内容寻址"**: read `ir.attachment.raw` inside Odoo and compare its sha1 with the filestore filename. No `/web/content` routing involved.
- HTTP status probes are kept as **informational** text in the V6 detail (`HTTP 参考：…`), never gating.
- `odoo shell` is invoked with explicit `--db_host/--db_user/--db_password` from the container env — without them it tries a local unix socket and fails.

### Tests
**615 / 615** (baseline 608 + 11: `V6-P1..P3` module-code check incl. named failures, `V7-P1..P4` attachment sha1, `RS-1..5` from 0.1.23 remain). Verified against the real target before release: `MODCHECK_TOTAL=167`, `MODCHECK_BAD=none`, `V7_SHA` == `V7_NAME` (140688 bytes).

### Security / unchanged
No change to authorization, encryption, tokens, deploy/restart, or the switch/rollback state machine. Verification only became more truthful.

---
## [0.1.24] — 2026-11-11

**Fix: the configured `dbName` never reached discovery (it was stripped by `serverConnection`), so restores on a host with a commented-out `dbfilter` were refused.**

### Background (blocked the first real restore after 0.1.23)
The restore was refused with:

```
无法确定目标数据库名：该服务器的 odoo.conf 未设置有效的 dbfilter（可能被注释或为 .*），
插件不会猜测要覆盖哪个库。请在「服务器」页把该服务器的「数据库名」填成实际库名后重试。
```

…even though the server **did** have `dbName: tg-odoo` configured. `requireTrusted()` returned `serverConnection(fullEntry)`, which deliberately keeps only SSH fields — so `dbName`, `odooContainer`, `pgContainer`, `addonsPath`, `dataPath` were all dropped before `discover()` ran. With the container's `dbfilter` commented out, `resolveDbName()` had nothing to fall back on and returned empty. This was already noted as a known limitation in the 0.1.19 entry ("`serverConnection()` still strips `dbName`, so a configured fallback db name never reaches auto-discovery").

### Fixed
- `lib/service.js` `requireTrusted()`: the **fingerprint gate still receives the connection-only projection** (SSH code must not see plugin fields), but the function now returns the **full config entry**, so `discover()` / `runRestore()` see `dbName` and the container/path hints.

### Tests
**608 / 608** (baseline 605 + 3: `SVC-SRV-1` asserts `discover` receives `dbName` and `odooContainer`; `SVC-SRV-2` asserts `guardHostKey` still receives a connection-only object — no config leakage into the SSH layer; `SVC-SRV-3` asserts `runRestore` receives the configured `dbName` through the dbfilter-missing path).

### Security / unchanged
No weakening: the host-key gate is still fed exactly the same connection projection, and no credentials or config-only fields are exposed to SSH. Only the in-process object passed to discovery changed.

---
## [0.1.23] — 2026-11-11

**Restore now restarts Odoo after deploying addons/pydeps — otherwise the just-deployed modules are never imported.**

### Background (real failure on `new.toogel.cn`, fresh deployment)
The restore reached the temp-database verification and failed with `临时环境验证失败：V6 站点可访问`. Evidence from the target:

- `GET /` and `/web/login` returned **500** with
  `QWebError: AttributeError: 'website' object has no attribute 'clarity_project_id'`.
- The DB references module `website_clarity` (installed, `19.0.1.0.0`) and its field.
- `/mnt/extra-addons/website_clarity` **was present on disk** (23 modules deployed) — so deployment worked.
- But Odoo only imports module Python **at process start**; the container started at 11:59 and the deploy happened at 12:04, so the running process had no `website_clarity` models → template render failed.

The 0.1.14 fix got the ordering right (deploy addons *before* the DB) but missed that the Odoo **process** must be restarted to see new code. On the long-lived target this never surfaced; a freshly created container exposes it immediately.

### Added
- `lib/restore.js`: `buildRestartOdooScript()`, `parseRestartResult()`, `shouldRestartAfterDeploy()` and stage A0b `phaseRestartOdoo()` — `docker restart` the Odoo container, then poll `/web/login` (60 × 2 s) until it answers. Runs **only when the deploy actually placed addons or pydeps** (no pointless downtime) and fails closed with a clear message if the container does not come back.
- Progress messages say it plainly: "正在重启 Odoo 以载入新部署的模块（期间站点短暂不可访问）".
- `lib/diagnose.js`: new pattern for `object has no attribute` / `QWebError` / `Some modules are not loaded` → explains the "code deployed after start" cause and points at the restart.

### Tests
**605 / 605** (baseline 599 + 6: `RS-1..5` restart script/parse/gating, `DIAG-9` for the missing-module signature).

### Security / unchanged
No change to authorization, encryption, tokens, the switch/rollback state machine or DB handling. The restart happens after deployment and before the DB is touched.

---
## [0.1.22] — 2026-11-11

**Fix a regression 0.1.21 introduced: re-attaching credentials threw on a getter-only property.**

### Background (hit by the user on the first real restore after 0.1.21)
Starting a restore failed instantly with:

```
失败：Cannot set property credentials of #<Object> which has only a getter
```

0.1.21 restored the live `credentials` getter onto the dependency bag (so late `ctx.inject(['credentials'])` becomes visible), but that property has **no setter**. The Host routes call `service.attachCredentials(credentials)` at the start of every request, which does `d.credentials = credentials` — illegal on a getter-only property in strict mode (ESM is always strict). So every UI request through `/precheck`, `/restore`, `/backup` … threw before touching anything.

This is the third occurrence of the same underlying mistake (0.1.15 `.volatile()` snapshot, 0.1.21 getter snapshot, now a write to a getter): **treating a live reference as a plain value at a boundary — this time in the write direction.**

### Fixed
- `lib/service.js`: a getter-only dependency is installed with a companion setter that writes to a shadow slot; the getter returns the live reference when present and falls back to the shadow value otherwise. `attachCredentials()` therefore works without weakening late binding.

### Tests
**599 / 599** (baseline 597 + 2: `SVC-CRED-3` attaches credentials on a getter-only dep and then proves the attached credential is actually used; `SVC-CRED-4` ignores null/invalid arguments without disturbing the existing reference). `SVC-CRED-3` reproduces the exact production message before the fix.

### Security / unchanged
No change to credential storage, encryption, host-key gating, tokens or the restore state machine. This only makes the injection channel writable again.

---
## [0.1.21] — 2026-11-11

**Fix: a `deps` getter was snapshotted at service creation, so credentials injected later were invisible to the agent tools.**

### Background (found while verifying 0.1.20 on the real machine)
0.1.20's version gate reported `源（备份包）：(未知)` for a package whose `MANIFEST.source.odooVersion` is `19.0-20260619` — read straight from the same file it printed `19.0-20260619`. The gate fell back to "unknown → allow with warning" instead of refusing the 19→20 pair.

Root cause: `createService()` builds its dependency bag as `{ ...defaults, ...deps }`. Spreading **evaluates getters immediately**, so `index.js`'s `get credentials() { return credsRef.current; }` — the deliberate late-binding channel for `ctx.inject(['credentials'])` — was frozen to `undefined` at creation time. The UI routes were unaffected because they call `service.attachCredentials(credentials)` on every request; the agent-tool path has no such hook, so `requirePassphrase()` threw "凭证服务不可用" and every package the tools read came back version-less.

This is the same class of bug as the 0.1.15 `.volatile()` snapshot: **a live reference silently became a frozen value at a spread boundary.**

### Fixed
- `lib/service.js`: after the spread, own-property getters/setters from `deps` are re-installed with their original descriptors, so late injection is visible. Plain values behave exactly as before.

### Tests
**597 / 597** (baseline 595 + 2: `SVC-CRED-1` injects credentials *after* creation and asserts the very next call sees them; `SVC-CRED-2` re-reads after the value changes, and also covers a getter defined after the spread). `SVC-CRED-1` fails with the production message "凭证服务不可用（ctx.credentials 未注入）" before the fix.

### Security / unchanged
No change to credential storage, R10 encryption, host-key gating, tokens or the restore state machine. The fix only makes an existing lazily-injected service actually reach the code that needs it.

---
## [0.1.20] — 2026-11-11

**Restore is now gated by the Odoo version *before* any remote work, and every failure explains itself.**

### Background (real failure, reported by the user)
A restore of an Odoo-19 backup (`tg-odoo`, from `toogel` / `19.0-20260619`) onto `new.toogel.cn` failed with a raw, opaque dump:

```
odoo db load 失败 (rc=1)：... neutralize.py", line 47 ... 
psycopg2.errors.UndefinedColumn: column "is_live" of relation "payment_provider" does not exist
```

Two independent defects were behind it:

1. **The version gate was dead code.** `lib/verify.js`'s `checkVersionCompatible()` existed and was unit-tested, but **nothing in the restore path ever called it**. The README promised "cross-major restore (19 → 20) is refused by design"; in reality nothing refused it. The target turned out to be **Odoo 20** (`20.0-20261102`, image `odoo:20.0`), so Odoo 20's own `payment/data/neutralize.sql` (`UPDATE payment_provider SET is_live = False`) ran against an Odoo-19 schema that has no such column, and `odoo db load -n` died mid-restore.
2. **Failures were black-box.** The user's words: "当备份或者恢复过程中有问题，应该有提示，然后再报失败，不能直接报失败" — a raw stack trace tells the operator nothing about what to do next.

### Added
- `lib/version-gate.js`: compares the backup's `MANIFEST.source.odooVersion` with the target's discovered `odooVersion`. Cross-major → **refused before any remote write**, with both versions, the reason, and two concrete options (same-major target, or treat 19→20 as an upgrade project). Unknown version → allowed **with an explicit warning** (an old package without `odooVersion` must not be permanently un-restorable).
- `lib/diagnose.js`: pattern-based failure explanation. Known failure modes (neutralize/schema mismatch, DB already exists, disk full, SSH host-key vs SSH auth, DB unreachable, timeout) are rendered as `原始错误 + 【诊断】原因 + 【建议】下一步`; unknown errors pass through **verbatim** (never disguised as a known cause).
- Precheck now surfaces the verdict: `GET /precheck` returns `sourceVersion` / `targetVersion` / `versionCheck` / `versionWarning`, and answers **409** when the versions are provably incompatible (no `confirmToken` is issued, so a doomed restore cannot be confirmed). The `odoo_restore` agent tool does the same and prints `源（备份包）：… 目标机：…` in its render.
- Restore tab shows the version line before starting (`19.0-20260619 → 19.0-20261102（同大版本）`).

### Fixed
- `lib/service.js` `runGuarded` (and the no-stateDir branch) stores the explained text in the task state and rethrows it, so both the UI and the agent tool show cause + suggestion on failure.
- `lib/server-lock.js` `saveAll`: a concurrent `rename` could throw `ENOENT` when the state directory is removed mid-write (surfaced as a flaky concurrency test). The lock is a pointer, not the source of truth, so this now degrades gracefully instead of failing the operation.

### Tests
**595 / 595** (baseline 577 + 18: `DIAG-1..8`, `VG-1..6`, `SVC-VG-1/2`, `SVC-DIAG-3/4`). `SVC-VG-1` asserts `runRestore` is **never called** on a cross-major pair; `SVC-DIAG-3` asserts the exact production text now carries `【诊断】` and `【建议】`; `SVC-DIAG-4` asserts unknown errors stay verbatim.

### Security / unchanged
No change to `guardHostKey` / `pinnedFingerprint`, R10 encryption, passphrase credentials, `confirmToken` semantics, the restore state machine, or any authorization boundary. This release only adds a pre-flight refusal and human-readable explanations.

---

## [0.1.19] — 2026-11-11

**Safety convergence: tool output must be lossless-JSON safe, and the neutralize card no longer offers actions while the target state is unknown.**

### Background
Live troubleshooting on 2026-11-11 exposed three independent defects around the agent-tool output
contract and the neutralize card:

1. `discover()` assembled `note: undefined` whenever instances were found. DSH's lossless-JSON
   validation rejects `undefined` values, so a **successful** discovery died with
   "value is not lossless JSON" while a failed connection (string note) returned normally —
   "failure works, success errors". `lib/imports.js` had the same `error: ... : undefined` pattern.
2. The neutralize card rendered for every configured server (production included), and its two
   action buttons rendered regardless of whether the neutralize status could be read. Production
   stayed safe only because status reads happened to fail — an accident, not a design.
3. `/neutralize-status` answered `send(200, { ok: true, ...status })`; a failed parse
   (`{ ok: false, reason }`) overwrote `ok` and carried no `error` field, so the client could only
   show the useless "HTTP 200".

### Fixed
- `lib/discover.js` / `lib/imports.js`: optional `note`/`error` keys are provided via conditional
  spread — no key when there is nothing to say. Lossless-JSON safe by construction.
- `client.js`: the neutralize action buttons are wrapped in `statusKnown`
  (`!st.err && stat && stat.ok !== false`). With an unknown state the card shows only the error and
  a refresh button — no "Keep neutralize", no "Release (take over production)".
- `index.js` `/neutralize-status`: an unreadable status is now a 400 carrying the real reason,
  instead of a 200 with a swallowed `ok:false`.
- `index.js` `/neutralize-apply` (release): re-validates `status.ok` after token verification,
  closing the precheck→apply window in which a degraded status previously still allowed the SQL.

### Tests
**577 / 577**. New: `LOSSJSON-1..4` (output-contract suite incl. helper self-check),
`NEUROUTE-9/10` (unreadable-status gates on status/apply), `NEUUI-9` (no action buttons while
state is unknown).

### Known limits (documented, deliberately not bundled here)
- "Restore-target" semantics are currently approximated by "status readable". A persistent
  restore-task record as an explicit server-side authorization boundary is planned for 0.1.20.
- `serverConnection()` still strips `dbName`, so a configured fallback db name never reaches
  auto-discovery (pre-existing, tracked separately).

---

## [0.1.18] — 2026-11-11

**Fixes a regression that 0.1.17's own runtime verification exposed: after a restart, a page refresh no longer showed the most recent terminal state.**

### Background
With the per-server `transfer-state.json` layout introduced in 0.1.17, the parameterless `/status`
(the settings card's default poll) returned only **active** states (`running`/`paused`) and
`taskId: null` once everything had finished. Inside the same Host process this was invisible
(the in-memory pointer still named that server), but after a DSH restart plus a page refresh the
previous `completed` could never be shown again — violating spec §6.1 ("after a refresh the UI reads
that file and correctly restores the final state; completed/failed/cancelled are persisted and never
fall back to 0% or 'in progress'").

### Fixed
- `lib/service.js`'s parameterless `status()`: take the active state with the newest `updatedAt`
  first (so a just-finished terminal state cannot mask a running task), then fall back to the newest
  terminal state when nothing is active. `running` is still strictly `status === 'running'`, so a
  terminal state is never reported as in progress.
- Legacy global-file ownership filtering is unchanged (`serverConfigId` mismatches are skipped).

### Tests
**570 / 570**. `V17-S3` now asserts that a parameterless `status()` after a restart returns some
server's real terminal state with `running === false` — the direct guard for this regression.
---

## [0.1.17] — 2026-11-11

**Task-status polling fix + per-server state isolation.**

### Background (real-machine defect)
Backups ran fine, yet the UI showed **no progress bar** after clicking "start backup"; leaving the plugin settings page and re-entering was the only way to make it appear.

Two client defects combined, both resting on one premise: `transfer-state.json` is never cleaned up (terminal states linger).

1. **Polling stopped at terminal state**: the first poll after mount read the stale `completed` from disk and immediately cleared the interval, so `/status` was never fetched again — while the new task's `running`/`percent` sat unread on disk.
2. **Stale terminal state blocked the new task**: even with polling alive, the takeover guard (`prev.taskId === data.taskId || !terminal.includes(prev.status)`) refused to accept the new taskId because the previous round was terminal.

The server side was always correct: `progressReporter` atomically persists every progress event. The defect lived purely in the client's consumption of that state.

### Fixed (scope per the user's ruling)
- **Removed the terminal-state polling stop**: polling now stops only on unmount; a 1.5 s local request is cheap and self-healing.
- **Fixed cross-taskId takeover**: a new task takes over after comparing parseable `updatedAt`; when timestamps are missing/invalid, a stale terminal state no longer suppresses a new task indefinitely.
- **Out-of-order guard**: a monotonically increasing request sequence number (`pollSeq`) discards late responses so they can never overwrite confirmed newer data.
- **Clear stale terminal display on start**: clicking backup/restore immediately drops the previous terminal bar.
- **Per-server state isolation**: `<stateDir>/<serverConfigId>/transfer-state.json` replaces the single global file. Two concurrent server backups no longer overwrite each other's state. The lock key is upgraded to the stable `serverConfigId` (digest over `host/port/user/sshConfigAlias`, **excluding the renameable `name`**), so renaming a server keeps its task ownership, lock and state directory.
- **Legacy global state file read for compatibility only**: it is read back only when its `serverConfigId` matches the requester (or the field is absent, i.e. unclaimed); it is never copied into every server's state, never deleted, and never auto-migrated.

### Explicitly out of scope (deferred by the ruling)
- HTTP 202 async execution, WebSocket/SSE push: deferred.
- Automatic cleanup of terminal state files: not done (a lingering terminal state is harmless now that polling no longer depends on it).

### Tests
**570 / 570** (559 baseline + 11 new: `V17-C1..C4` for client polling/takeover/ordering, `V17-S1..S7` for per-server isolation, two-server concurrency, rename stability, legacy-file compatibility, and `status(server)` restart recovery). The existing `SVC-1..SVC-6` now read the per-server directory and all pass.
---

## [0.1.16] — 2026-11-10

**Agent-tool output contract fix: `listServers` returned a bare array while `output.schema` declares `type: object`.**

### Background (real-machine defect, released minutes after 0.1.15)
With the volatile fix in place, `odoo_backup { action: "listServers" }` got past the crash but then failed one layer later:

```
Error: tool "odoo_backup" returned invalid output: "value" must be an object
```

The Host validates a tool result against its own `output.schema`, and `odoo_backup` declares `type: object` — but the `listServers` branch returned a plain array. The crash in 0.1.14 had masked this: the code never got as far as the output validator. Every other action already returned an object (the service results), so `listServers` was the only offender.

### Fixed
- `lib/tools.js`: `listServers` now returns `{ ok: true, servers: [...] }` — same shape as the other actions and consistent with the declared schema.
- `render` for `listServers` reads `value.servers` (still tolerates a legacy bare array) and keeps the empty-state text.

### Tests
**559 / 559** (baseline 557 + `TOOLVOL-7` object-shape contract against `output.schema.type`, `TOOLVOL-8` render over the object shape and the empty list). `TOOLVOL-1/5/6` and `odoo_backup: listServers 只暴露非敏感字段` were updated to the object shape and failed first, which is what made the contract violation visible. `node --check` 30/30 files.

### Security / unchanged
No change to authorization, encryption, `confirmToken`, the restore state machine, or any Host route.

---

## [0.1.15] — 2026-11-10

**Agent-tool crash fix: `Config.servers` is a `.volatile()` live reference (`{ get() }`) at runtime, and `lib/tools.js` read it as a plain array.**

### Background (real-machine defect)
Right after v0.1.14 was installed from its GitHub pin, both Agent tools failed on their first real call:
- `odoo_backup { action: "listServers" }` → `((intermediate value) ?? []).map is not a function`
- `odoo_backup { action: "test", server: "toogel" }` → `list.find is not a function`

Root cause: `Config.servers` carries `.volatile()` (it is the only kind of field `dsh-settings` allows to be written at runtime), so at runtime the value is a `{ get(): T }` live reference, not an array. The Host route layer already unwrapped it everywhere (`v0.1.13` fixed exactly this class of bug in `/precheck`), but `lib/tools.js` — `findServer()` and the `listServers` branch — still did `config?.servers ?? []` and then called `.find()` / `.map()` on the wrapper. Every action of both tools goes through `requireServer()`, so **the whole Agent-tool path was unusable** while the Settings page kept working fine (it goes through HTTP routes).

Why the suite stayed green: unit tests injected plain arrays, so the volatile wrapper was never exercised.

### Fixed
- `lib/config-value.js` (new): `unwrapVolatile()` moved out of `index.js` (so the tool layer can import it without a circular dependency) plus `unwrapVolatileList()`, which guarantees an array.
- `lib/tools.js`: `findServer()` and the `listServers` branch now go through `unwrapVolatileList(config?.servers)`; a missing/empty field still yields `[]` instead of throwing.
- `index.js`: imports `unwrapVolatile` from `lib/config-value.js` and re-exports it, so every existing call site and source-matching test is unchanged.

### Tests
**557 / 557** (baseline 551 + 6 new `TOOLVOL-1..6`: volatile `listServers`, volatile server resolution for other actions, unknown server still rejected, `odoo_restore precheck` under a volatile config, plain-array regression, and missing/empty `servers`). The new tests reproduce the production messages verbatim (`list.find is not a function`, `((intermediate value) ?? []).map is not a function`) before the fix, and pass after it. `node --check` 30/30 files.

### Security / unchanged
No change to `requireTrusted`/`guardHostKey`/`pinnedFingerprint`, R10 encryption, Passphrase Credentials, `confirmToken` semantics, the restore state machine, or any Host route. Only how the tool layer reads a config field changed.

---

## [0.1.14] — 2026-11-09

**Restore-package path usability fix: a pasted quoted path no longer fails with "package does not exist", and the verified final `.tar.enc` path is backfilled after a successful backup.**

**UI host migration: the whole operation UI moved from the installed-plugin config card to a dedicated page in DSH's native Settings.**

### Settings host migration
- Registration host changed from `plugins.bundle.config` (config card inside Installed Plugins) to `settings.section` (native Settings page, `id: odoo-backup`, `order: 210`), plus a matching `settings.section.icon` navigation icon.
- The old entry is gone: `apply` no longer registers `plugins.bundle.config`, so one feature has exactly one entrance.
- The page keeps the original three tabs (Servers / Backup / Restore) and every existing capability: server CRUD, SSH fingerprint trust, connection test, Passphrase Credentials, local backup directory, backup with real progress, resumable chunked transfer, task cancel, server mutex, restore precheck and execution, last-backup backfill.
- Zero backend change: `lib/service.js`, `lib/backup.js`, `lib/restore.js`, `lib/task-state.js`, `lib/server-lock.js`, `lib/crypto.js`, `lib/knownhosts.js` and every `index.js` route are untouched.
- Interface basis (verified against the installed build): `settings.section` is a list-kind, root-scope slot whose registrations take `{ id, order, label }` and whose components receive `{ close }`; both `slots.inject` and `register` return disposers, and re-mounting disposes first so a refresh never duplicates the entry.
- Added the `settings.nav` locale keys (zh: Odoo19 备份与恢复 / en: Odoo19 Backup & Restore).

### Background (real-machine defect)
Copying a path out of logs/JSON brings its surrounding quotes (`"K:\Backup\odoo\...\odoo-backup-202609.tar"`), or users pick the plaintext `.tar` intermediate inside the chunk working directory. Restore then fails with `备份包不存在："K:\..."`. Root cause: all four entries passed the input straight to `stat()` — quotes were never stripped, and nothing told the user which artifact is the final one.

### Added
- `lib/restore-path.js`: `normalizeRestorePath()` pure helper — trims surrounding whitespace, removes **exactly one** fully matched pair of ASCII double quotes, converts `/` to `\` on Windows. One-sided or mismatched quotes are preserved; the path is never guessed.
- `lib/completed-package.js`: `resolveLastBackup()` reads the on-disk `completed.json` and returns the authoritative `localPath` only when `completed===true`, the path ends in `.tar.enc`, the file exists and is non-empty, and `detectFormat()` confirms encryption. Otherwise backfill is refused (**the plaintext `.tar` in the chunk directory is never backfilled**).
- Host route `GET /odoo-backup/last-backup`: derives the path from disk plus server-side validation only, never from a client-supplied path.
- Restore tab explicitly states the correct format (`.tar.enc`), warns against the chunk-directory intermediate `.tar`, and asks the user to confirm the backup time point and target database; the placeholder now shows a real `.tar.enc` example.

### Changed
- Restore entries normalize uniformly: `service.restore`, the `odoo_restore` Agent tool, Host `/precheck` and `/restore`, and the Client restore button all reuse the same rule (the Client keeps an inline equivalent because the two halves have isolated module scopes).
- The `confirmToken` binding now uses the normalized path, so a quoted `precheck` pairs with an unquoted `restore` — while switching to a **different package is still rejected**.
- After a successful backup the UI calls `/last-backup` to backfill the restore input; it is called only when the backend confirms success, never on failure/cancel, and never overwrites a user-entered path.
- The original existence, format and encryption checks still run after normalization, in the same order.

### Security / unchanged
`requireTrusted`/`guardHostKey`/`pinnedFingerprint`, R10 `encryptFile`/`decryptFile`, Passphrase Credentials, the one-time 5-minute target-bound `confirmToken`, plaintext-package refusal, and the `runRestore()` verify-then-switch state machine are **all unchanged**. Path normalization only changes the string representation, never the checks.

### Tests
**410 / 410** (baseline 377 + 33 new: `PATH-1..11` normalization edges, `CP-1..9` `completed.json` validation and backfill refusal, `FLOW-1..12` cross-entry consistency and security invariants, `FILL-1..3` behavior-level backfill). `FILL-1` was proven effective by temporarily removing the backfill (fails) and restoring it (passes); the full suite shows no regressions.

---

## [0.1.13] — 2026-11-09

**SCP chunked transfer, resumable downloads, unified task state, P0 server mutex, real progress bars.**

### Added
- `lib/chunks.js`: planChunks (100 MiB chunks, ≥100 MiB threshold), Manifest, SHA-256 chunk/full verification, assemble-order guards.
- `lib/chunk-transfer.js`: remote `split` → per-part SCP via `buildScpArgs` → tmp → size+SHA verify → atomic rename → resume by re-verifying real files → assemble → full SHA check. Only after all checks does the existing `encryptFile` run (R10 timing/format/restore entry unchanged).
- `lib/chunk-control.js`: real pause/resume/retry/cancel (SCP child termination, single active executor per taskId).
- `lib/task-state.js`: `transfer-state.json` as the single persisted state source; six-state lifecycle (pending/running/paused/completed/failed/cancelled); taskId/kind isolation; atomic writes; `completed` only after backend confirmation.
- `lib/server-lock.js`: **P0 server-level mutex** — one backup/restore task per server; atomic acquire; lock tied to taskId/kind/status; released on terminal states; stale/corrupt locks on restart stay fail-closed until explicit confirmation. All execution entries (UI + Agent tools) go through it.
- `lib/backup-directory.js` + `backupDirectory` config: validate/create/writable probe, fail-closed, old tasks keep their recorded directory.
- Frontend: real progress bars for **backup and restore**, polling `/status` (disk state, not localStorage), network interruption ≠ failure, terminal-state stop, paused freeze, mutex-disabled buttons with reason, directory panel.
- `/status`, `/task-lock`, `/task-lock/confirm-stale`, `/backup-directory` routes.

### Security / unchanged
`guardHostKey`, `pinnedFingerprint`, `requireTrusted`, `buildScpArgs` safety options, R10 `encryptFile`/`decryptFile`, Passphrase Credentials, backup format, `detectFormat()`, `runRestore()` state machine, fail-closed. No password auth, no `accept-new`. SHA-256 verifies integrity only, not Manifest origin authenticity.

### Tests
**364 / 364** (70+ new v0.1.13 cases covering the 37-item spec matrix). Real-machine acceptance (≥500 MB, manual interrupt, DSH restart, no re-download of verified parts, restore entry) is recorded separately and is NOT claimed as passed by unit tests alone.

### Spec/source adjustments (recorded, minimum necessary for data safety)
1. `completed` uses the backend's `result.ok === true` as confirmation; chunk/encryption evidence is written by chunk-transfer and tightened in follow-up — no fake integrity flags.
2. `chunk-transfer` does **not** write its own `transfer-state.json`; state is returned to `service.progressReporter`, which writes the single disk state (avoids two contradictory sources).
3. On failure the remote tar/parts are **kept** for resume (old code deleted them), matching §13.
4. `backupDirectory` is `.volatile()` so the existing `settings.update` path can persist it (same mechanism as `servers`).

---

## [0.1.12] — 2026-11-07

**scp supports `sshConfigAlias`, and transfer progress is real.**

### Problem
A real backup of `toogel` (authenticated by `sshConfigAlias: toogel-vault`) succeeded over SSH but failed at the scp stage with `Permission denied (publickey,password)` — `scpDownload`/`scpUpload` only used `keyPath`, while `buildSshArgs` already supported aliases. Also the 563.8MB transfer showed `transferring 60%` for ~24 minutes with no progress.

### Added / Fixed
- `lib/ssh.js`: `buildScpArgs(server, {direction, remotePath, localPath})` — alias hosts use `<alias>:<path>` so `~/.ssh/config` supplies HostName/User/IdentityFile; `BatchMode=yes` and `StrictHostKeyChecking=yes` are always kept. `parseScpProgress()` and `computeTransferPercent(localBytes, expectedBytes)`.
- `backup.js` / `restore.js`: both scp paths now use `buildScpArgs` (no more hand-built `user@host`).
- `backup.js` `scpDownload`: progress comes from **polling the local file size** against the remote `outerSize` (OpenSSH's `%` meter only prints on a tty; our `spawn` uses pipes, so it would never fire). Percentage maps into the `transferring` phase (60–80%) with a `正在下载备份单元 N%` message; the timer/interval are cleaned up on success, error and timeout.

### Security
- No password auth, no `accept-new`, no changes to `guardHostKey`, fail-closed, R10, encryption, or the restore state machine. Alias trust still flows through the user's own `~/.ssh/config`.
- 12 new tests (SCP-1..12); **293 / 293** total.

---

## [0.1.11] — 2026-11-07

**Backup passphrase moves to the official DSH Credentials service.**

### Problem
"开始备份" was refused with "未配置加密口令…请先在插件设置页填写" — but that entry point **did not exist**: the custom card had no passphrase input, and the native settings page only renders `.volatile()` fields (`servers` only), so the passphrase was unfillable anywhere.

### Added
- `lib/service.js`: `requirePassphrase()` resolves `ODOO_BACKUP_PASSPHRASE` from the injected `credentials` service **on every execution** (no caching); backup and restore both use it; caller-supplied `opts.passphrase` no longer silently overrides the unified credential; leftover `config.passphrase` values are ignored.
- `index.js`: `POST /passphrase-status` (returns `{configured, source}` only — never the value), `POST /set-passphrase` (empty refused; response never echoes the value), `POST /unset-passphrase` (re-reads status after delete); `ctx.inject(['webServer','settings','credentials'])`.
- `client.js`: backup tab passphrase block (status line + `type="password"` input + 保存/更新/清除), loaded via `useEffect`; success clears the input only after the credential service confirms; failure keeps the input and shows the error; restore tab shows the shared status; offline-custody warning (losing the passphrase makes historical backups undecryptable).

### Security
- Passphrase never enters `cordis.patch.yml`, `/servers`, any status response, or logs (CRED-8/13/14 assertions). DSH Credentials store is `$DSH_HOME/.credentials.yaml` at `0600/0700` with owner-only checks — accepted explicitly as a permission-protected plaintext store, **not** an encrypted vault.
- R10 mandatory encryption, the encryption format, the restore state machine, `guardHostKey` and the `volatile` mechanism are unchanged. Fingerprint gate still refuses before any remote access; the passphrase check now runs first (it touches nothing remote).
- 14 new tests (CRED-1..14); **278 / 278** total.

---

## [0.1.10] — 2026-11-07

**Pick the private key with a file browser instead of typing its path.**

### Changed
- The trust panel's 「本机私钥路径」 manual text input is replaced by a **「选择私钥文件」** button backed by a hidden `<input type="file">`.
- On selection, the real absolute path is obtained through the official desktop bridge `globalThis.__DSH_HOST_PATHS__.pathFor(file)` (Electron `webUtils.getPathForFile`), then written back to the panel's `keyPath` state. The path is shown in a **read-only** display field.
- A **「手动输入路径」** fallback remains for non-desktop/browser environments where `getPathForFile` is unavailable; a clear inline message explains why.
- The hidden input is scoped with `data-trust-file-input="<server name>"` so multiple expanded panels never target the wrong input.

### Security
- **Only the path is taken.** The private key file is never read, uploaded, or placed in any API body — no `FileReader`, no `readAsText`, no file object in requests (asserted by `PICK-3`).
- `guardHostKey`'s three allow paths, fail-closed, `requireTrusted`, `/trust-host`, `/client-pubkey` (reads only `keyPath + '.pub'`) and the `volatile` config mechanism are **unchanged**.
- `PICK-1..6` regression tests; **265 / 265** total.

---

## [0.1.9] — 2026-11-07

**Self-service keyPath inside the trust panel** — fixes the onboarding dead end for every newly added host.

### Problem
On a fresh host (`new.toogel.cn` / `154.21.201.22`), the trust panel's **读取本机公钥 (Load local public key)** failed with "未配置 keyPath…请先填写私钥路径", but the panel had **no keyPath field** — users had to close the panel, click 编辑, fill the private-key path elsewhere, and reopen. This would recur for every new host.

### Fixed
- `TrustHostPanel` now has an inline **本机私钥路径 (local private key path)** input, pre-filled from the server's existing `keyPath` when any.
- `doLoadPubkey` uses the panel's `keyPath` value; when empty it shows an **inline** hint pointing at the field above instead of sending a failing API call.
- Panel copy now explicitly distinguishes the two opposite-direction public keys: the scan result is **服务器主机公钥** (server proves itself), while the key sent to the owner is **本插件客户端公钥** (we prove we hold the private key). No more confusion between the two.

### Security
- No changes to `guardHostKey`'s three allow paths, fail-closed, `requireTrusted`, `/trust-host`, `/client-pubkey` or the `volatile` config mechanism.
- `/client-pubkey` still reads **only** `keyPath + '.pub'`; the private key is never read, returned or logged.
- `UI-8..12` regression tests (incl. an explicit "security logic unchanged" assertion); **258 / 258** total.

### Verified
- Full suite 258/258; syntax clean; `RELEASE_BUILD=PASS`.
- `dsh-odoo19-backup-0.1.9.tgz` built with SHA256 recorded below.

---

## [0.1.8] — 2026-11-07

**SSH host secure onboarding experience** — first-time host trust and public-key authentication are now two clearly separated, self-service flows in the UI.

### Added
- `lib/trust.js`: `normalizeFp`, `verifyFingerprint` (SHA256 + key-type comparison), `confirmTrust` (re-checks host/port/user against the scan, rejects copy-of-scan-value), `applyTrust` (writes **only** `pinnedFingerprint`), `isTrustValid` (trust does not migrate to a changed target), `validatePublicKey`, `publicKeyPathOf` (only `.pub`), `fingerprintCommand`, and an **idempotent** `authorizedKeysCommand` (no overwrite, dedupe, chmod 700/600, self-check).
- Host routes: `POST /client-pubkey` (returns **only** the public key from `keyPath + '.pub'`; never reads/returns/logs the private key), `POST /trust-host` (re-scan → identity re-check → fingerprint/type comparison → update only `pinnedFingerprint` via `/save-servers`), and incremental fields on `/servers` (`keyPath` / `sshConfigAlias` / `pinnedFingerprint`).
- Client `TrustHostPanel`: per-server **信任主机 / 编辑 / 重新扫描** buttons, separate **主机身份** and **登录认证** status lines, the local public key, the idempotent install command, `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, an "owner-returned fingerprint" input, and a confirm button enabled only when the returned value matches the scan.

### Fixed
- Removed the misleading `action=pin` guidance: pinning `known_hosts` never wrote `pinnedFingerprint`, so following it could never establish trust. The refusal message now distinguishes host-identity verification from login authentication.
- `classifySshError` messages now separately describe auth failure (`Permission denied`), host-key failure, timeout and refused connections.

### Security
- Host-key verification and client public-key authentication remain **two independent mechanisms**; no automatic trust, no `known_hosts` as trust source, no private key in any API response or log.
- `guardHostKey`'s three allow paths, fail-closed, `requireTrusted` and the `volatile` config mechanism are **unchanged**.
- 27 new tests (TRUST-1..14, API-1..6, UI-1..7); **253 / 253** total.
- `/pin` route kept for old Agent callers but no longer exposed in the UI.

### Verified (real host)
- Correct fingerprint + correct public key → `/test` 200 `ok=true`; wrong fingerprint → 400 "host key mismatch, possible MITM"; wrong/unauthorized key → `Permission denied`/`Identity file not accessible` (auth error, not fingerprint error); existing `toogel` (sshConfigAlias) still 200 `ok=true`.

---

## [0.1.7] — 2026-11-06

**First public GitHub release. All identifiers lowercased; installable directly from GitHub.**

### Added
- Public repository `SamHo7524/dsh-odoo19-backup`, tag / Release `v0.1.7`, release tarball `dsh-odoo19-backup-0.1.7.tgz` (SHA256 `5adf7093929642aa3d129e99a9f1438503dee0e55ba0ace37d86bf5445dd2b97`), downloadable anonymously and hash-verified.
- Bilingual `README.md` / `README.zh-CN.md` and `CHANGELOG.md` / `CHANGELOG.zh-CN.md`.
- `LOWER-1..7` regression tests: full-repository scan for uppercase identifiers, package/patch/client/locale/build-script name consistency.

### Changed
- Package name `@local/DSH-ODOO19-Backup` → **`@local/dsh-odoo19-backup`**; locale titles, UI heading, console prefixes, tarball name, patch name and contract tests all lowercased.
- Profile installation switched from `link:` to **`github:SamHo7524/dsh-odoo19-backup#v0.1.7`**; verified `list_bundles` shows `enabled=true, installed=true` and `list_plugins` shows `fiberPhase: active` after a full DSH restart.
- Build script `manual-release-build.mjs` and release verifier rewritten/aligned to `0.1.7` after a batch-replace incident (see Fixed).

### Fixed
- **Batch-replace corruption**: a PowerShell array-expansion mistake applied a `d→s` substitution to three files (`node:`→`nose:`, `mkdir`→`mksir`, etc.). Rebuilt `manual-release-build.mjs`, precisely repaired `manual-release-verify.mjs` and the historical plan doc; syntax checks + full suite confirmed no damage.
- **GitHub install blockers**: removed a dead global git proxy (`127.0.0.1:7890`, port not listening) from `~/.gitconfig` (backup kept); removed three stale `node_modules/@local/` junctions with `cmd /c rmdir` (link only, workspace source intact); worked around a 5 s github-spec timeout by retrying; resolved the stale Loader path cache with a full DSH restart.

### Verified
- 226 / 226 unit tests, 0 failures; syntax checks clean; `RELEASE_BUILD=PASS`.
- Live Host after restart: `/servers` 200 (with `toogel` config preserved), `/fingerprint` 200 (real `ssh-ed25519 SHA256:oSJdaZy…`), `/test` 200 (Ubuntu 24.04.5 LTS / Docker 29.8.2).

---

## [0.1.6] — 2026-11-06

**Fingerprint-gate dead end and settings-form gap.**

### Added
- `service.fingerprint(name)` / `service.pin(name, fingerprint)` wired to the existing `lib/knownhosts.js` `scanHostKey` / `pinHostKey` (deps-injected; read-only scan bypasses `requireTrusted`).
- `odoo_backup` tool actions `fingerprint` / `pin` (+ `fingerprint` parameter).
- Host routes `POST /fingerprint` and `POST /pin` (400 on missing params, never mis-invokes service).
- Settings form fields `sshConfigAlias` / `pinnedFingerprint`, saved with the server; per-server **扫描指纹 (Scan fingerprint)** button that only displays fingerprints — no automatic pinning (manual verification is a security precondition).

### Fixed
- `guardHostKey`'s refusal message pointed at non-existent `action=fingerprint` / `action=pin`; rewritten to give two real paths: set `sshConfigAlias`, or scan → verify → pin → fill `pinnedFingerprint`. **Fail-closed behavior unchanged.**
- Five-task TDD plan (`docs/superpowers/plans/2026-11-06-fingerprint-flow.md`) executed task-by-task.

### Verified
- 219 / 219 tests; `/fingerprint` route live after restart.

---

## [0.1.5] — 2026-11-06

**`settings.update` volatile write gate.**

### Added
- `unwrapVolatile()` for reading `{ get(): T }` live references; `createService` now reads `servers` through a getter so a `settings.update` write takes effect immediately without restart.

### Fixed
- Live Host returned `400 {"ok":false,"error":"Plugin entry \"odoo-backup\" has no volatile fields"}`. Root cause: `dsh-settings` `write()` only permits paths under a `volatile` schema node (`volatileForm(schema) === undefined` → throw). Marked the `servers` field **`.volatile()`** (schemastery ≥ 3.18.3, matching `dsh-connect-workbuddy`'s `asVolatile()` pattern).
- Web route injection changed to `ctx.inject(['webServer','settings'], …)` to obtain the official settings service directly; handler no longer hand-assigns `config.servers` (would break the live reference).
- `SCHEMA-1..3` + `HANDLER-2` regression tests.

### Verified
- 202 / 202 tests; after restart `POST /save-servers` returned 200 and `/servers` reflected the saved server.

---

## [0.1.4] — 2026-11-06

**Reliable configuration write path.**

### Added
- Host route `POST /save-servers` → `ctx.settings.update('odoo-backup', { servers })` with array / non-empty-`name` validation and same-origin guard retained (cross-origin still 403).
- `HOST-1..3`, `CLIENT-1..2`, `HANDLER-1..5` regression tests.

### Changed
- Client `saveServers` now calls the Host route first; `configForms` is only a fallback. A missing `scope` no longer causes an early silent return — a visible `保存失败：…` is shown.

### Fixed
- Saving depended solely on guessing the front-end `configForms` namespace; a miss meant `scope` was never bound and the save silently did nothing.

---

## [0.1.3] — 2026-11-06

**Electron has no `window.prompt`.**

### Added
- Inline server form (name / host / user / keyPath + Save / Cancel) with required-field and duplicate-name checks.
- Inline restore-package path input (replacing `prompt` + `confirm`; the one-time `confirmToken` remains the stricter confirmation).
- A `ctx.inject(['configForms'], …)` waiter so a late-arriving service still binds `scope` and remounts the card — registration is never gated by it.
- `ADD-1..3`, `SCOPE-1..2`, `FORM-1..4` regression tests.

### Fixed
- **All `window.prompt` / `confirm` / `alert` calls removed.** Electron does not implement JS dialogs (they return `null`), so "Add server" silently did nothing — `if (!name) return`. Code now has zero such calls; only explanatory comments remain.

### Verified
- 189 / 189 tests.

---

## [0.1.2] — 2026-11-06

**React `useSyncExternalStore` crash.**

### Fixed
- `getSnapshot` returned a fresh `{}` when `scope` was absent, violating React's stable-reference requirement → `The result of getSnapshot should be cached to avoid an infinite loop` → component crash → error boundary swallowed it → **entire config area blank (no "not ready" hint at all)**.
- Introduced module-level `EMPTY_SNAPSHOT = Object.freeze({})` and `NOOP_UNSUB`; card registration moved **before** all config-service interaction, with the whole binding block wrapped in `try/catch` so any service exception only degrades to the visible hint.
- `STORE-1..2`, `REG-6..8` regression tests.

### Verified
- 184 / 184 tests; card became visible on the real GUI.

---

## [0.1.1] — 2026-11-06

**Config card disappeared.**

### Fixed
- Card registration was wrapped in `ctx.inject(['configForms'], …)`; when the service was absent the child inject fiber never fired and the whole card silently vanished. Registration moved out, `ctx.get('configForms')` soft-fetched (undefined is non-blocking), namespace resolved dynamically via `describe()` / `whileServed()` instead of a hardcoded `odoo-backup`, and a visible "配置服务未就绪" hint + 5 s diagnostic `console.warn` added.
- Snapshot read corrected to `snapshot.value.servers` (`ConfigFormController.getSnapshot()` real shape).
- Manifest `dsh.client.inject` dependencies verified one-by-one; removed the irrelevant `@deepseek-ai/dsh-client-ui-conversation`.
- `REG-1..5` regression tests (RED 10 fail / GREEN 20 pass / revert-fail / restore-pass).

### Verified
- 178 / 178 tests; `RELEASE_BUILD=PASS`.

---

## [0.1.0] — 2026-11-05

**Initial internal release** (uppercase name `@local/DSH-ODOO19-Backup`).

- Full plugin: Host `index.js` + `lib/` (ssh, knownhosts, discover, backup, restore, verify, crypto, dbguard, service, tools, tokens), Client `client.js` settings UI, `odoo_backup` / `odoo_restore` Agent tools with `confirmToken` gate.
- R1 restore state machine, V1–V7 verification, mandatory backup encryption (fail-closed, no plaintext packages), same-origin UI routes.
- 156 / 156 tests; independent source snapshot + SHA256 + tarball (`DSH-ODOO19-Backup-0.1.0.tgz`), `private: true`, no git / no public release.
- Verified on staging: SSH, fingerprint gate, discover, package integrity, encryption round-trip, sandbox temp-DB restore, V1–V7, confirmToken lifecycle. **Not executed**: real R1 downtime switch, browser visual confirmation, production deployment.

---

## Cross-version notes

- **Method lesson**: the first five rounds repeatedly guessed the `configForms` namespace; only a direct HTTP call to the running Host (`400 has no volatile fields`) located the real cause. Unit-test mocks for React / `prompt` / `scope` masked real platform behavior three times.
- **Platform facts**: Electron has no `window.prompt`; React `useSyncExternalStore.getSnapshot` must return a stable reference; DSH `settings.update` writes only `volatile` fields; Host-side changes need a full DSH restart.
- **Production**: read-only throughout all versions. U1 (real R1 switch), U2 (agent browser click-through) and U3 (production deployment) remain unexecuted / unauthorized.
