# AI Team Hub

**Put an AI team to work.**

[中文产品说明](docs/product-overview.md) · [企业级架构方案](docs/architecture.md) · [实施路线图](docs/roadmap.md)

AI Team Hub is an enterprise AI team workspace that brings AgentCore's multi-agent collaboration into the DeepSeek Harness plugin ecosystem.

It turns a high-level objective into a governed delivery run: an AI lead forms a team, delegates work, coordinates parallel execution, requests human decisions at critical gates, and returns verified artifacts with a complete audit trail.

> Project status: Phase 2 DSH-side implementation. Governed interaction handling, the DSH human-approval bridge, controlled isolated-write policy, and verified artifact downloads are implemented with TDD. The AgentCore server-side Integration Facade and end-to-end validation remain delivery dependencies.

> This repository does not vendor or modify DeepSeek Harness or AgentCore source code. Integration code is maintained as independently versioned packages.

## What We Are Building

AI Team Hub is not another general-purpose chatbot. It is a workspace for work that is too large, risky, or multidisciplinary for a single Agent to complete reliably.

A user gives DSH one objective. DSH remains the primary Agent and user-facing control plane. When a task needs a team, the AI Team Hub plugin starts an AgentCore run. AgentCore's CEO and workers plan, investigate, execute, review, and produce artifacts. DSH presents progress and decision gates, then returns the final result to the user's main session.

```text
User objective
    |
DeepSeek Harness
Primary Agent, session, policy, and user interaction
    |
AI Team Hub DSH Plugin
Identity, durable runs, events, approvals, and artifacts
    |
AgentCore
AI CEO, worker team, DAG execution, debate, and review
    |
Verified delivery
Reports, patches, tests, evidence, and audit records
```

## Product Vision

AI Team Hub gives an enterprise user the experience of leading an accountable AI team:

1. State the objective without manually designing an Agent workflow.
2. Let the system decide whether the work needs one Agent or a team.
3. Observe the plan, workers, progress, evidence, and costs.
4. Approve only meaningful decisions and high-risk operations.
5. Receive reviewable artifacts instead of an unstructured chat response.
6. Resume long-running work after client, network, or service interruptions.

## First Product: AI Software Delivery Command Center

The first AI Team Hub product will focus on enterprise software delivery.

Given a Git repository and an objective, an AI team can:

- map the repository and identify relevant components;
- analyze requirements, constraints, and regression risks;
- run parallel architecture, security, and test reviews;
- propose an implementation plan for human approval;
- produce a controlled patch in an isolated workspace;
- run tests and collect verification evidence;
- perform an independent final review;
- return a patch, test report, risk summary, and rollback guidance;
- create a commit or pull request only after explicit authorization.

The initial milestone is read-only multi-agent code review. Write access, patch application, Git push, and pull-request creation will be enabled incrementally behind policy and approval gates.

## Core Capabilities

### DSH-native integration

- A native `agentcore_team` tool for foreground and durable team runs.
- A DSH `SubagentProvider` for use by existing subagent and workflow features.
- Structured results that include run status, artifacts, usage, and warnings.
- Session events and UI projections for recovery and audit.

### Real team execution

- AI lead and dynamically assigned workers.
- Parallel, sequential, and dependency-driven DAG execution.
- Multi-perspective debate and red-team review.
- Worker escalation and human checkpoints.
- Evidence-aware synthesis and final delivery reconciliation.

### Enterprise governance

- Service identity, tenant isolation, and least-privilege scopes.
- Policy intersection across DSH, enterprise policy, and AgentCore.
- Fail-closed approvals and durable interaction records.
- Token, cost, concurrency, and wall-clock budgets.
- Correlated traces, metrics, and audit logs.

### Secure workspaces

- Git workspaces pinned to an exact base commit.
- Content-addressed snapshots for non-Git work.
- Isolated AgentCore execution environments.
- Artifact hashing, scanning, review, and explicit write-back.
- No dependency on shared local filesystem paths.

### Durable operations

- Idempotent run creation and cancellation.
- Versioned integration events with replay cursors.
- SSE reconnection through `Last-Event-ID`.
- Recovery after DSH or AgentCore restarts.
- Stable external run IDs independent of process-local job IDs.

## Architecture

AI Team Hub uses a remote-service architecture. AgentCore runs as an independently scalable service; the DSH plugin is a gateway and capability provider.

```mermaid
flowchart LR
  U[User] --> D[DeepSeek Harness]
  D --> P[AI Team Hub Plugin]
  P -->|mTLS + OAuth2| A[AgentCore Integration API]
  A --> C[AI CEO]
  C --> W[Worker DAG]
  W --> S[Isolated Workspace]
  A --> E[Durable Event Outbox]
  E -->|SSE Replay| P
  P --> H[Human Approval]
  P --> R[Artifacts and Final Result]
```

