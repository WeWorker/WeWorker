# BotHub 内置 Bot 蓝图

一个 Bot = 一个文件夹。渲染引擎（`weworker/renderer/src/components/dedicated-agents/quick-create/blueprint-engine.js`）是唯一解释器，蓝图（`blueprint.json`）只放**纯数据**，不携带任何可执行代码——本地文件夹与未来远程 BotHub 下发的是同一种东西。Bot 的技能是一个可以直接安装的 Skill 包（`skill/`），里面可以有脚本。

## 包结构

```
bothub/
  index.json                        ← 有序注册表：所有 Bot 的展示顺序
  <bot-id>/
    blueprint.json                  ← 必须：结构与逻辑（见下）
    intro.md                        ← 可选：介绍页（markdown），没有则点「创建」直接进问答
    skill/                          ← 必须：Skill 包，整个目录原样装成 Bot 的专属 Skill
      SKILL.md                      ← 必须：技能正文模板（纯说明）
      scripts/…                     ← 可选：脚本等资源文件，可含代码
```

**新增一个 Bot 的全部工作：建文件夹、写 `blueprint.json` 和 `skill/SKILL.md`（需要时再加 `intro.md` 和脚本）、在 index.json 的 order 里加一行。** 不改任何代码。产物正确性由 `weworker/renderer/src/__tests__/quick-create-templates.test.js` 兜底（含与历史产物逐字节对比的基线测试）。

唯一的例外：模板 Skill 是通过 Electron 主进程的本地 IPC 写入的，写入器按白名单放行（`weworker/electron/template-skill-writer.js` 的 `TEMPLATE_SKILL_BASE_NAMES`）。新增 Bot 还要在这里登记一行，否则用户会在最后一步看到「内置模板 Skill 参数无效」；`template-skill-writer.test.mjs` 会校验 `index.json` 里的每个 Bot 都在白名单内。

## blueprint.json 字段

```jsonc
{
  "schema_version": 1,              // 固定 1
  "id": "my-bot",                   // 小写字母/数字/._-，同时是技能名与问题默认 answerKey
  "version": "1.0.0",               // X.Y.Z
  "emoji": "🤖",                    // BotHub 卡片图标
  "name": "我的助手",               // 展示名（也是默认 Bot 名）
  "tagline": "一句话说明",           // BotHub 卡片副标题
  "sites": [                        // 必填：Bot 要绑定的站点（Adapter id），至少一个
    { "id": "example.com" },
    { "id": "mail.example.com", "when": { "answer": "useMail", "isNot": false } }
  ],
  "vars": { ... },                  // 变量（SKILL.md / 脚本 / 描述 / 示例 / 任务提示词里用 {{名字}} 引用）
  "questions": [ ... ],             // 问答（见下）
  "tasks": [ ... ],                 // 可选：定时任务
  "description": [ ... ],           // Agent 描述（行数组，支持条件块）
  "examples": [ ... ]               // 示例问题（行数组，支持条件块）
}
```

### sites

Bot 创建时，`sites` 里满足 `when` 的条目会全部成为它绑定的网站（`site_ids`），Bot 只能操作这些网站。`id` 必须是已安装的 Adapter id；带 `when` 的条目按用户的回答决定绑不绑（例如「用了 163 邮箱才绑 mail.163.com」）。没有 `site` 字段，绑定哪些站点只看这里。

### questions

每个问题：`id`（同时是答案 key，除非显式写 answerKey）、`type`（text / textarea / hour / choice / credentials / guide / monitor）、`emoji`、`title`、`subtitle`（`[[https://…]]` 会渲染成外链）、`placeholder`（只是输入框里的灰色提示，不是值）、`defaults`（可选，本题的初始答案，按 answerKey 映射，如 `{ "name": "我的助手" }`；`monitor` 题是 `{ "monitorEnabled": true, "monitorStart": 9, "monitorEnd": 21, "monitorInterval": 2 }`；不写就是用户必须自己填），以及按题型：

- choice：`options: [{ value, label }]`
- credentials：`fields: [{ answerKey, label, placeholder, maxLength, secret }]`、`optional`、`note`
- guide：`actionUrl`、`actionLabel`、`confirmLabel`、`warning`、`when`（如填了对应凭证才出现）
- hour：`hours: [7, 8, …]`；monitor：`intervals: [1, 2, …]`

