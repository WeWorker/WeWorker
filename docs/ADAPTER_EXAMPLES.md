# Adapter 使用示例

本页为 5 个公开、无需登录的常用 Adapter 提供可直接参考的 `webcli call` 示例。完整的 Adapter 列表见 [Adapter 清单](ADAPTERS.md)。

## 使用前说明

- 已安装 WebCLI，执行过 `webcli browser start`，且浏览器扩展已连接。
- 命令统一为 `webcli call <adapter-id>.<tool-id>`，参数只接受 `--key=value` 形式；值中包含空格时用双引号包起来。
- 运行 `webcli call github.com.repos --help` 可查看某个工具的完整参数列表。
- 返回内容取决于目标网站的实时数据，示例仅说明调用方式，不保证结果固定。
- 下表中的「安全级别」取自 Adapter `manifest.json`：`read` 为只读，`write` 会改变目标网站上的数据。

## github.com

| Adapter ID | 工具 ID | 用途 | 安全级别 |
| --- | --- | --- | --- |
| `github.com` | `repos` | 读取 GitHub Trending 仓库 | read |
| `github.com` | `search-repositories` | 按关键词搜索仓库 | read |
| `github.com` | `star-current-repository` | Star 指定仓库 | write |

读取本周 Rust 方向的 Trending 仓库（只读，后台 API 调用）：

```bash
webcli call github.com.repos --since=weekly --language=rust --limit=5
```

搜索仓库（只读）。该工具在 GitHub 页面上下文中运行：首次调用可能先打开搜索页，再次调用读取结果。

```bash
webcli call github.com.search-repositories --query=markdown --limit=5
```

**执行前确认：** 下面的命令会 Star 一个仓库，属于写操作，会改变已登录 GitHub 账号的数据。它需要先登录 GitHub（尽管 Adapter 整体的 `requires_auth` 为 `false`），并且必须带 `--confirm=true` 才会执行。只有在用户明确同意后才运行；不带 `--confirm=true` 不会产生任何改动。示例使用本项目自己的公开仓库：

```bash
webcli call github.com.star-current-repository --repository_url=WeWorker/WeWorker --confirm=true
```

## news.ycombinator.com

| Adapter ID | 工具 ID | 用途 | 安全级别 |
| --- | --- | --- | --- |
| `news.ycombinator.com` | `top` | 读取 Hacker News 热门榜单 | read |
| `news.ycombinator.com` | `search` | 搜索 Hacker News 内容 | read |

读取热门条目（只读，后台 API 调用）：

```bash
webcli call news.ycombinator.com.top --limit=10
```

按时间排序搜索（只读，后台 API 调用）：

```bash
webcli call news.ycombinator.com.search --query=rust --sort=date --limit=5
```

`read` 工具读取评论树，需要传入 `id`，且不接受猜测的 ID；请使用 `top` 或 `search` 返回结果中的条目 ID。

## wikipedia.org

| Adapter ID | 工具 ID | 用途 | 安全级别 |
| --- | --- | --- | --- |
| `wikipedia.org` | `search` | 搜索条目 | read |
| `wikipedia.org` | `summary` | 读取条目摘要 | read |

搜索条目（只读，后台 API 调用）：

```bash
webcli call wikipedia.org.search --query="large language model" --lang=en --limit=5
```

读取条目摘要（只读，后台 API 调用）：

```bash
webcli call wikipedia.org.summary --title="Transformer (machine learning model)" --lang=en
```

## arxiv.org

| Adapter ID | 工具 ID | 用途 | 安全级别 |
| --- | --- | --- | --- |
| `arxiv.org` | `search` | 搜索论文 | read |
| `arxiv.org` | `paper` | 读取单篇论文元数据 | read |

搜索论文（只读，后台 API 调用）：

```bash
webcli call arxiv.org.search --query="attention is all you need" --limit=5
```

按 arXiv ID 读取论文元数据（只读，后台 API 调用）：

```bash
webcli call arxiv.org.paper --id=1706.03762
```

## 36kr.com

| Adapter ID | 工具 ID | 用途 | 安全级别 |
| --- | --- | --- | --- |
| `36kr.com` | `news` | 读取 36氪资讯列表 | read |
| `36kr.com` | `hot` | 读取 36氪热榜 | read |

读取资讯列表（只读，后台 API 调用）：

```bash
webcli call 36kr.com.news --limit=10
```

读取人气榜（只读）。该工具由宿主自动打开 36氪页面并继续执行；如果页面出现验证码或安全验证，会明确报错，需在连接扩展的同一浏览器中完成验证后重试。

```bash
webcli call 36kr.com.hot --type=renqi --limit=10
```

## 使用边界

通用的使用边界（认证、外部影响操作的确认、第三方网站规则）见 [Adapter 清单](ADAPTERS.md) 的「使用边界」一节。
