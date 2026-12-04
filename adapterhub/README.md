# AdapterHub

Adapter 目录与分发服务：浏览、检索、下载 Adapter（站点整包），供 `webcli adapterhub` 命令行消费。

开源形态是**纯只读分发站**——无登录、无上传、无令牌管理。企业内网部署如需登录/发布能力，通过认证模块注入扩展（见下）。

## 官方实例

- 站点：https://www.weworker.cc/adapterhub/
- 开源 webcli 默认端点已指向官方实例（`webcli/adapterhub-profile.json`），匿名即可浏览与安装：

```bash
webcli adapterhub list            # 浏览目录
webcli adapterhub install <name>  # 安装/升级
```

## 技术栈

Node.js ≥ 22（原生 `http` + `node:sqlite`，零框架依赖）；Web UI 为 React + Vite（`web/`）。

## 目录

```
server/            服务端（index.js 入口；app.js 路由；db.js sqlite；auth.js 默认无认证）
server/scenarios.default.json   随包的官方推荐场景基线（公开站点）
lib/adapt-package.js  .adapt 包打包/解包库
web/               Web UI（React + Vite，构建产物 → dist/）
config.example.json  运行时动态配置模板
```

## 运行

```bash
# 服务端
npm start            # 默认 127.0.0.1:8790，数据目录 ./data

# Web UI
cd web && npm install && npx vite build   # 产物 → ../dist

# 测试
npm test
```

### 环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `ADAPTERHUB_DATA_DIR` | 数据目录（db/制品/配置） | `<root>/data` |
| `ADAPTERHUB_WEB_DIR` | Web UI 静态目录 | `<root>/dist` |
| `ADAPTERHUB_HOST` / `ADAPTERHUB_PORT` | 监听地址 | `127.0.0.1` / `8790` |
| `ADAPTERHUB_DB` | sqlite 文件 | `<DATA_DIR>/adapterhub.db` |
| `ADAPTERHUB_CONFIG` | 动态配置文件路径 | `<DATA_DIR>/config.json` |
| `ADAPTERHUB_SCENARIOS` | 场景覆盖文件路径 | `<DATA_DIR>/scenarios.json` |
| `ADAPTERHUB_ADMINS` | 管理员 userid（逗号分隔） | 空 |

### 运行时动态配置（config.json）

按 mtime 动态读取，改动免重启：

```json
{ "admins": ["userid1"], "review_required": false }
```

管理员默认名单为空——部署后请通过 `config.json` 或 `ADAPTERHUB_ADMINS` 配置。

### 官方推荐场景（scenarios）

`server/scenarios.default.json` 为随包基线；部署侧可用 `<DATA_DIR>/scenarios.json` 按 domain 覆盖/新增（置 `[]` 屏蔽），改动免重启（`syncOfficialAdapters` 触发时生效）。

## 桌面端 Adapter 更新

对外部署时，将 `/adapterhub/api/v1/` 转发到 AdapterHub API，保留查询参数与 `ETag`／`If-None-Match`，不要落到官网的 HTML 回退页。桌面客户端使用随构建固定的 HTTPS 地址，不接受重定向。可用 `GET /api/v1/adapters/index?channel=desktop` 验证服务：应返回 JSON `{ channel: "desktop", items: [...] }`，每项沿用已有版本和制品 SHA-256，并提供 `official` 标记。未上架和只有占位制品的条目不会出现在索引中。未传 `channel` 的客户端仍可使用原格式。

内置 Adapter 只接受官方条目由管理员发布的版本；已从同一 Hub 安装的 Adapter 可按原来源更新，已有内置副本的同名 Adapter 仍要求官方版本。本地导入、生成或开发中的 Adapter 不会被替换。用户点更新后，桌面端通过 `GET /api/v1/adapters/:name/download?version=...` 取得确切版本，校验制品 SHA-256、包名和版本后安装。安装不允许降级。用户主动更新时可安装包含新增权限的版本，已禁用的 Adapter 更新后仍保持禁用。部署验收请同时验证索引 JSON、条件请求的 304、确切版本的 `.adapt` 下载和哈希一致性。

当前的完整性校验信任官方 HTTPS Hub 和受控的发布权限；SHA-256 不是发行者签名，不能防止被攻陷的 Hub 同时替换索引和制品。若部署需要独立的发布者身份验证，应在启用分发前引入由客户端验证的签名，并明确签名密钥轮换及撤销规则。本任务不更改发布流程。

### 桌面端 AdapterHub 浏览与安装

桌面端通过本地 Backend 的鉴权路由访问构建配置中固定的 Hub。

- `GET /adapter-hub?page=1&q=keyword` 返回 `{ items, page, hasMore }`。条目的 `action` 为 `install`、`update` 或 `null`，表示当前允许的操作。
- `GET /adapter-hub/:id/detail` 返回 Hub 详情和命令清单。已安装详情使用本地 `/sites` 数据。
- `GET /adapter-hub/install-progress` 返回下载队列和进度。
- `POST /adapter-hub/:id/install` 接收 `{ version }`，成功返回 `{ name, version, site? }`，失败返回 `{ detail }`。