校验 `validate`（固定几种）：`{ "kind": "name" }` / `"members"` / `"hour"` / `"apiKey"` / `"credentialPair"`（带 idField/keyField/idLabel/keyLabel 等）/ `"monitorWindow"`；choice 题型自动校验。

### tasks

```json
{
  "key": "daily", "title": "任务名",
  "when": { "var": "monitorOn" },
  "cron": { "kind": "daily", "hour": { "from": "dailyHour", "num": true, "fallback": 9 } },
  "cron": { "kind": "window", "start": {...}, "end": {...}, "interval": {...} },
  "prompt": ["按 Skill 执行…，用 send_agent_message 发送给主人。"]
}
```

## skill/SKILL.md 模板语法

普通 markdown 原样输出，两种指令：

```markdown
{{变量名}}                       ← 占位符，取 vars 求值结果

<!-- if: hasTencent && hasAliyun -->
…双通道文案…
<!-- elif: hasTencent -->
…仅腾讯文案…                      ← elif/else 自动与前面的分支互斥
<!-- else -->
…未配置文案…
<!-- endif -->
```

条件表达式只允许**变量名 + `!` `&&` `||` 括号**（固定文法，引擎 parse 而非执行）。答案派生的判断先在 `vars` 里声明成布尔变量（如 `"monitorOn": { "bool": { "answer": "monitorEnabled", "isNot": false } }`），表达式里只引用变量。

### skill/ 资源文件（脚本等）

`skill/` 下除 `SKILL.md` 外的**所有文件**（不限扩展名）都作为 Skill 包的资源一起安装，相对路径保持不变（如 `scripts/verify-invoice-tencent.js`）。安装后它们就在 Bot 的专属 Skill 目录里，由 Bot 的 agent 通过自己的工具去执行——客户端从不执行它们。

- 渲染时只做 `{{变量名}}` 替换，不解析 `if/elif/else` 指令。变量用 `json: true` 声明成带引号的字面量，脚本里就能直接写 `const secretId = {{tencentIdLiteral}};`。
- `SKILL.md` 里写清怎么调用：脚本路径相对 Skill 目录，入参用文件传递。例如：

  ```markdown
  1. 把本批发票（≤20 张）写成 JSON 数组文件；
  2. 执行 `node <Skill 目录>/scripts/verify-invoice-tencent.js <JSON 文件路径>`。
  ```

- 安装走 `POST /dedicated-agents/skills`，请求体带 `files: { 相对路径: 文本 }`（最多 32 个、单文件 ≤256 KB、路径不能越界）；不带 `files` 时就是普通的单 `SKILL.md` Skill。

## vars 变量

```jsonc
{
  "qccKey":     { "from": "qccApiKey", "trim": true, "stripBearer": true, "max": 512 },
  "recipe":     { "var": "qccKey", "fallback": "<向主人确认>" },
  "literal":    { "var": "qccKey", "fallback": "<向主人确认>", "json": true },
  "hasTencent": { "bool": { "allAnswers": ["tencentSecretId", "tencentSecretKey"] } },
  "note":       { "if": { "var": "qccKey" }, "then": "已内置", "else": "向主人确认" },
  "roster":     { "members": "members", "join": "、", "fallback": "（待补充）" }
}
```

可用变换：`trim` / `stripBearer`（剥 Bearer 前缀）/ `max`（截断）/ `json`（JSON 引号）/ `pad`（两位补零）/ `num`。引擎固定注入 `skillName`（= id）。

JSON 里的条件对象（questions.when / sites.when / tasks.when / 行块 when）支持：`{"var":…}`、`{"answer":…, "is"/"isNot":…}`、`{"allAnswers":[…]}`、`{"and":[…]}` / `{"or":[…]}` / `{"not":…}`。

## intro.md

普通 markdown，经安全渲染管线展示（**原始 HTML 不执行**；表格/列表/引用/链接可用）。「开始创建」按钮固定渲染在底部。痛点/亮点建议用表格或列表表达。

## 红线

- **蓝图（`blueprint.json`）和模板指令只能是纯数据**：禁止 JS 代码、禁止渲染函数——远程化后这等于让服务端往客户端注入任意代码。引擎对蓝图做 schema 白名单校验，不合法的整包跳过并在控制台告警。
- **代码只允许出现在 `skill/` 的资源文件里**。它们随 `SKILL.md` 一起安装，由 Bot 的 agent 执行；信任边界是安装时的安全扫描（规划中，会扫描 Bot 蓝图和它自带的 Skill）。
