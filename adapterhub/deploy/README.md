# AdapterHub 部署包与启动

## 打包（tools/package-deploy.js）

```bash
cd adapterhub
npm ci                                   # fflate
cd web && npm ci && npx vite build && cd ..   # 产物 → dist/
node tools/import-adapters.js --source ../adapters --data-dir data   # 生成目录数据
npm test
node tools/package-deploy.js             # 产出 adapterhub-deploy-linux-<日期>.tar.gz
```

打包脚本要求 `data/`（含 `adapterhub.db` 与 `artifacts/`）、`dist/index.html` 与本目录（`deploy/`）就位；包内会包含完整目录数据库与制品，分发前请先核对数据内容。

## 启动（部署包内）

```bash
cd weworker-adapterhub
bash ./deploy/start.sh
```

默认监听 `127.0.0.1:8790`，可用环境变量覆盖 `ADAPTERHUB_HOST` / `ADAPTERHUB_PORT` / `ADAPTERHUB_DATA_DIR` / `ADAPTERHUB_WEB_DIR`。

## 检查

```text
GET http://127.0.0.1:8790/api/v1/healthz
GET http://127.0.0.1:8790/api/v1/adapters
```

对外服务时只让 Node 监听回环地址，由 Nginx/网关终止 HTTPS 并转发（CLI 侧必须使用 HTTPS 端点，见 `webcli/adapterhub-profile.json`）。当前为单实例模型；备份需同时保存 `data/adapterhub.db` 与 `data/artifacts/`（同一时间点）。
