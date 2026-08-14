# AI Team Hub：AgentCore 作为 DSH 插件的企业级实现方案

> 文档状态：目标架构基线。DSH 侧 Integration Client、Gateway、SubagentProvider、人工审批桥、受控写入策略与 Artifact 完整性校验已经实现；AgentCore 服务端 Facade、耐久 Outbox、显式本地写回和跨进程审批恢复尚未实现。准确进度见[实现状态](implementation.md)。本文不代表 DeepSeek Harness 或 AgentCore 上游项目的官方路线图。

> 设计基线：`deepseek-harness@47f943859b`、`AgentCore@50c910ab`。本文设计的是生产级集成边界，不是把 AgentCore 源码直接复制进 dsh Monorepo。

## 一、执行摘要

### 1.1 推荐方案

将 AgentCore 独立部署为企业内部的 Multi-Agent 执行服务，在 dsh 中安装一组私有插件，通过版本化的 Integration API 调用 AgentCore。

```text
DSH = 主 Agent、用户入口、最终审批者和会话事实源
AgentCore = 远程团队执行器、DAG 编排器和专业工作区执行环境
```

从 dsh 看，AgentCore 的“一支 CEO + Worker 团队”应当表现为一个远程能力，而不是第二个顶层应用。推荐同时提供两种调用面：

| 调用面 | 适用场景 | 语义 |
|---|---|---|
| `agentcore_team` 工具 | 长任务、可暂停任务、需要进度/产物/审批的任务 | AgentCore 原生团队运行，支持前台和耐久后台模式 |
| `SubagentProvider` 适配器 | dsh 原生 `subagent` 和 `workflow` 需要调用 AgentCore 时 | 一个 AgentCore 团队映射为一个 dsh 远程一次性子 Agent |

插件内部不直接依赖 AgentCore 当前面向桌面/手机的全部 REST/SSE API，而依赖新增的、稳定的 `/v1/integrations/dsh/*` 适配层。该适配层复用 AgentCore 现有 Conversation、Runtime、Journal、Interaction 和 Workspace 服务。

### 1.2 不采用的方案

- 不在 Node.js 插件进程中嵌入 FastAPI、PostgreSQL 和 AgentCore Runtime。
- 不将 AgentCore Desktop 或 Mobile UI 嵌进 dsh Web UI。
- 不让 dsh Workflow Engine 和 AgentCore DAG 同时拆分同一层任务。
- 不在生产中使用普通用户登录 JWT 作为服务间长期凭据。
- 不把 AgentCore 内部几十种 SSE 事件逐个暴露给 dsh。
- 不依赖两台机器都能访问的本地绝对路径或共享 NFS。
- 不承诺跨网络“恰好一次”；采用幂等命令、至少一次事件和消费端去重。

## 二、现有能力与关键缺口

### 2.1 dsh 已有的合适扩展点

dsh 已提供 `ctx.subagents`，允许注册具名的远程 `SubagentProvider`。Provider 的主要契约是：

- `start(request)` 建立远程运行并返回 `SubagentRun`。
- `SubagentRun.result` 返回最终 `output`、可选结构化值和 `stopReason`。
- `dispose()` 必须幂等，负责取消剩余工作并等待资源停稳。
- 远程 Provider 可以将 `localAgent` 设为 `undefined`，并自行生成父级命名空间内的 Run ID。
- dsh 已有 ACP、Codex、Claude Code 和 dsh SDK 等进程外 Provider，可作为生命周期实现参考。

dsh 还提供：

- `ctx.credentials`：配置只保存凭据引用，每次操作解析真实凭据。
- `ctx.userQuestions`：在活跃根 Agent 运行中向用户提问。
- `ctx.approval`：一次性、失败关闭的工具审批。
- `ctx.jobs`：进程内后台任务控制，但当前本地实现不保证跨进程重启恢复。
- Session Event：记录可恢复的运行事实，并可供 Web UI 投影。
- Client Plugin/Remote：给 Web UI 增加自定义状态、卡片和控制操作。

### 2.2 AgentCore 已有的可复用能力

AgentCore 当前已有：

- 创建 Conversation，并支持 `client_request_id` 幂等。
- `POST /conversations/{id}/messages` 启动任务并返回 SSE。
- 执行与 SSE 请求断开解耦，客户端断线不会自动取消运行。
- `GET /conversations/{id}/stream` 支持重连，`Last-Event-ID` 使用 `<turn_id>:<seq>` 游标。
- 显式停止、恢复快照、热交互处理、冷检查点恢复。
- CEO、Worker、DAG、辩论、检查点、工作区、Git、浏览器和引用系统。
- Journal 和部分可恢复运行状态。

### 2.3 直接调用现有 UI API 的缺口

当前 API 主要面向用户客户端，而不是企业服务间集成：

- 鉴权主体是用户 Cookie 或 Bearer Access JWT，没有标准服务账号和租户级 OAuth Client Credentials。
- SSE 事件是产品内部前端协议，变化频率和事件数量不适合作为外部稳定契约。
- 热审批依赖进程内 Pending Future；服务重启后可能转为 orphan，不能满足企业长任务恢复要求。
- 同会话 FIFO 队列是进程内状态，重启会清空。
- 当前 Conversation API 将聊天、模型、工作区和产品 UI 语义暴露给调用方，dsh 插件不应该理解这些内部细节。
- AgentCore 和 dsh 的权限词汇不同，缺少统一的策略求交和审批映射。

