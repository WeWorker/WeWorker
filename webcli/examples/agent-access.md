# 让已授权的应用调用工具

宿主在自己的信任边界内安装此软件包。首次配对时，用 `tool-center.js` 的 `registerToolAgent({ id, name, publicKey, account })` 注册应用。publicKey 为 Ed25519 SPKI PEM 公钥。免登录工具可省略 account，调用时使用账号标识 `local`。需绑定身份时，宿主从已核验的身份提供方取得 account.subject，另分配不含身份信息的 account.id。私钥留在宿主的受保护签名服务。模型和网页都不应读写授权文件、宿主环境或签名服务。

在工具中心为该应用和账号授予具体工具的读或写权限，选择到期时间。管理和执行必须使用同一个安装来源、profile 及数据目录。桌面和独立 npm 默认隔离。注册和授权不会登录网站或创建上游凭据。

## 本机对话的只读授权

对于使用独立官方账号的只读工具，宿主可以单独调用 `registerToolAccount({ id, subject })` 登记已核验的账号。该步骤不需要注册外部应用。宿主提供不含个人信息的唯一标识 `id` 和上游已确认的身份 `subject`。请勿传递口令、令牌或密钥。登记只保存绑定关系。

在桌面工具中心打开「工具目录」，选择支持本机授权的工具、已登记账号和「本机对话」，确认授权时长。每个工具同时只接受一个本机账号。换号前，在「工具授权」中撤销原授权。更换工具版本、停用工具或撤权会让旧的授权引用失效。

只有通过桌面对话本身的权限检查后，工具才能使用这项授权。外部应用不能以 `desktop:chat` 注册或创建会话。外部应用的签名授权不会自动授予本机对话，网页和模型也不能指定另一个账号。

## 连接与发现

[启动器](trusted-launcher.mjs) 只在受信应用中导入。entry 必须是部署时固定并校验的包入口绝对路径。sign 接收待签名的 Buffer 并返回签名字节。示例默认拒绝写请求。不要把来自模型的任意环境、程序路径和函数传给启动器。

```js
import { launchToolClient } from './trusted-launcher.mjs';
import { once } from 'node:events';

export async function search({ entry, principal, sign, env }, query) {
  const child = launchToolClient({ entry, principal, sign, env, action: 'search' });
  const done = once(child, 'close');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.resume();
  child.stdin.end(JSON.stringify({ query, limit: 5 }) + '\n');
  const [code] = await done;
  if (code !== 0) throw new Error('Discovery failed');
  return JSON.parse(output);
}
```

principal 包含宿主分配的 agentId、accountId 和 sessionId。每个会话固定这三个值。应用对接一次后按需查询，无须固化工具清单。新工具须完成审核、安装和授权。撤权、变更版本和切换会话后，旧引用不能继续执行。

| 受信 CLI | SDK 会话 | MCP 工具 | 请求字段 |
|---|---|---|---|
| tools search | search | search_tools | query、offset、limit |
| tools describe | describe | describe_tool | id、ref |
| tools status | authStatus | get_auth_status | id、ref |
| tools call | call | call_tool | id、ref、args，写请求另需 requestId |

SDK 只在可信进程内使用 `openToolSession({ agentId, accountId, sessionId, signal })`。读调用支持 `session.call(input, abortSignal)`。需要网站任务时由宿主提供已绑定账号的 host.invokeBound 实现，检查任务授权、摘要和取消。缺少绑定时工具不可用。外部应用不得将签发身份或批准写入的函数暴露给模型。

使用 `serve-mcp` 动作时，通过返回的子进程 stdin/stdout 收发逐行 JSON-RPC。先发送 initialize，再发送 notifications/initialized。随后通过 tools/list 和 tools/call 调用。发送 notifications/cancelled 并携带 requestId 可取消对应的 JSON-RPC 请求。关闭输入流或失去宿主连接会取消进行中的调用。旧 mcp 命令保留原行为。

## 返回值与故障处理

从 search 返回的 items 逐项读取 id 和 ref。根据 describe 的 schema 传入原始业务字段。status 不会自动登录。调用结果包含 id、source、version、status 和 data。保留上游分页与不完整标记，空列表不能解释为未经验证的事实。timeoutMs 可以缩短调用时限，最大 45000 毫秒。

使用写工具时还要提供宿主交互式 confirm 函数，向用户显示工具、绑定账号、操作和完整业务参数。仅在明确批准具体意图后返回 true。相同意图应始终使用相同 requestId。执行器在派发前独占记录请求。出现 OUTCOME_UNKNOWN、断连、部分结果或响应丢失，先核对真实结果，禁止自动重试。仅向界面展示脱敏的错误类别。