DSH owns the primary user session and final approval. AgentCore owns the internal team plan and execution. The two systems communicate through a versioned integration contract instead of sharing runtime internals.

## Repository Structure

```text
packages/
  integration-client/            Runtime-validated HTTP/SSE client and run gateway
  dsh-plugin/                    DSH provider and model-facing run tools

docs/
  architecture.md
  implementation.md
  product-overview.md
  roadmap.md
  upstream-projects.md
```

## Delivery Roadmap

### Phase 1: Read-only team runs

- DSH gateway and `agentcore_team` tool.
- AgentCore integration API.
- Read-only Git workspace.
- Multi-agent repository analysis and code review.
- SSE progress, cancellation, and final report artifacts.

### Phase 2: Controlled delivery

- Human approval bridge.
- Isolated file changes and patch artifacts.
- Test execution and verification evidence.
- Artifact scanning and reviewed write-back.

### Phase 3: Durable enterprise operations

- Background runs and interaction inbox.
- Restart recovery and run-owner leases.
- Multi-tenant quotas, SLOs, and audit exports.
- Kubernetes deployment and workload identity.

### Phase 4: Additional delivery domains

- Enterprise research and decision reports.
- Repository modernization programs.
- Governed IT and operations workflows.
- Private tools, skills, and model gateways.

## Design Principles

- One orchestration owner at each task level.
- Human authority over high-risk operations.
- Durable facts instead of process-local assumptions.
- Structured artifacts instead of prose-only completion.
- Idempotent commands and replayable events.
- Explicit policy intersection with fail-closed defaults.
- Versioned public contracts and replaceable internal implementations.
- No secrets in prompts, plugin configuration, or session events.

## Relationship to Upstream Projects

AI Team Hub integrates two upstream open-source projects:

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) provides the plugin-based primary Agent runtime and user-facing control plane.
- [AgentCore](https://github.com/Lawofall/AgentCore) provides the multi-agent team orchestration and execution system.

AI Team Hub is an independent integration project and is not an official DeepSeek AI product. Upstream code, names, notices, and third-party assets remain subject to their respective licenses and attribution requirements.

## Current Status

The DSH-side foundation for the contract-first, read-only repository review flow is implemented:

- strict Integration API v1 request, snapshot, event, artifact, policy, and budget validation;
- per-operation credential resolution and service bearer authentication;
- idempotency and correlation headers;
- bounded, resumable SSE parsing with replay de-duplication;
- foreground cancellation and durable detach semantics;
- DSH `SubagentProvider` integration;
- `agentcore_team`, `agentcore_status`, `agentcore_result`, and `agentcore_cancel` tools;
- read-only `agentcore_interactions` inspection without a model-facing approval command;
- DSH user-question and high-risk approval bridging with fail-closed cancellation;
- foreground `controlled-write` runs pinned to an immutable Git base with Git Push denied;
- scan, path, size, expiry, and SHA-256 verification for short-lived artifact downloads;
- TDD coverage gates for statements, branches, functions, and lines.

The AgentCore server-side Facade, durable outbox, explicit local artifact write-back, session/UI projections, and production deployment manifests are not implemented yet. See [implementation status](docs/implementation.md) for the exact boundary.

Production write access will not be enabled until approval, workspace isolation, artifact validation, cancellation, and restart-recovery paths are verified end to end.

## Development

Prerequisite: Node.js 22 or later and pnpm 10.

```bash
pnpm install
pnpm test
pnpm test:coverage
pnpm typecheck
pnpm build
```

The coverage gate requires 90% statements/functions/lines and 85% branches. Package configuration and DSH composition examples are documented in [`@ai-team-hub/dsh-plugin`](packages/dsh-plugin/README.md).

## Documentation

- [Product overview](docs/product-overview.md): target users, product workflow, scope, and success criteria.
- [Enterprise architecture](docs/architecture.md): integration contract, security, reliability, observability, and testing design.
- [Implementation status](docs/implementation.md): delivered code, configuration, limitations, and next acceptance slice.
- [Delivery roadmap](docs/roadmap.md): phased milestones and release gates.
- [Upstream projects](docs/upstream-projects.md): responsibilities, licenses, and attribution.

## Contributing and Security

AI Team Hub is in the design stage. Architecture proposals, threat-model reviews, contract feedback, and proof-of-concept reports are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Report security-sensitive issues according to [SECURITY.md](SECURITY.md).

## License

Original content in this repository is licensed under the [MIT License](LICENSE). DeepSeek Harness and AgentCore remain separate upstream projects governed by their own licenses.