因此，POC 可以复用现有 API，生产版必须增加 Integration Facade。

## 三、总体架构

```mermaid
flowchart LR
  U[用户 / DSH Web] --> DA[DSH Root Agent]
  DA --> T[agentcore_team Tool]
  DA --> S[dsh subagent / workflow]
  S --> SP[AgentCore SubagentProvider]
  T --> G[ctx.agentCore Gateway]
  SP --> G
  G --> C[AgentCore Integration Client]
  C -->|mTLS + OAuth2| API[AgentCore DSH Integration API]
  API --> O[AgentCore Orchestrator / CEO]
  O --> W[Worker DAG]
  W --> WS[Remote Workspace / gVisor]
  API --> J[Journal + Integration Event Outbox]
  J -->|SSE + Last-Event-ID| C
  C --> E[DSH Session Events]
  E --> UI[DSH AgentCore UI Plugin]
  C --> I[Question / Approval Bridge]
  I --> U
```

### 3.1 权威归属

| 主题 | 唯一权威 |
|---|---|
| 用户当前意图、dsh 主会话、最终回答 | dsh |
| AgentCore 团队内部计划、Worker、DAG 和运行日志 | AgentCore |
| 远程运行状态 | AgentCore；dsh 保存可重建的投影和远程 ID |
| 企业身份、租户、配额和策略 | 企业 IAM/Policy Service |
| 远程执行期间的工作区 | AgentCore Workspace |
| 本地工作区最终写入 | dsh；只能在远程产物经过验证和审批后落地 |
| 审批最终决定 | 用户或企业策略；dsh 是交互入口，AgentCore 执行决定 |
| 成本明细 | AgentCore 记录内部调用；dsh 记录本次远程能力汇总 |

### 3.2 编排边界

一次任务只能有一个“拆解负责人”：

- dsh 认为任务需要 AgentCore 时，将完整交付目标交给 AgentCore。
- AgentCore CEO 负责内部 Worker 拆分、DAG、辩论和复核。
- dsh 不再将 AgentCore 返回的内部 Worker 重新包装成自己的 subagent 树。
- AgentCore Worker 不允许反向调用同一 `agentcore_team` 能力，防止递归环路。
- 请求携带 `orchestration_depth=1`，服务端拒绝超过租户策略的嵌套。

## 四、组件设计

### 4.1 AgentCore 侧组件

建议在 AgentCore 中增加：

```text
apps/server/agentcore/integrations/dsh/
  auth.py              # 服务主体、OBO 用户、scope 校验
  contracts.py         # 外部稳定请求/响应/Event v1
  routes.py            # /v1/integrations/dsh/*
  service.py           # facade，调用现有 conversation/runtime/workspace 服务
  run_links.py         # 外部 run 与 conversation/turn 的映射
  event_projection.py  # 内部事件 -> 稳定集成事件
  outbox.py            # 耐久事件序列和游标
  policy.py            # 企业策略与 AgentCore 权限轴求交
  artifacts.py         # 产物清单、签名 URL、扫描状态
```

数据库新增两张最小表：

#### `integration_run_links`

| 字段 | 说明 |
|---|---|
| `id` | AgentCore Integration Run ID，UUID/ULID |
| `tenant_id` | 企业租户 |
| `principal_id` | 服务主体 |
| `subject_user_id` | 可选的代用户主体 |
| `external_session_id` | dsh Session ID |
| `external_call_id` | dsh Tool Call ID 或委派 ID |
| `idempotency_key` | 创建幂等键，租户内唯一 |
| `conversation_id` | AgentCore Conversation ID |
| `turn_id` | 当前 AgentCore Turn ID |
| `status` | `accepted/running/waiting/completed/failed/cancelled` |
| `workspace_kind/ref` | Git、Snapshot 或 None 的引用 |
| `policy_snapshot` | 启动时生效的不可变策略摘要 |
| `budget_snapshot` | Token、金额、并发和墙钟预算 |
| `created_at/updated_at/finished_at` | 生命周期时间 |

#### `integration_event_outbox`

| 字段 | 说明 |
|---|---|
| `run_id` | 所属 Integration Run |
| `seq` | Run 内单调递增序号，联合唯一 |
| `event_id` | 全局事件 ID |
| `type` | 稳定事件类型 |
| `payload` | 版本化 JSON |
| `occurred_at` | 事件发生时间 |
| `published_at` | 可选投递时间，仅作观测 |

Outbox 不是第二份业务事实源。它是 AgentCore Journal/Run 状态到外部契约的耐久投影，可以从权威状态重建。

### 4.2 dsh 侧插件包

建议使用独立私有仓库和企业 npm scope：

```text
@company/agentcore-integration-client
  OpenAPI/JSON Schema 生成类型、OAuth、HTTP、SSE、重试、游标

@company/dsh-agentcore-gateway
  ctx.agentCore Service、运行映射、事件写入、恢复、产物下载

@company/dsh-tool-agentcore
  agentcore_team / agentcore_status / agentcore_cancel / agentcore_result

@company/dsh-subagent-agentcore
  将 ctx.agentCore 适配为具名 SubagentProvider

@company/dsh-ui-agentcore
  Web Client 节点、团队进度、审批卡、产物和诊断视图
```

