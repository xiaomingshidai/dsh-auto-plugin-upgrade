# dsh-auto-plugin-upgrade

一个 DeepSeek Harness（DSH）插件：**DSH 升级后，自动把已启用的插件更新到兼容的最新稳定版**。

它只更新插件，不会更新 DSH 本身，也没有单独的界面。

## 它解决什么问题

DSH 升级后，以前安装的第三方插件可能还停在旧版本，需要你一个个手动更新。

装上这个插件后，DSH 启动约 8 秒，它会发现“DSH 版本变了”，然后自动检查并更新那些**从 npm 安装、当前已启用**的插件。

## 什么时候会检查

只有 **DSH 版本发生变化时**才会触发检查。你手动装插件、手动更新插件，都不会触发它。

检查流程：

1. 看看 DSH 版本是不是和上次记录的不一样（或者还没有记录）。
2. 找出可以自动更新的插件。
3. 分别查询每个插件的最新版本（最多同时查 3 个，每个最多等 60 秒）。
4. 选出“比现在新、正式版、没有弃用、与当前 DSH 兼容”的最新版本。
5. 符合条件的更新**一个一个**安装。
6. 更新完再看一眼插件列表，确认版本真的更新成功了。
7. 把结果写进状态文件。

## 哪些插件不会动

- 不是从 npm 安装的：Git、本地目录、链接安装、tarball 等都不动；
- DSH 官方自带的插件；
- 禁用的插件；
- 本插件自己；
- 预发布版（比如 `1.2.0-rc.1`）、已弃用的版本、与当前 DSH 不兼容的版本；
- 需要你同意“构建脚本”才能装的更新：不会自动同意，直接跳过。

被跳过的插件，会等到**下一次 DSH 升级**时再检查。

## 如果网络失败

如果只是网络不好、超时，没查出结果或更新中断，它会在 **30 分钟后自动重试**，直到一轮检查里没有任何临时失败为止。

如果是非临时的问题（比如某个更新需要批准构建脚本），会记录下来，等下一次 DSH 升级再检查。

## 安装

从 GitHub Release 安装预构建包（推荐）：

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade/releases/download/v1.1.0/dsh-auto-plugin-upgrade.tgz
```

或者直接从 GitHub 仓库安装：

```bash
dsh plugin add https://github.com/xiaomingshidai/dsh-auto-plugin-upgrade
```

也可以在 DSH 的「插件」页面直接添加上面任意一个地址。

> 这个包没有发布到 npm。npm 对 DSH 插件是可选的，不影响安装和收录。

安装后默认启用。下次 DSH 升级时，它就会开始工作。

## 怎么知道它做了什么

它**不会弹通知**。结果有两个地方可以看：

- 状态文件（见下面）；
- DSH 日志里带 `[auto-plugin-upgrade]` 前缀的记录。

状态文件位置：

- Windows：`%USERPROFILE%\.dsh\auto-plugin-upgrade\state.json`
- 其他系统：`~/.dsh/auto-plugin-upgrade/state.json`

如果想换位置，可以设置环境变量 `DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR`。

文件大概长这样：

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
    { "name": "@changfenhuang/dsh-genui", "from": "0.23.0", "status": "updated", "to": "0.23.1", "verified": true },
    { "name": "dsh-cost-meter", "from": "1.9.143", "status": "updated", "to": "1.9.146", "verified": true },
    { "name": "dsh-ops", "from": "0.5.13", "status": "current" }
  ],
  "lastSummary": { "total": 7, "current": 5, "updated": 2, "skipped": 0, "failed": 0, "transient": 0 },
  "lastError": null
}
```

主要字段：

- `dshVersion`：最近一次完整检查对应的 DSH 版本；`pendingVersion`：还有检查没完成、等待重试的 DSH 版本；`retryAt`：下次重试时间。
- `lastTrigger`：`upgrade` 表示 DSH 升级触发，`retry` 表示重试。
- `lastSummary`：这一次检查的统计（总共几个、已是最新几个、更新了几个、跳过几个、失败几个、临时失败几个）。

`lastResults` 里每个插件的 `status` 表示结果：

| 状态 | 意思 |
| --- | --- |
| `updated` | 已更新（`verified` 表示有没有确认更新成功） |
| `current` | 已经是最新版本 |
| `skipped` | 跳过了（`reason` 里写原因） |
| `build-approval-required` | 需要你批准构建脚本才能更新，没有自动批准 |
| `rolled-back` | 新版本没装上，已经自动装回旧版本 |
| `rollback-failed` | 没装上，而且装回旧版本也失败了 |
| `failed` / `cancelled` / `overridden` | 插件管理器返回的其他结果 |

还有一些辅助字段：`to`（想装到的版本）、`installedVersion`（实际装上的版本，和想装的不一样时才有）、`application`、`restartReason`、`error`、`diagnostic` 等。

旧版（1.0）的状态文件会被当成“还没检查过”，升级本插件后会重新检查一次。

## 安全与隐私

- 它自己不直接访问网络，只通过 DSH 插件管理器去查询和安装（和你手动在「插件」页面操作是一回事）；不收集数据、不上传任何配置。
- 不会自动批准构建脚本，不会给你不兼容的版本开豁免，也不会改别的插件的配置或数据。
- 更新是一个一个进行的，靠插件管理器自带的锁和回滚机制；支持热更新的环境下，新版本安装失败会自动装回旧版本。
- 个别更新装好后需要重启 DSH 才生效，它**不会替你重启**。
- 在「插件」页面禁用本插件，就会停止所有检查，并取消正在进行的版本查询。
- 卸载本插件后，状态文件会留在磁盘上，可以放心删除。

## 环境要求

- DeepSeek Harness `>=0.4.0-rc.2`（已在桌面版 `0.4.0-rc.2` 上验证）
- Node.js `>=20.3.0`
- DSH 的插件管理器可用（DSH 自带）

## 开发与测试

不需要安装依赖，直接运行：

```bash
node --test tests/core.test.mjs tests/plugin.test.mjs
```

项目结构：

```
index.js         运行入口：调用插件管理器、安排检查、写状态文件
lib/core.js      纯规则：版本比较、挑插件和版本、结果分类、状态变化
locale/*.json    插件页面显示的中英文名称和简介
docs/            详情页文档和预览图
icon.png         插件图标
tests/           测试
```

## 许可证

MIT
