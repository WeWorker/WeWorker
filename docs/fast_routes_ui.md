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
  command: string            // 右列：webcli call <tool> + 参数
  tool: string
  args?: Record<string, unknown>
  argKind: 'none' | 'fixed' | 'slot'
  slots?: { name: string; sample: string }[]
  argsTemplate?: string      // 导出用：槽位保持 <name>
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

- **固定参数**：配置里写死的 `args`，命令可直接复制执行。
- **可替换参数**：模板/场景里的槽位。左列问法与右列 JSON 里同一个值用同色高亮；值来自**最近一次真实执行**
  （work 中落库的 `timing.routeArgs`），没有真实值就显示 `<name>`，不拿配置示例冒充。
- 导出 Markdown 时槽位写成 `<name>`，不把示例值当默认值。

## 4. 候选审核

候选有两种来源：

1. **可信回执**：Agent 调 `weworker_read_query` 且业务成功、整轮仅一次调用；
2. **Shell 观测**：这一轮**最后执行的命令**是一次成功的 `webcli call <tool>`。命令由
   `shell-webcli-call.ts` 严格解析（拒绝管道、重定向、变量展开、子 shell、未知开关），
   参数只当**提案**，不当执行凭证。

无论哪种来源，启用前都要：

- `POST /candidates/:id/test`：服务端用私有固定参数真跑一次只读查询，首次空 `displayFields`
  时用 `discoverLocalRouteFields` 给出安全字段，返回预览与一次性 token；
- `POST /candidates/:id/approve`：字段集合必须与预览一致，token + revision 校验通过才落盘；
- 改任一展示字段立即回到未测试状态，必须重测。

## 5. 空状态

- 没有待审核：解释两种候选来源，以及「管道/重定向/变量展开/最后一条不是查询」为什么不算。
- 没有可展示路由：提示启用站点并配置 `routes` / `aliases` / `patterns`。
- 本地路由文件不可读：显式报错，不覆盖原文件。

## 6. 验证

- `backend-ts`：`npm run typecheck`、`npm run test:ci`（新增 `fast-route-rows.test.ts`，扩展 `local-approved-routes.test.ts`）。
- `renderer`：`node --test renderer/src/__tests__/fast-routes-*.test.js`、`npm run build:renderer`。