拆包原因是 Service Definition、远程 Provider、模型工具和 UI 会独立演进。最小 POC 可以先合为一个包，进入生产前再拆分。

### 4.3 `ctx.agentCore` 服务接口

建议的 TypeScript 接口：

```ts
interface AgentCoreGateway {
  start(request: AgentCoreStartRequest): Promise<AgentCoreRunHandle>
  get(runId: AgentCoreRunId): Promise<AgentCoreRunSnapshot>
  attach(runId: AgentCoreRunId, after?: AgentCoreEventCursor): AsyncIterable<AgentCoreEvent>
  resolveInteraction(
    runId: AgentCoreRunId,
    interactionId: string,
    decision: AgentCoreInteractionDecision,
    idempotencyKey: string,
  ): Promise<void>
  cancel(runId: AgentCoreRunId, reason?: string): Promise<AgentCoreRunSnapshot>
  artifacts(runId: AgentCoreRunId): Promise<AgentCoreArtifact[]>
}

interface AgentCoreRunHandle {
  readonly id: AgentCoreRunId
  readonly result: Promise<AgentCoreResult>
  cancel(reason?: string): Promise<void>
  dispose(): Promise<void>
}
```

`dispose()` 只释放 dsh 侧监听资源；是否取消远程任务由运行模式决定：

- `foreground`：默认取消远程任务并等待终态。
- `durable`：默认 detach，不取消；显式 `agentcore_cancel` 才取消。

### 4.4 dsh SubagentProvider

Provider 建议属性：

```ts
class AgentCoreSubagentProvider implements SubagentProvider {
  readonly name = 'agentcore'
  readonly inheritsParentContext = false
  readonly capabilities = {
    outputSchema: false,
    depthLimit: false,
    toolFilter: false,
    persona: false,
  }
}
```

这些能力必须诚实标为 `false`：AgentCore 当前不能严格执行 dsh 的 `outputSchema`、`maxDepth`、`toolFilter` 和 per-child persona 约定。将来只有在 AgentCore Integration API 明确提供并验证同等语义后才能开启。

Provider 行为：

1. 从 `request.parent` 获取 dsh Session ID、Workspace Resolver 和策略上下文。
2. Provider 自铸 `externalCallId`，先把它写入 `agentcore/run-requested` 事件，再以 `sessionId + externalCallId` 生成稳定幂等键。通用 `SubagentStartRequest` 不保证携带 Tool Call ID；只有 `agentcore_team` 工具路径可以直接采用 `exec.callId`。
3. 使用该幂等键调用 `ctx.agentCore.start()`；如果本地在响应前中断，恢复时复用同一键查询或重试。
4. 消费 SSE，但只把摘要事件写入 dsh Session；不把所有 Token Delta 写两份。
5. 遇到交互事件时调用交互桥接。
6. 终态映射为 dsh `SubagentResult`。
7. `request.signal` 或 `dispose()` 触发远程取消；取消必须幂等。

结束原因映射：

| AgentCore | dsh Subagent |
|---|---|
| `completed` | `completed` |
| `cancelled` | `aborted` |
| 预算达到上限 | `max-tokens` 或扩展的 `budget-exhausted` |
| 用户/策略拒绝开始 | `refusal` |
| 模型、工具、传输或恢复失败 | `error` |

### 4.5 模型工具

`agentcore_team` 不应只返回一段文本，应返回规范 JSON：

```json
{
  "runId": "acr_01...",
  "status": "completed",
  "summary": "...",
  "artifacts": [
    {
      "id": "art_01...",
      "path": "reports/review.md",
      "mediaType": "text/markdown",
      "sha256": "...",
      "scanStatus": "clean"
    }
  ],
  "usage": {
    "inputTokens": 12000,
    "outputTokens": 4000,
    "estimatedCost": 1.25,
    "currency": "CNY"
  },
  "warnings": []
}
```

建议参数：

| 参数 | 说明 |
|---|---|
| `task` | 完整交付目标，必填 |
| `mode` | `foreground` 或 `durable` |
| `workspace` | `none/current-git/snapshot` |
| `expected_deliverables` | 预期产物类型与验收条件 |
| `budget` | 最大 Token、金额、并发、墙钟时间 |
| `interaction_policy` | `bridge/fail-closed/preauthorized` |
| `model_profile` | 企业允许的 AgentCore 模型组合引用 |

配套工具：

- `agentcore_status(run_id)`：读取非消费式状态。
- `agentcore_result(run_id, wait?, timeout_ms?)`：等待或读取终态和产物。
- `agentcore_cancel(run_id, reason?)`：显式取消。
- `agentcore_interactions(run_id)`：列出当前待处理决策，主要供恢复后使用。

不要复用 dsh 本地 `ctx.jobs` 作为远程耐久事实源。它当前是进程内注册表，重启会丢失 Job ID。可以把前台运行投影到 `ctx.jobs` 以复用 UI，但企业远程 Run ID 必须始终可直接查询和恢复。

## 五、Integration API 契约

### 5.1 路由

