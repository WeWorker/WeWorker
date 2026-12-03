# WeWorker 官网

开源产品官网与文档站（Vite + React）。下载页默认跳转 [GitHub Releases](https://github.com/WeWorker/WeWorker/releases)；也可选择将安装包放入 `public/downloads/` 做静态托管（见该目录 README）。

## 本地预览

```bash
cd officialWeb
npm install
npm run dev
```

生产构建：`npm run build`，产物在 `dist/`。

## 发版同步

与桌面端版本保持一致：

- `package.json` 的 `version`
- `src/lib/downloadConfig.js` 的 `APP_VERSION` 与 `DOWNLOADS[].filename`

公开仓库 CI 会通过 `scripts/check-public-config.mjs` 校验上述版本与 `weworker/package.json` 一致。

## 结构

- 落地页：`src/pages/Landing.jsx`
- Adapter 调用统计：`/stats`（`src/pages/Stats.jsx`；本地 dev 需配置 `METRICS_TARGET` / `METRICS_TOKEN`，由 Vite 代理 `/api/stats`）
- 文档：`public/docs/` + `src/pages/Docs.jsx`
- 站点清单：`src/lib/sites.json`（与仓库根 `adapters/` 对齐）
- 外链与仓库地址：`src/lib/siteConfig.js`
- 设计系统备忘：`design-system/weworker-open/`

## 键盘与无障碍检查

改动官网的导航、按钮或链接后，请用键盘走一遍（`npm run build && npm run preview`）：

1. 在每个页面按 `Tab`：第一次应出现“跳到主要内容”链接，按 `Enter` 后焦点进入 `<main>`；之后依次经过导航、页面内容和页脚，顺序与视觉顺序一致。
2. 每个可聚焦元素都要有可见的焦点环（`src/index.css` 中的 `:focus-visible`，2px 实线轮廓）。在浅色和深色主题下各看一次。
3. 只有图标的链接或按钮要有 `aria-label`；装饰性图标和图片用 `aria-hidden` 或空 `alt`。多个 `<nav>` 要有各自的 `aria-label`，当前页的链接要有 `aria-current="page"`。
4. `Ctrl/⌘ + K` 打开命令面板后，焦点在搜索框，`Esc` 关闭。
