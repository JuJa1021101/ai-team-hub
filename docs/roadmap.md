# AI Team Hub 实施路线图

本路线图采用“契约优先、先只读、后写入、再规模化”的顺序。每个阶段都设置退出条件，未满足前一阶段的安全与可靠性要求，不进入下一阶段。

## Phase 0：契约定案

交付内容：

- Integration API v1 OpenAPI 草案；
- 稳定事件词汇、错误码和版本策略；
- 身份、工作区、审批、预算和产物模型；
- 跨仓 conformance vectors；
- 威胁模型与权限矩阵。

退出条件：DSH 与 AgentCore 可以只依赖公开契约并行开发，不引用对方内部源码。

## Phase 1：只读代码审查

交付内容：

- DSH `ctx.agentCore` Gateway；
- `agentcore_team` 前台工具与 `SubagentProvider` 适配；
- AgentCore Integration API；
- 无工作区和只读 Git 工作区模式；
- SSE 进度、取消、恢复和结构化报告；
- 服务身份、租户上下文和基础审计。

退出条件：真实仓库审查任务可连续运行；断线后可按游标恢复；重复请求不会创建重复 Run；任何写入和未决审批均 fail-closed。

## Phase 2：受控修改与验证

交付内容：

- 人工问题与审批桥接；
- 隔离分支或 Patch 产物；
- 测试执行和验证证据；
- Artifact 哈希、扫描、Diff 和显式写回；
- 成本预算、会话事件和基础 Run 视图。

退出条件：无需向 AgentCore 授予 Git Push 权限，也能交付可复核 Patch、测试报告、风险说明和审计记录。

## Phase 3：耐久运行与高可用

交付内容：

- 后台 Run 工具族和 Interaction Inbox；
- Run Owner Lease、耐久命令和交互恢复；
- DSH 与 AgentCore 重启恢复；
- 多租户限额、SLO、告警和审计导出；
- Kubernetes 部署与工作负载身份。

退出条件：任一侧单实例重启不会丢失 Run、审批、终态或产物；故障演练达到恢复目标。

## Phase 4：企业推广

交付内容：

- IAM/OBO、RBAC、数据区域和保留策略；
- 灰度租户、容量模型和成本分摊；
- 插件、DSH、AgentCore 与 Contract 兼容矩阵；
- 运维手册、应急降级、灾备和回滚方案；
- 面向其他交付领域的可复用模板。

退出条件：安全评审、容量测试、灾备演练和试点租户验收通过。

## 当前里程碑

当前已完成 **Phase 1 的 DSH 侧基础能力**，并进入 **Phase 2：受控修改与验证**：Interaction 契约、DSH 人工审批桥、前台受控写入策略、安全 Artifact 下载与只读 Interaction 查询已经落地并通过 TDD。AgentCore 服务端 Integration Facade、显式本地写回、Session Event/UI 投影和端到端验收仍待实现。

下一交付单元是 AgentCore 服务端 Integration Facade、幂等 Run 映射和耐久事件 Outbox。完成前，本仓库提供的客户端与插件不能独立形成端到端运行链路，也不应被描述为生产就绪。
