# dsh-auto-plugin-upgrade

A DeepSeek Harness (DSH) bundle plugin. When DSH starts on a **new version**, it checks the enabled plugins that were installed from the npm registry and updates them, one at a time, to the newest stable release that is compatible with the running DSH.

一个 DeepSeek Harness（DSH）插件包：**DSH 升级到新版本后**，自动检查从 npm 注册表安装、当前已启用的插件，并逐个更新到与当前 DSH 兼容的最新正式版。

- [English](#english)
- [中文](#中文)

---

## English

### What it does

DSH upgrades can leave third-party plugins on older releases. This plugin runs inside DSH (Host-only, no UI surface of its own) and uses the Plugin Manager's public API (`listBundles`, `listVersions`, `updateBundle`) to bring registry-installed plugins up to date right after an upgrade.

### When it checks

1. **Trigger** – about 8 seconds after startup, the plugin compares the running DSH version (read from the official `@deepseek-ai/dsh-base` / `@deepseek-ai/dsh-web-app` installation bundles) with the version recorded in its state file. A new version, or no state file at all, starts a check. Plugin updates that happened through this plugin do not change the DSH version.
2. **Targets** – enabled bundles with `availability: 'profile'`, `update: 'registry'`, `removable !== false` and no `readOnlyReason`, excluding first-party bundles and the updater itself.
3. **Lookup** – each target is looked up with `listVersions()`, at most 3 at a time, each with a 60-second timeout. Lookups never change anything on disk.
4. **Candidate** – the newest version that is strictly newer than the installed one, is a stable release (no prerelease tag), is not deprecated, is still a DSH bundle, and is not marked incompatible with the running DSH by the registry/Plugin Manager.
5. **Update** – eligible updates are applied **one at a time** through `updateBundle(name, version)` with no `approvedBuilds` and no version exemption. pnpm's `minimumReleaseAge` still applies, so the actually installed version is taken from the result.
6. **Verify** – after any update, the live bundle list is read again and each updated plugin is checked against the version that was installed (`verified: true/false/null` in the state file).
7. **Retry** – if any lookup or update failed with a network/timeout-style error (or a lookup could not be answered), the run is considered transient; the previous DSH version stays recorded as completed, and the check is retried 30 minutes later for the same DSH version. A retry continues until it finishes without transient failures. Non-transient problems (for example a build-script approval request) are reported in the state file and are not retried until the next DSH version change. A check interrupted by shutdown runs again on the next start.

### What is skipped

- prerelease versions (e.g. `1.2.0-rc.1`) and versions marked deprecated;
- versions the registry marks incompatible with the running DSH (`incompatible: true`);
- bundles not installed from the registry: Git, local directory / `link:` installs, tarball or other non-registry sources (the Plugin Manager reports these with `update !== 'registry'`);
- official / installation bundles, non-removable bundles and this plugin itself;
- updates that would need build-script approval — these are never approved automatically and are recorded as `build-approval-required`.

Skipped bundles are re-evaluated on the next DSH version change. There are no in-app notifications; the result is the state file described below, and regular log lines prefixed with `[auto-plugin-upgrade]` in the DSH log.

### State file

`%USERPROFILE%\.dsh\auto-plugin-upgrade\state.json` on Windows, `~/.dsh/auto-plugin-upgrade/state.json` elsewhere. Set `DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR` to store it elsewhere.

```json
{
  "version": 2,
  "dshVersion": "0.4.0-rc.2",
  "pendingVersion": null,
  "retryAt": null,
  "lastStartedAt": "2026-12-31T02:46:59.781Z",
  "lastCheckedAt": "2026-12-31T02:48:11.679Z",
  "lastTrigger": "upgrade",
  "lastResults": [
    { "name": "@changfenhuang/dsh-genui", "from": "0.23.0", "status": "updated", "application": "applied", "to": "0.23.1", "verified": true },
    { "name": "dsh-cost-meter", "from": "1.9.143", "status": "updated", "application": "applied", "to": "1.9.146", "verified": true },
    { "name": "dsh-ops", "from": "0.5.13", "status": "current" }
  ],
  "lastSummary": { "total": 7, "current": 5, "updated": 2, "skipped": 0, "failed": 0, "transient": 0 },
  "lastError": null
}
```

Fields:

- `dshVersion` – the last DSH version whose check completed without transient failures; `pendingVersion` – the DSH version a retry is pending for; `retryAt` – when that retry is due (ISO time).
- `lastTrigger` – `upgrade` (DSH version changed) or `retry`.
- `lastResults[]` – `name`, `from` (version before the update), `status`, and where applicable:
  - `status`: `updated`, `current`, `skipped`, `build-approval-required`, `rolled-back`, `rollback-failed`, or the Plugin Manager's application value (`failed`, `cancelled`, `overridden`, …); lookup problems are recorded as `skipped` with a `reason`, unexpected lookup exceptions as `error`.
  - `to` (requested version), `installedVersion` (when pnpm installed a different version than requested), `application`, `restartReason`, `verified` / `observedVersion` for updated plugins, `transient`, `pendingBuilds`, `error`, `diagnostic`, `packageKind`, and `restore` (`application`, `version`, `error`, `transient`) when the Plugin Manager reinstalled the previous version after a failed target install.
- `lastSummary` – counts by status (`total`, `current`, `updated`, `skipped`, `failed`, `transient`).
- If the check could not run at all (bundle listing failed or the DSH version was unreadable), the file keeps the previous fields, adds `lastAttemptAt` and `lastError`, and schedules a retry in 30 minutes.
- Files from the old 1.0 layout (`version: 1`) are recognised as containing no completed check, so a check runs once after upgrading this plugin.

### Safety and privacy

- No network requests of its own, no telemetry, no configuration upload: it only calls the Plugin Manager methods listed above, which are the same operations the Plugins page performs.
- It never passes `approvedBuilds`, never grants version exemptions, never edits other plugins' configuration and never touches their data.
- Updates are serial and rely on the Plugin Manager's profile lock and rollback: with HMR available the previous version is reinstalled if the new one fails to install.
- Some updates are applied but need an application restart (`application: "restart-required"`); this plugin does not restart DSH for you.
- Disabling the bundle in the Plugins page stops all checks and cancels in-flight version lookups. Uninstalling it leaves `~/.dsh/auto-plugin-upgrade/state.json` on disk; the file is safe to delete.

### Requirements

- DeepSeek Harness `>=0.4.0-rc.2` (`engines.dsh`), tested on `0.4.0-rc.2` with the desktop profile.
- Node.js `>=20.3.0` (`engines.node`; uses `AbortSignal.any`).
- The Plugin Manager must be available (it is part of DSH).

### Install

Prebuilt package from the GitHub Release (recommended):

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade/releases/download/v1.1.0/dsh-auto-plugin-upgrade.tgz
```

Or install directly from the GitHub repository:

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade
```

You can also add either address in the Plugins page. The package is not published to npm; npm is optional for DSH plugins and only affects storefront download counts, not installation or listing.

The plugin is enabled by default once installed. After installing or updating a plugin from the registry yourself, the next DSH upgrade is what triggers the automatic update.

### Development

```bash
npm test
```

runs `node --test tests/core.test.mjs tests/plugin.test.mjs` (pure decision logic in `lib/core.js`, mocked Plugin Manager timers and HMR async-context behaviour in `tests/plugin.test.mjs`). No dependencies to install.

```
index.js          Host entry: injects pluginManager, schedules the check, writes state
lib/core.js       Pure rules: semver ordering, target/candidate selection, classification, state transitions
locale/*.json     en / zh metadata shown in the Plugins page
docs/             detail page document + preview illustration
icon.png          plugin icon (source in icon.svg)
tests/            node:test suites
```

### License

MIT

---

## 中文

### 功能

DSH 升级后，第三方插件可能仍停留在旧版本。本插件运行在 DSH 宿主内（Host-only，没有独立界面），通过插件管理器（Plugin Manager）的公开接口 `listBundles`、`listVersions`、`updateBundle`，在升级后把从 npm 注册表安装的已启用插件更新到最新兼容正式版。

### 何时检查

1. **触发**：启动约 8 秒后，将当前运行的 DSH 版本（读取官方 `@deepseek-ai/dsh-base` / `@deepseek-ai/dsh-web-app` 安装包）与状态文件中记录的版本比较；版本变化或没有状态文件时执行一次检查。通过本插件更新插件不会改变 DSH 版本。
2. **目标**：`availability: 'profile'`、`update: 'registry'`、`removable !== false` 且没有 `readOnlyReason` 的已启用插件包，排除官方包和本插件自身。
3. **查询**：对每个目标调用 `listVersions()`，最多 3 个并发，每个限时 60 秒；查询阶段不修改任何磁盘内容。
4. **候选版本**：严格新于当前版本、正式版（无预发布标签）、未弃用、仍是 DSH 插件包、且未被注册表/插件管理器标记为与当前 DSH 不兼容的最高的那个版本。
5. **更新**：符合条件的更新**逐个**调用 `updateBundle(name, version)`，不传 `approvedBuilds`、不授予版本豁免。pnpm 的 `minimumReleaseAge` 仍然生效，实际安装的版本以更新结果为准。
6. **校验**：有任何更新后重新读取实时插件列表，核对每个更新后的插件是否真的处于已安装版本，结果写入状态文件的 `verified`（`true` / `false` / `null`）。
7. **重试**：只要本次查询或更新出现网络/超时类失败（或查询无法给出结论），本次运行即视为临时失败：保留之前已完成的 DSH 版本记录，并在 30 分钟后针对同一 DSH 版本重试；重试会持续到一次运行不再出现临时失败为止。非临时问题（例如需要批准构建脚本）会记入状态文件，但直到下一次 DSH 版本变化才会重新检查。被关闭过程中断的检查会在下次启动时重新执行。

### 跳过什么

- 预发布版（如 `1.2.0-rc.1`）和标记为弃用的版本；
- 被注册表标记为与当前 DSH 不兼容的版本（`incompatible: true`）；
- 不是从注册表安装的插件包：Git、本地目录 / `link:`、tarball 等非注册表来源（插件管理器报告的 `update !== 'registry'`）；
- 官方/安装包、不可卸载的插件包以及本插件自身；
- 需要批准构建脚本的更新：永远不会自动批准，记为 `build-approval-required`。

被跳过的插件会在下一次 DSH 版本变化时重新评估。不会弹应用内通知；结果写在下面的状态文件里，并在 DSH 日志中输出带 `[auto-plugin-upgrade]` 前缀的常规日志。

### 状态文件

Windows 位于 `%USERPROFILE%\.dsh\auto-plugin-upgrade\state.json`，其他系统位于 `~/.dsh/auto-plugin-upgrade/state.json`；可用环境变量 `DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR` 改到其他目录。

```json
{
  "version": 2,
  "dshVersion": "0.4.0-rc.2",
  "pendingVersion": null,
  "retryAt": null,
  "lastStartedAt": "2026-12-31T02:46:59.781Z",
  "lastCheckedAt": "2026-12-31T02:48:11.679Z",
  "lastTrigger": "upgrade",
  "lastResults": [
    { "name": "@changfenhuang/dsh-genui", "from": "0.23.0", "status": "updated", "application": "applied", "to": "0.23.1", "verified": true },
    { "name": "dsh-cost-meter", "from": "1.9.143", "status": "updated", "application": "applied", "to": "1.9.146", "verified": true },
    { "name": "dsh-ops", "from": "0.5.13", "status": "current" }
  ],
  "lastSummary": { "total": 7, "current": 5, "updated": 2, "skipped": 0, "failed": 0, "transient": 0 },
  "lastError": null
}
```

字段说明：

- `dshVersion`：最近一次无临时失败完成的检查对应的 DSH 版本；`pendingVersion`：有待重试检查的 DSH 版本；`retryAt`：本次重试时间（ISO 时间）。
- `lastTrigger`：`upgrade`（DSH 版本变化触发）或 `retry`（重试）。
- `lastResults[]`：`name`、`from`（更新前版本）、`status` 以及适用时的字段：
  - `status`：`updated`、`current`、`skipped`、`build-approval-required`、`rolled-back`、`rollback-failed`，或插件管理器的 application 值（`failed`、`cancelled`、`overridden` 等）；查询被拒绝记为 `skipped` 并带 `reason`，查询抛出异常记为 `error`。
  - `to`（请求的版本）、`installedVersion`（pnpm 实际安装的版本与请求不同时）、`application`、`restartReason`、更新后的 `verified` / `observedVersion`、`transient`、`pendingBuilds`、`error`、`diagnostic`、`packageKind`，以及目标安装失败后插件管理器重新装回旧版本时的 `restore`（`application`、`version`、`error`、`transient`）。
- `lastSummary`：按状态统计的计数（`total`、`current`、`updated`、`skipped`、`failed`、`transient`）。
- 如果检查根本无法运行（列插件包失败或读不到 DSH 版本），文件保留之前的字段，补充 `lastAttemptAt` 与 `lastError`，并在 30 分钟后重试。
- 旧版 1.0 的状态文件（`version: 1`）会被视为"尚未完成检查"，升级本插件后会执行一次检查。

### 安全与隐私

- 不主动发起网络请求、不上报遥测、不上传配置：只调用上面列出的插件管理器方法，与你在「插件」页面手动操作时相同。
- 从不传 `approvedBuilds`、不授予版本豁免、不修改其他插件的配置、不触碰它们的数据。
- 更新串行执行，依赖插件管理器的配置锁与回滚机制：有 HMR 时若新版本安装失败，插件管理器会重新装回旧版本。
- 少数更新会成功应用但需要重启应用（`application: "restart-required"`）；本插件不会替你重启 DSH。
- 在「插件」页面禁用本插件会停止所有检查并取消进行中的版本查询。卸载后 `~/.dsh/auto-plugin-upgrade/state.json` 会留在磁盘上，可安全删除。

### 环境要求

- DeepSeek Harness `>=0.4.0-rc.2`（`engines.dsh`），在桌面 profile 的 `0.4.0-rc.2` 上验证。
- Node.js `>=20.3.0`（`engines.node`，使用 `AbortSignal.any`）。
- 需要插件管理器可用（DSH 自带）。

### 安装

从 GitHub Release 安装预构建包（推荐）：

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade/releases/download/v1.1.0/dsh-auto-plugin-upgrade.tgz
```

或直接从 GitHub 仓库安装：

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade
```

也可以在「插件」页面直接添加上述任一地址。本包未发布到 npm；npm 对 DSH 插件是可选的，只影响市场下载量统计，不影响安装与收录。

安装后默认启用。你手动从注册表安装或更新插件不会触发本插件；下一次 DSH 升级才会触发自动更新。

### 开发

```bash
npm test
```

等价于 `node --test tests/core.test.mjs tests/plugin.test.mjs`（纯决策逻辑在 `lib/core.js`；`tests/plugin.test.mjs` 用模拟的插件管理器与定时器覆盖运行流程及 HMR 异步上下文行为）。无需安装依赖。

```
index.js          Host 入口：注入 pluginManager、调度检查、写状态文件
lib/core.js       纯规则：SemVer 比较、目标/候选选择、结果分类、状态转换
locale/*.json     中英文元数据（插件页面显示）
docs/             详情页文档与预览图
icon.png          插件图标（矢量源 icon.svg）
tests/            node:test 测试
```

### 许可证

MIT
