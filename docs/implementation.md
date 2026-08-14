# 实现状态

## 已交付范围

当前代码落地了企业方案中 DSH 侧的 Phase 1 基础能力：

| 组件 | 路径 | 状态 |
|---|---|---|
| Integration API v1 数据模型与运行时校验 | `packages/integration-client/src/contracts.ts` | 已实现 |
| HTTP 客户端、服务身份头和错误归一化 | `packages/integration-client/src/client.ts` | 已实现 |
| SSE 分块解析、游标恢复与重复事件过滤 | `packages/integration-client/src/client.ts` | 已实现 |
| 前台取消、耐久分离与终态产物汇总 | `packages/integration-client/src/gateway.ts` | 已实现 |
| DSH 远程 `SubagentProvider` | `packages/dsh-plugin/src/provider.ts` | 已实现 |
| DSH 团队、状态、结果和取消工具 | `packages/dsh-plugin/src/tools.ts` | 已实现 |
| DSH 插件装配与凭据引用解析 | `packages/dsh-plugin/src/index.ts` | 已实现 |

实现保持以下安全默认值：

- 远程地址默认必须是 HTTPS；只有显式配置的 loopback 开发地址可使用 HTTP；
- 插件配置只保存凭据引用，真实服务令牌在每次远程操作前重新解析；
- 第一阶段策略拒绝文件写入、命令执行和 Git Push；
- Git 工作区必须提供 40 或 64 位不可变 commit SHA；
- HTTP 和 SSE 响应在使用前经过运行时 Schema 校验；
- SSE 单条缓存有界，断线使用 `Last-Event-ID` 恢复，并忽略已处理序号；
- 前台 Run 随调用取消或释放，耐久 Run 只分离监听，不隐式取消。

## DSH 配置

DSH 组合中必须先加载 `credentials`、`subagents` 和 `tools` 服务，再加载本插件：

```yaml
- id: credentials
  name: '@deepseek-ai/dsh-credentials-local'

- id: subagent
  name: '@deepseek-ai/dsh-subagent'

- id: ai-team-hub
  name: '@ai-team-hub/dsh-plugin'
  config:
    endpoint: https://agentcore.example.com
    credentialRef: AGENTCORE_SERVICE_TOKEN
    providerName: agentcore
    maxReconnectAttempts: 3
    reconnectDelayMs: 500
```

令牌由 DSH 凭据 Provider 解析，不应写入 `cordis.yml`。生产环境应使用短时服务令牌、mTLS 或受控 Fetch/网络代理，并限制 AgentCore 入口的出站与入站范围。

## TDD 门禁

行为测试覆盖以下主路径和拒绝路径：

- 只读请求、Git SHA、终态快照与可扩展事件校验；
- HTTPS、凭据、幂等键、关联 ID 和错误信息脱敏；
- SSE 任意分块、重复事件、跨 Run 事件、断线续传和重试耗尽；
- 已完成、失败、取消、前台释放和耐久分离；
- DSH Provider 的完成/失败/取消映射与非文本输入拒绝；
- 四个模型工具、Git 参数、会话所有权和凭据轮换。

仓库门禁为：语句、函数和行覆盖率不低于 90%，分支覆盖率不低于 85%。

## 尚未实现

以下部分仍属于目标架构，不应视为已交付：

- AgentCore `/v1/integrations/dsh/*` 服务端 Facade；
- OAuth2 Client Credentials、mTLS 和企业 OBO 身份；
- `integration_run_links` 与耐久事件 Outbox；
- AgentCore 内部事件到稳定 Integration Event v1 的投影；
- 可恢复 Interaction/Approval Bridge；
- Git Credential Broker、Snapshot 上传和 Artifact 下载令牌；
- DSH Session Event 投影、自定义 UI、HA Lease 和 Kubernetes 部署；
- 对真实 DSH `rc.5` 组合与真实 AgentCore 服务的端到端测试。

## 下一验收切片

下一步应实现 AgentCore 服务端只读 Facade，并满足这些可自动验证的退出条件：

1. 同租户、同 `Idempotency-Key` 的并发创建只产生一个 Run；
2. Run 状态与事件在服务重启后可恢复；
3. `Last-Event-ID` 可重放且序号严格单调；
4. 跨租户 Run、Artifact 和游标访问全部拒绝；
5. `interaction.required` 在无审批桥时失败关闭；
6. 固定 Git SHA 的真实代码审查可以返回结构化报告与已扫描 Artifact。