建议最小 API：

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/v1/integrations/dsh/runs` | 幂等创建并启动团队运行 |
| `GET` | `/v1/integrations/dsh/runs/{run_id}` | 读取状态快照 |
| `GET` | `/v1/integrations/dsh/runs/{run_id}/events` | SSE 事件流和游标重放 |
| `POST` | `/v1/integrations/dsh/runs/{run_id}/interactions/{interaction_id}` | 幂等解决交互 |
| `POST` | `/v1/integrations/dsh/runs/{run_id}/cancel` | 幂等取消 |
| `GET` | `/v1/integrations/dsh/runs/{run_id}/artifacts` | 产物清单 |
| `POST` | `/v1/integrations/dsh/runs/{run_id}/artifacts/{artifact_id}/download-token` | 获取短时下载令牌 |
| `GET` | `/v1/integrations/dsh/capabilities` | 协议版本和服务能力协商 |

### 5.2 创建请求

```json
{
  "contractVersion": "1.0",
  "externalSessionId": "dsh-session-id",
  "externalCallId": "tool-call-id",
  "task": {
    "content": [{ "type": "text", "text": "审查并修复这个仓库" }],
    "expectedDeliverables": ["patch", "test-report", "summary"]
  },
  "workspace": {
    "kind": "git",
    "repository": "https://git.example.com/team/repo.git",
    "baseRef": "refs/heads/main",
    "baseSha": "abc123..."
  },
  "policy": {
    "network": "restricted",
    "fileWrite": "workspace-only",
    "command": "sandboxed",
    "gitPush": "deny",
    "requiresHumanFor": ["credential-use", "external-write", "create-pr"]
  },
  "budget": {
    "maxWallSeconds": 1800,
    "maxParallelAgents": 6,
    "maxInputTokens": 200000,
    "maxOutputTokens": 50000,
    "maxCost": { "amount": 20, "currency": "CNY" }
  },
  "callback": {
    "mode": "sse"
  }
}
```

HTTP Header：

```text
Authorization: Bearer <short-lived-service-token>
Idempotency-Key: <tenant-scoped-stable-key>
Traceparent: <w3c-trace-context>
X-Correlation-ID: <dsh-session/call correlation>
```

### 5.3 稳定事件模型

不要外泄所有 AgentCore 内部事件。Integration Event v1 只保留业务稳定语义：

```ts
type AgentCoreIntegrationEventType =
  | 'run.accepted'
  | 'run.started'
  | 'run.progress'
  | 'team.plan'
  | 'worker.started'
  | 'worker.progress'
  | 'worker.completed'
  | 'interaction.required'
  | 'interaction.resolved'
  | 'artifact.created'
  | 'usage.updated'
  | 'run.completed'
  | 'run.failed'
  | 'run.cancelled'