Backend 与 `webcli adapterhub list` 共用 `GET /api/v1/adapters` 分页目录。客户端优先使用 HTTPS，连接错误时可回退到配置的同一主机的 HTTP 服务，拒绝重定向。安装按确切版本下载并校验 SHA-256、包名、版本和本地状态。更新保留禁用状态。「已安装 Adapter」页优先使用桌面版本索引，索引不可用时改用分页目录比较版本。

## 初始目录导入（tools/）

从仓库内置 `adapters/`（33 个公开站点 adapter）生成可安装目录，确定性打包、流程可复现：

```bash
node tools/import-adapters.js --source ../adapters --data-dir data
```

- v2 adapter 维度是唯一可下载/安装粒度；官方推荐场景基线 `server/scenarios.default.json` 按 domain 优先，回退 manifest 自带 scenarios。
- `tools/import-builtins.js` 为 v1 sites 冻结兼容管线（新部署无需执行）。
- `tools/package-deploy.js` 打包自包含部署包（含 dist、依赖、目录数据）。

## 认证扩展（企业部署）

默认无认证（`server/auth.js` 的 `nullAuth`）。如需登录与发布能力，设置：

```
ADAPTERHUB_AUTH_MODULE=/path/to/your-auth.mjs
```

模块导出 `createAuthProvider({ db })`，返回 `{ handleRoute(req,res,url), attachUser(req), sendMe(req,res), configured }`；`configured=true` 时服务端才会挂载发布（`POST /api/v1/adapters`、`publish-preflight`）与令牌管理（`/api/v1/me/tokens`）路由。管理员通过 `ADAPTERHUB_ADMINS` 标记，用 `webcli adapterhub publish <dir|file.adapt>` 更新目录（令牌：`webcli adapterhub login <PAT>`）。

### 桌面发布授权

启用认证模块后，`POST /api/v1/desktop/device/start` 返回 `device_code`、`user_code`、`verification_uri_complete`、`expires_in`、`interval`。桌面端以配置的 Hub 根地址（末尾补 `/`）解析相对的 `verification_uri_complete`，保留反向代理路径前缀。用户在 Hub 网页登录后输入桌面端显示的授权码，确认授予发布权限。

桌面端每隔 `interval` 秒向 `POST /api/v1/desktop/device/poll` 发送 JSON `{device_code}`。响应状态为 `pending`、`slow_down`、`expired` 或 `confirmed`。只有第一次成功领取返回 `token`、`expires_at`（Unix 毫秒）和 `userid`。授权请求在 5 分钟内有效，仅保存在当前 Hub 进程中。使用多个实例时，须把一次授权的发起、网页确认和轮询路由到同一实例。

桌面发布令牌有效期为 30 天，仅用于发布、发布预检和自身会话管理。持令牌调用 `GET /api/v1/desktop/session` 可查询 `{userid,expires_at}`，调用 `DELETE /api/v1/desktop/session` 可撤销。用户也可在 Hub 的访问令牌设置中撤销。无凭证的 `GET /api/v1/desktop/session` 仅返回 `{available:true}`，用于识别启用了桌面发布授权的 Hub。

### 从 WeWorker 发布

在 AdapterHub 页签右上角点「上传」，选择本地 ZIP 或 `.adapt` 文件；也可以在「已安装 Adapter」中，点击远端目录尚未收录的本地包上的「上传」。两种方式都会先在本机解析名称、版本、描述和命令；预览不会发布，也不会要求登录。发布时服务器仍会检查权限和版本冲突。

使用既有 Hub 网页登录的桌面发行版可选择启用独立持久浏览器会话。扫码后由 Hub 的 `/api/v1/me` 确认身份，WeWorker 内的二次确认展示账号、包名和版本；用户确认后才发布。此模式不要求部署上述设备授权接口，不读取或复制浏览器 Cookie，也不会在会话失效时静默切换其他账号。只读部署不会因出现桌面上传入口而获授写权限。

浏览器会话模式默认关闭。发行方可在已打包应用的 `electron/hub-login-profile.json` 中设置 `enabled: true`、`base` 和 `loginOrigins`：`base` 必须与桌面后端预览包的 Hub 根地址一致，`loginOrigins` 仅列受信任的登录源。优先使用 HTTPS；不得把账号、Cookie 或令牌打入配置。公开构建不附带部署专用配置。

发布完成后可打开 Hub 详情页。「设置 → 登录凭证」可检查当前发布授权，并在需要时退出账号。

## API（只读面）

`GET /api/v1/healthz`、`GET /api/v1/adapters`（分页/检索/排序）、`GET /api/v1/adapters/index`（name/version/sha256 轻量索引）、`GET /api/v1/adapters/:name`、`/versions`、`/commands`、`/download`，以及 v1 sites 冻存兼容端点。写入面仅在上传能力启用（认证模块）后存在。

## webcli 侧使用

```
webcli adapterhub list            # 浏览目录
webcli adapterhub install <name>  # 安装/升级
```
