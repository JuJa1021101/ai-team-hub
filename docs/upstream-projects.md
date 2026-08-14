# 上游项目与集成边界

AI Team Hub 是一个独立集成项目，连接 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [AgentCore](https://github.com/Lawofall/AgentCore)。它不是 DeepSeek AI 官方产品，也不代表两个上游项目的官方路线图。

## DeepSeek Harness

DeepSeek Harness（DSH）是插件化 Agent 运行底座，提供 Profile、Bundle、工具、工作流、后台任务、子 Agent、会话事件以及 Web、Headless、SDK、JSON-RPC、ACP 等接入方式。

在 AI Team Hub 中，DSH 负责：

- 用户入口、主 Agent 和主会话；
- 插件装配、能力发现和策略执行；
- 用户问题与高风险操作审批；
- AgentCore Run 的状态投影与最终结果呈现；
- 经授权后的产物接收或写回。

## AgentCore

AgentCore 是面向多 Agent 团队协作的完整工作台，包含 AI 负责人、动态 Worker、DAG 执行、辩论与复核、检查点、工作区、REST/SSE 后端及多端产品能力。

在 AI Team Hub 中，AgentCore 负责：

- 团队内部计划、角色和任务依赖；
- Worker 调度、并行执行和结果汇总；
- 团队内部检查点、辩论与独立复核；
- Run 内部状态及原始执行事件；
- 产物生成和验证元数据。

## 集成原则

| 领域 | 权威系统 |
|---|---|
| 用户身份、主会话、最终审批 | DSH |
| 团队计划、Worker DAG、内部复核 | AgentCore |
| 跨系统 Run 状态 | Integration API 与持久事件 |
| 工作区内容 | 固定 Git SHA、快照或对象存储引用 |
| 最终写回 | DSH 在明确授权后执行 |
| 审计 | 两侧记录，以 correlation IDs 关联 |

两个运行时通过版本化 HTTP/SSE 契约集成，不共享进程内对象、数据库表或本机路径。每个任务层级只有一个编排所有者，避免双重重试、双重审批和状态冲突。

## 许可证与归属

截至本设计基线，两项上游项目均在各自仓库中声明 MIT License：

- DeepSeek Harness：Copyright (c) 2026 DeepSeek；
- AgentCore：Copyright (c) 2026 Lawofall。

本仓库当前不复制或修改任何上游源码。未来若引入上游代码、资源或派生实现，必须保留相应版权与许可声明，并重新完成第三方依赖和商标审查。产品名称中的上游项目名仅用于说明兼容与集成关系。

## 版本策略

- 生产环境固定 DSH 与 AgentCore 的发布版本或 commit SHA；
- Integration Contract 独立采用语义化版本；
- 插件启动时协商 `/capabilities`，不兼容时拒绝加载；
- 维护 DSH、AgentCore、插件和 Contract 的兼容矩阵；
- 上游升级先通过契约测试、集成测试和回滚演练。