```

事件信封：

```json
{
  "schemaVersion": 1,
  "eventId": "evt_01...",
  "runId": "acr_01...",
  "seq": 42,
  "type": "worker.completed",
  "occurredAt": "2026-08-14T10:00:00Z",
  "payload": {}
}
```

要求：

- `seq` 在单个 Run 内严格递增。
- SSE `id:` 使用 `<run_id>:<seq>`。
- 服务端支持 `Last-Event-ID` 重放。
- 客户端按 `eventId` 或 `(runId, seq)` 去重。
- 未知新增事件必须可忽略；破坏字段语义才升级 `schemaVersion`。
- Token Delta 可作为易失流事件，不进入耐久 Outbox；最终输出和终态必须耐久。
- 大 payload 存对象存储，事件只带引用、哈希和大小。

### 5.4 幂等与并发控制

- 创建：同租户同 `Idempotency-Key` 必须返回同一个 Run。
- 交互解决：同 `interaction_id + idempotency_key` 重试返回第一次决定。
- 取消：多次取消返回当前状态，不重复产生副作用。
- 产物：以内容哈希去重，清单条目不可原地换内容。
- 同一 Run 的状态更新使用乐观锁或版本号。
- 终态首次写入优先；取消与完成竞争时，数据库已经提交的终态获胜。
- 不把 HTTP 超时解释为创建失败；客户端必须用同一幂等键查询或重试。

## 六、工作区与产物方案

### 6.1 推荐的三种工作区模式

| 模式 | 适用场景 | 生产建议 |
|---|---|---|
| `none` | 纯调研、分析、文本任务 | 直接使用 |
| `git` | 企业代码仓库 | 首选 |
| `snapshot` | 非 Git 文件、文档目录、小型工作区 | 使用内容寻址对象存储 |

不要将 dsh 的 `cwd` 直接传给远程 AgentCore。绝对路径只在同一主机开发模式中有效，不是企业协议。

### 6.2 Git 模式

1. dsh 解析仓库 remote、base ref 和 base SHA。
2. AgentCore 通过企业 Git Credential Broker 获取短时、最小权限凭据。
3. AgentCore 在隔离工作区 clone 指定 SHA。
4. 运行期间 AgentCore 独占远程工作区写入。
5. 输出 commit/patch/diff/test report。
6. dsh 展示差异并请求最终审批。
7. 由 dsh 或独立 Git Service 执行 push/PR；AgentCore 默认无 push 权限。

基于 SHA 而不是仅基于分支名，防止运行期间基线漂移。应用结果前再次检查 base SHA；不一致则进入三方合并或要求重跑。

### 6.3 Snapshot 模式

- dsh 构建 manifest：相对路径、大小、SHA-256、媒体类型。
- 忽略 `.git`、依赖缓存、密钥文件和企业策略禁止路径。
- 文件分块上传对象存储，使用短时预签名 URL。
- AgentCore 只获得本 Run 对应的只读输入和隔离写层。
- 输出同样以 manifest + content hash 返回。
- dsh 在本地执行路径检查、病毒扫描、密钥扫描和 Diff 后再落地。

默认限额建议作为租户配置，而不是硬编码：总字节数、单文件大小、文件数和二进制类型白名单。

### 6.4 单写者原则

远程运行期间不得同时让 dsh 和 AgentCore 修改同一工作区。推荐：

- AgentCore 写远程隔离副本。
- dsh 本地目录保持只读观察。
- 最终通过 Patch、Commit 或 Artifact Apply 显式合回。

这比双向实时文件同步更容易审计、回滚和处理冲突。

## 七、审批与交互桥接

### 7.1 策略求交

实际权限必须是三者交集：

```text
有效权限 = DSH 会话策略 ∩ 企业租户策略 ∩ AgentCore 运行策略
```

任何一侧拒绝都必须拒绝，后挂载的插件不能重新放宽权限。

### 7.2 前台模式

当 dsh 根 Agent 的当前轮次仍在等待 AgentCore 时：

1. AgentCore 发出 `interaction.required`。
2. 插件将普通问题、计划复核和团队开工映射到 `ctx.userQuestions.ask()`。
3. 工具高风险操作优先映射到 dsh Approval/UI 卡片。
4. 用户回答后，插件调用 Integration API 的 resolve endpoint。
5. AgentCore 继续运行。

需要保留 AgentCore 的交互类型、原始选项、风险理由和目标操作，不能只显示“是否允许”。

### 7.3 耐久后台模式

dsh 的一次性 Approval 要求活跃轮次，不能承担跨重启、跨小时的远程审批。因此后台模式必须有独立的“待办交互收件箱”：

- `interaction.required` 写入 AgentCore Outbox 和 dsh Session Event。
- dsh UI Plugin 显示待处理卡片。
- 卡片直接调用 dsh Host Remote，再由 Gateway 解决 AgentCore 交互。
- 无 UI、Headless 或超时情况下默认失败关闭，不自动批准。
- 可配置“取消任务”或“保持等待”，不允许默认按模型假设继续高风险操作。

### 7.4 决策映射

| AgentCore 决策 | dsh 表现 |
|---|---|
| 开工/组队授权 | 计划/团队审阅卡 |
| 工具 Approval | 一次性操作审批 |
| Worker escalation | 用户问题，可带自由文本 |
| Plan review | 计划审阅意图 |
| Client tool | 默认不向远程 AgentCore开放；需专门设备履约协议 |
| Stage card / debate | 领域卡片；未知客户端退化为选项表单 |

第一版禁止 AgentCore 远程调用 dsh 本机 Client Tool。后续若要支持，必须建立设备注册、能力声明、一次性窄票和结果签名，不能把任意 JSON-RPC 透传到桌面。

## 八、会话事件与 UI 投影

### 8.1 dsh Session Event

插件只记录对恢复和审计有意义的摘要：

```text
agentcore/run-requested
agentcore/run-linked
agentcore/run-status
agentcore/interaction-required
agentcore/interaction-resolved
agentcore/artifact
agentcore/run-ended
```

事件至少包含 `runId`、`externalCallId`、状态、远程游标和契约版本。不要把完整 Worker Token 流复制到 dsh 日志，否则会产生大量重复存储和上下文污染。

模型可见内容：

- 中间进度默认只给 UI，不进入模型历史。
- 真正影响 dsh 下一步决策的阻塞、产物和最终摘要必须通过日志化工具结果或注入消息进入模型历史。
- 最终工具结果保留结构化 Run ID、状态、摘要和产物引用。

### 8.2 UI 最小功能

- AgentCore 团队 Run 卡片：状态、阶段、耗时、Worker 数。
- Worker 列表或只读 DAG 视图。
- 待审批/待回答卡片。
- 产物列表、扫描结果、Diff 和下载。
- 取消、重连、复制诊断 ID。
- 成本和预算进度。

UI 不直接连接 AgentCore；所有请求经过 dsh Host，保持同源鉴权和租户隔离。

## 九、安全设计

### 9.1 服务身份

生产推荐：

- dsh 到 AgentCore 使用 mTLS。
- OAuth 2.0 Client Credentials 或企业 Workload Identity 签发 5–15 分钟短 Token。
- Token 包含 `tenant_id`、`client_id`、`scopes`、`aud=agentcore-integration`。
- 需要用户归属时使用签名的 On-Behalf-Of 声明，不转发用户登录 Access Token。
- AgentCore 校验服务主体可代表的用户和项目范围。

建议 scope：

```text
agentcore.runs:create
agentcore.runs:read
agentcore.runs:cancel
agentcore.interactions:resolve
agentcore.artifacts:read
```

### 9.2 dsh 凭据配置

插件配置只存引用：

```yaml
- id: agentcore-gateway
  name: '@company/dsh-agentcore-gateway'
  config:
    baseUrl: https://agentcore.internal.example.com
    tenantId: engineering
    clientIdRef: AGENTCORE_CLIENT_ID
    clientSecretRef: AGENTCORE_CLIENT_SECRET
    tlsCaFile: /etc/company/ca.pem
