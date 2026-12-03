# 常用 Adapter 使用示例

本文给出 5 个公开 Adapter 的可直接复制的调用示例。每个示例都标明 Adapter ID、命令 ID、用途和完整命令，参数与对应 `adapters/<域名>/manifest.json` 中的定义一致。所有示例都不需要真实账号、Cookie 或私人数据；会产生外部影响的命令单独标注。

调用格式统一为 `webcli call <adapter-id>.<command-id> --参数=值`。Adapter 未安装时，先按 [ADAPTERS.md](ADAPTERS.md) 的说明安装；站点标签页未打开时，多数 `read` 命令会由宿主自动导航。

## arXiv（`arxiv.org`）

公开论文检索，无需登录。

| 用途 | 命令 ID | 必填参数 | 可选参数 |
| --- | --- | --- | --- |
| 关键词搜索论文 | `search` | `query` | `limit`（最多 25，默认 10） |
| 按 ID 读取论文详情 | `paper` | `id` | — |
| 列出某作者的最新论文 | `author` | `author` | `limit` |
| 读取分类最新提交 | `recent` | `category` | `limit` |

```bash
# 搜索「attention is all you need」相关论文，最多 5 条
webcli call arxiv.org.search --query="attention is all you need" --limit=5

# 读取论文 1706.03762 的详情
webcli call arxiv.org.paper --id=1706.03762

# 列出某作者的最新论文
webcli call arxiv.org.author --author="Yoshua Bengio" --limit=10

# 读取 cs.CL 分类的最新提交
webcli call arxiv.org.recent --category=cs.CL --limit=10
```

## Wikipedia（`wikipedia.org`）

公开百科内容，无需登录。`summary` 与 `random` 只返回最多 300 字符的导语，并明确标注截断；需要更多正文时用 `page`。

| 用途 | 命令 ID | 必填参数 | 可选参数 |
| --- | --- | --- | --- |
| 搜索条目 | `search` | `query` | `limit`、`lang` |
| 读取条目导语 | `summary` | `title` | `lang` |
| 读取条目正文 | `page` | `title` | `lang`、`paragraphs` |
| 随机条目导语 | `random` | — | `lang` |
| 昨日热门条目 | `trending` | — | `limit`、`lang` |

```bash
# 搜索「retrieval augmented generation」
webcli call wikipedia.org.search --query="retrieval augmented generation" --limit=5 --lang=en

# 读取条目前两段正文
webcli call wikipedia.org.page --title="Large language model" --paragraphs=2 --lang=en

# 读取中文条目导语
webcli call wikipedia.org.summary --title="大语言模型" --lang=zh
```

## Hacker News（`news.ycombinator.com`）

公开榜单与讨论，无需登录。

| 用途 | 命令 ID | 必填参数 | 可选参数 |
| --- | --- | --- | --- |
| 首页 top 榜单 | `top` | — | `limit` |
| 搜索帖子 | `search` | `query` | `limit`、`sort` |
| 读取帖子与评论树 | `read` | `id` | `limit`、`depth`、`replies`、`max-length` |
| 读取用户公开资料 | `user` | `username` | — |

```bash
# 读取首页前 10 条
webcli call news.ycombinator.com.top --limit=10

# 搜索关于「sqlite」的帖子，按相关性排序
webcli call news.ycombinator.com.search --query=sqlite --sort=relevance --limit=10

# 读取一条帖子及其前两层评论
webcli call news.ycombinator.com.read --id=1 --depth=2
```

## GitHub（`github.com`）

公开信息读取无需登录；登录状态只影响依赖会话的页面读取。`star-current-repository` 属于写操作，见下方边界说明。

| 用途 | 命令 ID | 必填参数 | 可选参数 |
| --- | --- | --- | --- |
| Trending 仓库榜单 | `repos` | — | `since`、`language`、`limit` |
| 搜索仓库 | `search-repositories` | `query` | `limit` |
| 读取仓库详情 | `get-repository-detail` | `repository_url` | — |
| 读取 Issue/PR 详情 | `get-issue-or-pr-detail` | `issue_url` | `max_comments` |
| 检查浏览器登录状态 | `check-login-status` | — | — |

```bash
# 本周 TypeScript 方向的 Trending 仓库
webcli call github.com.repos --since=weekly --language=typescript --limit=10

# 搜索「local first」相关仓库
webcli call github.com.search-repositories --query="local first" --limit=5

# 读取一个仓库的详情
webcli call github.com.get-repository-detail --repository_url="https://github.com/WeWorker/WeWorker"
```

## Bilibili（`bilibili.com`）

搜索、视频详情和评论摘要为只读；`like-video` 与 `favorite-video` 是写操作。

| 用途 | 命令 ID | 必填参数 | 可选参数 |
| --- | --- | --- | --- |
| 搜索视频 | `search-videos` | `query` | `limit` |
| 读取视频详情 | `open-video-detail` | `video_url` | — |
| 读取当前视频评论 | `read-comments` | — | `limit` |
| 点赞视频（写） | `like-video` | `video_url`、`confirm` | — |
| 收藏视频（写） | `favorite-video` | `video_url`、`confirm` | `folder_name` |

```bash
# 搜索「检索增强生成」相关视频
webcli call bilibili.com.search-videos --query="检索增强生成" --limit=5

# 读取视频详情
webcli call bilibili.com.open-video-detail --video_url="https://www.bilibili.com/video/BV1xx411c7mD"
```

## 外部影响边界

- 本文所有 `read` 示例只读取公开页面，不改变任何账号状态。
- `github.com.star-current-repository`、`bilibili.com.like-video` 和 `bilibili.com.favorite-video` 会在真实账号上产生外部可见的变化。执行前必须由用户明确要求并传入 `confirm=true`，不要把它们放进自动化循环里批量调用。
- 需要登录的 Adapter（如邮箱、电商、内容社区）不在本文示例范围内：示例一律不包含账号、Cookie、Token 或私人 URL。
- 结果字段可能随站点改版变化；命令是否存在、参数是否必填，以对应 `adapters/<域名>/manifest.json` 为准。
