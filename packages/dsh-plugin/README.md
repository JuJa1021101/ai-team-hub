# @ai-team-hub/dsh-plugin

DeepSeek Harness plugin that exposes AgentCore as a remote team provider and model-facing tool family.

Registered tools:

- `agentcore_team`
- `agentcore_status`
- `agentcore_result`
- `agentcore_cancel`
- `agentcore_interactions` (read-only; there is intentionally no model-facing approval tool)

`agentcore_team` supports `access: read-only` and a foreground-only `access: controlled-write` mode. Controlled writes require DSH user-question and approval services, an immutable Git workspace, sandboxed commands, and always send `gitPush: deny`.

The package also registers a remote provider named `agentcore` by default. It advertises no unsupported DSH start capabilities: output schema, depth limit, tool filter, and persona are all false until the Integration API can enforce equivalent semantics.

```yaml
- id: ai-team-hub
  name: '@ai-team-hub/dsh-plugin'
  config:
    endpoint: https://agentcore.example.com
    credentialRef: AGENTCORE_SERVICE_TOKEN
    providerName: agentcore
    maxReconnectAttempts: 3
    reconnectDelayMs: 500
```

Do not put the token in the composition. Load a DSH credential provider and store only the credential reference shown above.