```

真实值由 `ctx.credentials`、KMS 或工作负载身份提供，不写入 `cordis.yml`、日志和 Session Event。

### 9.3 数据与执行安全

- AgentCore Worker 在 gVisor/等效沙箱运行，默认禁止外网。
- 网络访问按域名、端口和用途做 allowlist，并通过审计代理。
- 凭据不进入模型上下文和沙箱环境；使用代理或一次性窄票。
- 输入 Snapshot 做密钥、PII 和恶意文件扫描。
- 输出 Artifact 做路径穿越检查、病毒扫描、密钥扫描和 MIME 校验。
- 下载 URL 短时有效、绑定租户/Run/Artifact，不允许目录枚举。
- Prompt Injection 不能改变企业策略；工具策略在模型外执行。
- 所有外部写入、Git Push、PR、生产命令默认需要显式审批。

### 9.4 多租户隔离

- 所有表、对象存储 key、缓存 key 和日志字段必须携带 `tenant_id`。
- Run 查询同时校验租户和服务主体，不依赖 Run ID 难猜。
- 每租户限制并发 Run、Worker、Token、金额、上传大小和事件连接数。
- 模型凭据和 Git 凭据按租户/项目隔离。
- 企业版建议支持数据区域、保留周期和删除证明。

## 十、可靠性与高可用

### 10.1 dsh 插件恢复

启动或 Session 恢复时：

1. 从 dsh Session Event 找出没有终态的 AgentCore Run。
2. 调用 `GET /runs/{id}` 获取权威状态。
3. 若仍运行，从最后持久游标重新 attach SSE。
4. 若等待交互，重建 UI 卡片。
5. 若已经终止，拉取终态和产物并补写缺失的 `run-ended`。

恢复是幂等的，同一 Run 在进程内只允许一个 Attach Owner；多个 UI 观察者读取本地投影。

### 10.2 AgentCore 水平扩展

当前部分 Run、队列和热交互使用进程内状态。生产 HA 至少需要：

- API Gateway 按 `conversation_id/run_id` 做粘性路由。
- PostgreSQL/Redis 中的 Run Owner Lease：`worker_id`、`lease_until`、`epoch`。
- Worker 定期续租；失联后由新 Worker 基于 Journal 抢占恢复。
- 每个 Run 单写者，所有写入校验 lease epoch，阻止旧 Worker 复活写入。
- 集成调用不使用当前进程内 FIFO 队列；同 Run 新指令进入耐久命令表。
- 所有 Integration Interaction 在暴露给 dsh 前先持久化；进程重启后可以重新建立等待者。
- 当前无法恢复的工具调用必须明确失败并产生可重试状态，不能无限显示 running。

在以上能力完成前，生产版应将运行时 Worker 设为有状态分片，滚动升级时先 drain 活跃 Run。

### 10.3 网络与重试

- 连接超时、首字节超时、SSE 空闲超时分别配置。
- SSE 15 秒心跳，客户端在多个心跳窗口缺失后重连。
- 仅对幂等 GET、带幂等键的 POST 和未收到确定响应的安全操作重试。
- 指数退避加抖动，并受总墙钟预算限制。
- 429 尊重 `Retry-After`，不在插件内形成请求风暴。
- Circuit Breaker 按租户 + AgentCore 集群隔离，不做全局永久熔断。
- AgentCore 不可用时，dsh 可以继续执行非 AgentCore 任务，并明确报告远程能力降级。

### 10.4 拟定 SLO

| 指标 | 建议目标 |
|---|---|
| Integration API 月可用性 | 99.9% |
| Run 创建接受延迟 | p95 < 2 秒 |
| 耐久事件产生到 dsh 可见 | p95 < 3 秒 |
| SSE 重连恢复 | p95 < 10 秒 |
| 取消请求确认 | p95 < 2 秒 |
| 取消后停止产生新副作用 | p95 < 30 秒，超时告警 |
| 终态/产物最终一致 | 99.99%，5 分钟内对账 |

模型任务成功率不应混入 API 可用性 SLO，应按任务类型、模型、工具和失败阶段单独统计。

## 十一、可观测与审计

### 11.1 统一关联字段

每条日志、Trace、事件和审计记录携带：

```text
tenant_id
dsh_session_id
dsh_call_id
agentcore_run_id
agentcore_conversation_id
agentcore_turn_id
trace_id
principal_id
subject_user_id（如有）
```

### 11.2 指标

- `agentcore_integration_runs_total{status,tenant}`
- `agentcore_integration_run_duration_seconds`
- `agentcore_integration_active_runs`
- `agentcore_integration_sse_reconnects_total`
- `agentcore_integration_event_lag_seconds`
- `agentcore_integration_interactions_pending`
- `agentcore_integration_budget_usage{kind}`
- `agentcore_integration_artifact_scan_total{result}`
- `agentcore_integration_api_errors_total{code}`
- `dsh_agentcore_orphan_runs`

### 11.3 错误分类

稳定错误码至少区分：

| 类别 | 示例 |
|---|---|
| 请求 | `INVALID_REQUEST`、`UNSUPPORTED_CONTRACT_VERSION` |
| 身份 | `UNAUTHENTICATED`、`FORBIDDEN_SCOPE`、`TENANT_MISMATCH` |
| 策略 | `POLICY_DENIED`、`INTERACTION_REQUIRED` |
| 配额 | `RATE_LIMITED`、`BUDGET_EXHAUSTED`、`CAPACITY_EXCEEDED` |
| 工作区 | `BASE_SHA_MISMATCH`、`WORKSPACE_TOO_LARGE`、`ARTIFACT_REJECTED` |
| 运行 | `MODEL_FAILED`、`TOOL_FAILED`、`RUN_NOT_RECOVERABLE` |
| 传输 | `UPSTREAM_UNAVAILABLE`、`EVENT_CURSOR_EXPIRED` |

错误响应带 `retryable`、`retryAfter`、`correlationId`，不要让插件解析中文或英文错误文本。

### 11.4 审计

必须审计：创建、模型/预算选择、策略快照、工作区读取、工具执行、审批请求与决定、凭据代理使用、产物下载、取消、Git 外部写入和管理员操作。

审计日志不得包含 API Key、完整凭据、敏感文件内容或未经脱敏的模型输入。

## 十二、配置建议

```yaml
- id: agentcore-gateway
  name: '@company/dsh-agentcore-gateway'
  config:
    baseUrl: https://agentcore.internal.example.com
    tenantId: engineering
    clientIdRef: AGENTCORE_CLIENT_ID
    clientSecretRef: AGENTCORE_CLIENT_SECRET
    contractVersion: '1.0'
    connectTimeoutMs: 3000
    requestTimeoutMs: 30000
    sseIdleTimeoutMs: 60000
    maxReconnects: 8
    foregroundDispose: cancel
    workspaceMode: git
    artifactApply: review

