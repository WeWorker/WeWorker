# 快捷路由页面（设置 → 扩展 → 快捷路由）

一句话：**左边是你能直接说的问法，右边是命中后真正执行的只读命令**。按站点分组，两边都能复制。

## 1. 页面结构

```
待审核（有候选时展开；为空时一行说明 + 「为什么是空的？」）
说明条（左边照说，右边照抄）
工具条：搜索 / 来源（全部·系统内置·我的）/ 站点 / 统计 / 复制全部
列头：问题 · 你可以直接这样说     快捷命令 · 命中后执行
站点分组（可折叠）
  └ 行：问法（可复制） → 命令（可点击复制）
        副信息：命中方式 · 固定/可替换参数 · 来源 · 状态 · 删除（仅本地）
```

## 2. 接口

`GET /router/fast-routes?workId=…` 返回：

```ts
type FastRouteRow = {
  id: string                 // 展示 key（本地路由的 id 是真实 route id）
  title: string
  siteName: string           // adapter id，分组用
  siteLabel?: string         // 站点展示名
  source: 'system' | 'local'
  trigger: 'question' | 'alias' | 'shortcut' | 'pattern' | 'scenario' | 'local'
  question: string           // 左列：可输入的原文
  command: string            // 右列：webcli call <tool> --key=value …（可直接复制执行）
  tool: string
  args?: Record<string, unknown>
  argKind: 'none' | 'fixed' | 'slot'
  slots?: { name: string; sample: string }[]
  argsTemplate?: string     // 原始 JSON 模板：槽位保持 <name>
  commandTemplate?: string  // 导出用：已按 shell 规则整条转义好的命令
  readOnly: true
  status?: 'ready' | 'suspended'   // 本地路由
  reason?: string
  revision?: number          // 本地路由删除用
  localRouteId?: string
}
```

行来源：

| 层 | trigger | question 取值 | 参数 |
| --- | --- | --- | --- |
| `routes` | `question` | `examples[0]` → `title` → `id` | `args`（固定） |
| `aliases` | `alias` | `alias`（如 `!example`） | `args`（固定） |
| `shortcuts` | `shortcut` | `examples[0]` | `extract` 的 arg 名 + 最近执行值 |
| `patterns` | `pattern` | 模板表达式（用真实值渲染） | 模板槽位 + 最近执行值 |
| `scenario-routes` | `scenario` | `promptTemplates[0]`（无则 scenarioId） | `args.slot` / `args.const` |
| 本地已批准 | `local` | 用户当时的整句 | `args`（固定） |

只有当前 `routableTools`（存在 + 可直调 + 只读）里的系统工具会出现在列表；本地路由即使暂时不可用也保留，并标注「已暂停」。

## 3. 参数

- 右列命令一律是 `webcli call <tool> --key=value …`：`webcli` 只接受 flag 形态与 `--args`，
  把参数写成裸 JSON 位置参数会被 CLI 以 `Unexpected positional argument` 拒绝，所以不做那种展示。
- **固定参数**：配置里写死的 `args`，命令可直接复制执行。同一工具的多条路由各用各的固定参数
  ——一条固定查 `--status=open`、一条固定查 `--status=closed`，不会因为「最近一次查的是 closed」
  就都变成 closed。
- **可替换参数**：模板/场景里的槽位，只有**路由自己声明**的槽位才取最近一次真实执行值；没有真实值
  就显示 `<name>`（写成 `--month='<month>'`）。左列问法与右列命令里同一个值用同色高亮。
- 值能裸写就裸写（`--mode=event`、`--limit=20`、`--month=本月`），含空格/元字符的整段单引号
  包裹（`--keywords='a b'`、`--keywords='<keywords>'`）；`'` 仍按 POSIX 规则写成 `'\''`，
  所以 `O'Brien` 复制到 bash/zsh 后参数不会错位。单行复制与 Markdown 导出用的是同一段后端生成的
  文本，前端不再自己拼引号。
- 导出 Markdown 时槽位写成 `<name>`，固定参数照原样保留，不拿示例值冒充默认值。

## 4. 候选审核

候选有两种来源：

1. **可信回执**：Agent 调 `weworker_read_query` 且业务成功、整轮仅一次调用；
2. **Shell 观测**：这一轮**最后执行的命令**是一次成功的 `webcli call <tool>`。命令由
   `shell-webcli-call.ts` 严格解析（拒绝管道、重定向、变量展开、子 shell、`--args-file`），
   参数只当**提案**，不当执行凭证。接受 CLI 自己的三种参数形态：`--key=value`（Agent 被要求
   使用的官方形态）、`--args '<json>'`、一个裸 JSON 对象 token；`--key=value` 得到的字符串会按
   工具 schema 声明的类型补齐（`--pageSize=100` → `pageSize: 100`），类型对不上就原样交给校验拒绝。

无论哪种来源，启用前都要：

- `POST /candidates/:id/test`：服务端用私有固定参数真跑一次只读查询，首次空 `displayFields`
  时用 `discoverLocalRouteFields` 给出安全字段，返回预览与一次性 token；
- `POST /candidates/:id/approve`：字段集合必须与预览一致，token + revision 校验通过才落盘；
- **token 绑定候选**：票据里记着发牌时的候选 ID、工作区和预览输入（问法 + 工具 + 固定参数），
  批准时与 URL 里的候选逐项比对，不一致直接拒绝。两个候选的展示列和版本一样时也不能互相借票
  ——否则会出现「保存 A、移除 B」；
- 改任一展示字段立即回到未测试状态，必须重测。

候选的作用域是**工作区**，不是对话：列表按 `workspaceId` 返回整个工作区的候选，测试/启用也按
`workspaceId` 放行，所以同一工作区里切换对话后，列表里点得到的候选都能直接测试和启用。

已知边界（有意为之，不是缺陷）：

- 自由文本字符串参数（schema 里没有 `enum`）不落盘——任意字符串可能带身份、URL 或密钥，因此
  这类工具（如站内搜索的 `keyword`）暂时不能启用为快捷路由；
- 参数里出现 `--args-file` 或同名参数重复（CLI 会聚合成数组）时放弃这条候选，不猜语义；
- manifest 里省略 `additionalProperties`、参数带 `default`、解析器留下 `x-webcli-*: undefined`
  这类占位都不再导致「工具不可用」——只按真正声明过的键做校验。

## 5. 空状态

- 没有待审核：解释两种候选来源，以及「管道/重定向/变量展开/最后一条不是查询」为什么不算。
- 没有可展示路由：提示启用站点并配置 `routes` / `aliases` / `patterns`。
- 本地路由文件不可读：显式报错，不覆盖原文件。

## 6. 验证

- `backend-ts`：`npm run typecheck`、`npm run test:ci`（`fast-route-rows.test.ts` 覆盖固定参数保留与
  单引号转义，`fast-route-flow.test.ts` 覆盖交叉借票、跨对话候选，扩展 `local-approved-routes.test.ts`）。
- `renderer`：`node --test renderer/src/__tests__/fast-routes-*.test.js`、`npm run build:renderer`。
