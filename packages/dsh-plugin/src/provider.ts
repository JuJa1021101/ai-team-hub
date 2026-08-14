import { randomUUID } from 'node:crypto'
import type {
  AgentCoreCreateRunRequest,
  AgentCoreGatewayLike,
  AgentCoreRunResult,
} from '@ai-team-hub/integration-client'
import type { DshSubagentResult, DshSubagentRun, DshSubagentStartRequest } from './types.ts'

const DEFAULT_BUDGET = {
  maxWallSeconds: 900,
  maxParallelAgents: 3,
  maxInputTokens: 100_000,
  maxOutputTokens: 20_000,
} as const

export function readOnlyRequest(
  externalSessionId: string,
  externalCallId: string,
  content: AgentCoreCreateRunRequest['task']['content'],
): AgentCoreCreateRunRequest {
  return {
    contractVersion: '1.0',
    externalSessionId,
    externalCallId,
    task: { content, expectedDeliverables: ['code-review', 'summary'] },
    workspace: { kind: 'none' },
    policy: {
      network: 'restricted',
      fileWrite: 'deny',
      command: 'deny',
      gitPush: 'deny',
      requiresHumanFor: [],
    },
    budget: DEFAULT_BUDGET,
    callback: { mode: 'sse' },
    orchestrationDepth: 1,
  }
}

function promptContent(prompt: DshSubagentStartRequest['prompt']): AgentCoreCreateRunRequest['task']['content'] {
  return prompt.map((block, index) => {
    if (block.type !== 'text' || typeof block.text !== 'string' || block.text.trim() === '') {
      throw new TypeError(`AgentCore subagent supports non-empty text blocks only; block ${index} is ${block.type}`)
    }
    return { type: 'text' as const, text: block.text }
  })
}

function stopReason(status: AgentCoreRunResult['status']): DshSubagentResult['stopReason'] {
  switch (status) {
    case 'completed': return 'completed'
    case 'cancelled': return 'aborted'
    case 'failed': return 'error'
  }
}

function subagentResult(value: AgentCoreRunResult): DshSubagentResult {
  const text = value.summary ?? value.failure?.message ?? `AgentCore run ${value.runId} ended with status ${value.status}`
  return {
    output: [{ type: 'text', text }],
    structured: value,
    stopReason: stopReason(value.status),
  }
}

/** Remote DSH subagent provider backed by one complete AgentCore team run. */
export class AgentCoreSubagentProvider {
  readonly capabilities = { outputSchema: false, depthLimit: false, toolFilter: false, persona: false }
  readonly inheritsParentContext = false

  constructor(readonly name: string, private readonly gateway: AgentCoreGatewayLike) {}

  async start(request: DshSubagentStartRequest): Promise<DshSubagentRun> {
    const externalCallId = randomUUID()
    const externalSessionId = request.parent.session.id
    const handle = await this.gateway.start(
      readOnlyRequest(externalSessionId, externalCallId, promptContent(request.prompt)),
      {
        idempotencyKey: `${externalSessionId}:${externalCallId}`,
        correlationId: `${externalSessionId}/${externalCallId}`,
        mode: 'foreground',
        signal: request.signal,
      },
    )
    return {
      id: handle.id,
      localAgent: undefined,
      result: handle.result.then(subagentResult, (error: unknown) => ({
        output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        stopReason: 'error',
      })),
      dispose: () => handle.dispose(),
    }
  }
}