- id: subagent-agentcore
  name: '@company/dsh-subagent-agentcore'
  config:
    providerName: agentcore
    runMode: foreground
    maxWallSeconds: 1800
    maxParallelAgents: 6
    interactionPolicy: bridge

- id: tool-subagent-agentcore
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: agentcore
    toolName: agentcore_subagent
    maxDepth: provider-managed

- id: tool-agentcore
  name: '@company/dsh-tool-agentcore'
  config:
    enableDurableRuns: true
    defaultBudgetProfile: standard
```

所有部署可变值必须进入配置和校验，不在插件代码中硬编码。

## 十三、测试策略

### 13.1 契约测试

- Integration API 使用 OpenAPI + JSON Schema 作为机器可检验契约。
- AgentCore 生成 SDK；dsh 插件禁止手写重复 DTO。
- 每个事件类型有合法、缺字段、未知字段和版本兼容向量。
- CI 对 AgentCore producer 和 dsh consumer 跑同一套 conformance vectors。

### 13.2 插件单元测试

- 创建幂等、取消竞争、dispose 幂等。
- SSE 分帧、心跳、断线、乱序拒绝、重复去重、游标恢复。
- AgentCore 终态到 dsh stop reason 映射。
- 凭据不出现在日志、错误和 Session Event。
- Policy 求交只会收紧，不会放宽。
- Artifact 路径穿越、哈希不符和恶意 MIME 拒绝。

### 13.3 集成测试

- dsh 根 Agent -> `agentcore_team` -> AgentCore CEO/Worker -> 最终结果。
- 热审批、冷检查点、用户拒绝、交互超时。
- AgentCore 中途重启后恢复。
- dsh 中途重启后从 Session Event 和 Last-Event-ID 恢复。
- Git base SHA 漂移和合回冲突。
- 超预算、429、模型失败、工具失败、对象存储失败。
- 并发租户隔离和同幂等键竞态。

### 13.4 混沌与安全测试

- 运行中断网、SSE 代理重置、重复事件、数据库 failover。
- Lease 过期与双 Worker 竞争，验证旧 epoch 不能继续写。
- mTLS 证书轮换和 OAuth Key 轮换。
- 跨租户 Run ID、Artifact ID 和游标访问全部拒绝。
- Prompt Injection 尝试扩大网络、文件和 Git 权限必须失败。
- 大文件、压缩炸弹、恶意文档和软链接逃逸测试。

## 十四、分阶段实施计划

### Phase 0：契约定案

交付：

- Integration API v1 OpenAPI。
- 稳定事件词汇和错误码。
- 身份、工作区、审批和预算决策记录。
- 一套跨仓 conformance vectors。

退出条件：两边可以只依赖契约开发，不需要引用对方内部源码。

### Phase 1：只读前台 POC

范围：

- `ctx.agentCore` Gateway。
- `agentcore_team` 前台工具。
- `SubagentProvider` 适配器。
- `workspace=none` 和只读 Git clone。
- SSE 输出、取消和最终结果。
- 所有交互 fail-closed，不做远程写入。

退出条件：真实仓库分析任务连续运行，断开 SSE 后可用游标恢复，重复启动不产生重复 Run。

### Phase 2：审批、写入与产物

范围：

- `ctx.userQuestions`/Approval Bridge。
- Git 隔离分支或 Patch 产物。
- Artifact 扫描、Diff 和显式合回。
- 成本与预算。
- dsh Session Event 和基础 Run 卡片。

退出条件：写代码任务可以在不授予 AgentCore Push 权限的情况下，交付可验证 Patch、测试报告和审计记录。

### Phase 3：耐久后台与 HA

范围：

- Durable Run 工具族。
- Interaction Inbox。
- AgentCore Run Lease、耐久命令和所有交互恢复。
- dsh 重启恢复、AgentCore Worker 抢占恢复。
- 多租户限额、SLO 和告警。

退出条件：任一侧单实例重启不会丢 Run、审批、终态或产物；故障演练达到恢复目标。

### Phase 4：企业推广

范围：

- IAM/OBO、RBAC、数据区域和保留策略。
- 灰度租户、容量模型、计费/分摊。
- 插件和 AgentCore 版本兼容矩阵。
- 运维手册、应急降级和回滚。

退出条件：安全评审、容量测试、灾备演练和试点租户验收通过。

## 十五、版本与发布策略

- dsh 与 AgentCore 都在快速迭代，生产必须固定 commit 或发布版本。
- Integration Contract 独立版本化，不跟随任一仓库内部版本。
- 插件启动时调用 `/capabilities`，不兼容则加载失败，不静默降级。
- 维护兼容矩阵：插件版本、dsh 版本、AgentCore 版本、Contract 版本。
- 数据迁移采用 expand/migrate/contract，确保滚动升级期间新旧实例可共存。
- 事件消费者必须先支持新字段/新事件，再由 producer 开始发送。
- 回滚不得删除已写入的新事件和 Run；旧版本至少能忽略未知事件并读取终态。

## 十六、首个可交付切片

建议第一刀只做“AgentCore 远程团队代码审查”：

```text
输入：Git URL + 固定 base SHA + 审查目标
权限：只读、无 Git Push、受限 Web、无本机 Client Tool
AgentCore：CEO 组织架构/安全/测试三个 Worker
输出：结构化问题清单 + Markdown 报告 + 引用文件位置
dsh：展示团队进度，最终将报告作为工具结果和 Artifact
```

这个切片可以验证最难且最通用的基础设施：服务身份、幂等创建、远程工作区、SSE 重连、多 Agent 结果、取消、Artifact 和审计，同时避免第一版就处理写回冲突和高风险审批。

完成后再扩展到“修复 + 测试 + Patch”，不要一开始就开放 Push、PR 或本机命令。

## 十七、主要代码依据

### dsh

- [Subagent 服务约定](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent/README.zh.md)
- [Subagent 类型](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent/src/types.ts)
- [ACP 远程 Provider 参考](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent-acp/README.zh.md)
- [dsh SDK 远程 Provider 参考](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent-dsh-sdk/README.zh.md)
- [Workflow 约定](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workflow/workflow/README.zh.md)
- [后台 Job 约定](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/jobs/README.zh.md)
- [用户审批](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/interaction/user-approval/README.zh.md)
- [用户问题](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/interaction/user-questions/README.zh.md)
- [凭据约定](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/credentials/credentials/README.zh.md)
- [插件包编写指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/adding-a-package.md)
- [工具编写指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/adding-a-tool.md)

### AgentCore

- [AI 运行时总览](https://github.com/Lawofall/AgentCore/blob/master/docs/03-AI%E6%A0%B8%E5%BF%83/%E8%BF%90%E8%A1%8C%E6%97%B6%E6%80%BB%E8%A7%88.md)
- [核心 API 与数据模型](https://github.com/Lawofall/AgentCore/blob/master/docs/02-%E6%9E%B6%E6%9E%84/%E6%A0%B8%E5%BF%83%E6%8E%A5%E5%8F%A3%E5%AE%9A%E4%B9%89.md)
- [工作区设计](https://github.com/Lawofall/AgentCore/blob/master/docs/02-%E6%9E%B6%E6%9E%84/%E5%8F%8C%E6%A8%A1%E5%BC%8F%E5%B7%A5%E4%BD%9C%E5%8C%BA.md)
- [安全、权限与治理](https://github.com/Lawofall/AgentCore/blob/master/docs/05-%E5%B9%B3%E5%8F%B0%E4%B8%8E%E8%BF%90%E7%BB%B4/%E5%AE%89%E5%85%A8%E6%9D%83%E9%99%90%E4%B8%8E%E6%B2%BB%E7%90%86.md)
- [Conversation 创建路由](https://github.com/Lawofall/AgentCore/blob/master/apps/server/agentcore/api/routes/conversations/crud.py)
- [消息与 SSE 路由](https://github.com/Lawofall/AgentCore/blob/master/apps/server/agentcore/api/routes/conversations/messages.py)
- [恢复路由](https://github.com/Lawofall/AgentCore/blob/master/apps/server/agentcore/api/routes/conversations/turns.py)
- [交互解决路由](https://github.com/Lawofall/AgentCore/blob/master/apps/server/agentcore/api/routes/conversations/interactions.py)
- [SSE 游标实现](https://github.com/Lawofall/AgentCore/blob/master/apps/server/agentcore/api/sse.py)
- [跨端事件类型](https://github.com/Lawofall/AgentCore/blob/master/packages/contract-types/src/eventTypes.generated.ts)
