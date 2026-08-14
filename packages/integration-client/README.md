# @ai-team-hub/integration-client

Typed, runtime-validated client for AgentCore Integration API v1.

It provides:

- strict request, snapshot, event, artifact, policy, and budget schemas;
- authenticated HTTP operations with idempotency and correlation headers;
- bounded SSE parsing, replay de-duplication, and `Last-Event-ID` recovery;
- foreground and durable run lifecycle semantics through `AgentCoreGateway`.
- governed interaction contracts with idempotent exact-option resolution;
- short-lived artifact download capabilities with scan, path, size, expiry, and SHA-256 verification.

The client requires an AgentCore server that implements the routes defined in `docs/architecture.md`. It does not call AgentCore's user-facing Conversation API directly.

```ts
import { AgentCoreClient, AgentCoreGateway } from '@ai-team-hub/integration-client'

const client = new AgentCoreClient({
  baseUrl: 'https://agentcore.example.com',
  tokenProvider: async () => obtainShortLivedServiceToken(),
})

const gateway = new AgentCoreGateway(client)
```
