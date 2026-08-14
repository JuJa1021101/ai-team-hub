import type {
  AgentCoreCreateRunRequest,
  AgentCoreGatewayLike,
  AgentCoreRunSnapshot,
  AgentCoreWorkspace,
} from '@ai-team-hub/integration-client'
import { readOnlyRequest } from './provider.ts'
import type { AgentCoreInteractionBridge } from './interaction-bridge.ts'
import type { DshToolDefinition, DshToolExecution } from './types.ts'

interface TeamArgs {
  readonly task: string
  readonly mode: 'foreground' | 'durable'
  readonly workspace: 'none' | 'git'
  readonly access: 'read-only' | 'controlled-write'
  readonly repository?: string
  readonly baseRef?: string
  readonly baseSha?: string
}

function requireAgent(execution: DshToolExecution): { session: { id: string } } {
  if (execution.agent === undefined) throw new Error('agentcore tools require an active DSH agent session')
  return execution.agent
}

function teamArgs(value: unknown): TeamArgs {
  if (typeof value !== 'object' || value === null) throw new TypeError('agentcore_team arguments must be an object')
  const args = value as Partial<TeamArgs>
  if (typeof args.task !== 'string' || args.task.trim() === '') throw new TypeError('task must be a non-empty string')
  if (args.mode !== 'foreground' && args.mode !== 'durable') throw new TypeError('mode must be foreground or durable')
  if (args.workspace !== 'none' && args.workspace !== 'git') throw new TypeError('workspace must be none or git')
  if (args.access !== undefined && args.access !== 'read-only' && args.access !== 'controlled-write') {
    throw new TypeError('access must be read-only or controlled-write')
  }
  return { ...args, access: args.access ?? 'read-only' } as TeamArgs
}

function workspace(args: TeamArgs): AgentCoreWorkspace {
  if (args.workspace === 'none') return { kind: 'none' }
  if (args.repository === undefined || args.baseRef === undefined || args.baseSha === undefined) {
    throw new TypeError('git workspace requires repository, baseRef, and immutable baseSha')
  }
  return { kind: 'git', repository: args.repository, baseRef: args.baseRef, baseSha: args.baseSha }
}

function runId(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('run_id' in value)) throw new TypeError('run_id is required')
  const id = (value as { run_id?: unknown }).run_id
  if (typeof id !== 'string' || id.trim() === '') throw new TypeError('run_id must be a non-empty string')
  return id
}

function renderJson(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const objectOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: renderJson,
} as const

function snapshotWithArtifacts(snapshot: AgentCoreRunSnapshot, artifacts: unknown[]): Record<string, unknown> {
  return { ...snapshot, artifacts }
}

/** Build the model-facing run tools and read-only interaction inbox over one gateway instance. */
export function createAgentCoreTools(
  gateway: AgentCoreGatewayLike,
  bridge?: AgentCoreInteractionBridge,
): DshToolDefinition[] {
  return [
    {
      name: 'agentcore_team',
      description: 'Delegate a complete objective to a governed AgentCore team. Use foreground to wait or durable to return a run id.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task', 'mode', 'workspace'],
        properties: {
          task: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['foreground', 'durable'] },
          workspace: { type: 'string', enum: ['none', 'git'] },
          access: { type: 'string', enum: ['read-only', 'controlled-write'], default: 'read-only' },
          repository: { type: 'string', format: 'uri' },
          baseRef: { type: 'string' },
          baseSha: { type: 'string', pattern: '^[a-fA-F0-9]{40}([a-fA-F0-9]{24})?$' },
        },
      },
      output: objectOutput,
      async execute(value, execution) {
        const args = teamArgs(value)
        const currentAgent = requireAgent(execution)
        const sessionId = currentAgent.session.id
        let request: AgentCoreCreateRunRequest = {
          ...readOnlyRequest(sessionId, execution.callId, [{ type: 'text', text: args.task }]),
          workspace: workspace(args),
        }
        if (args.access === 'controlled-write') {
          if (bridge?.available !== true) throw new Error('controlled-write requires a live human interaction bridge')
          if (args.mode !== 'foreground') throw new Error('controlled-write requires foreground mode until durable approvals are available')
          if (request.workspace.kind !== 'git') throw new Error('controlled-write requires an immutable Git workspace')
          request = {
            ...request,
            task: { ...request.task, expectedDeliverables: ['patch', 'test-report', 'risk-report', 'audit-record'] },
            policy: {
              network: 'restricted',
              fileWrite: 'workspace-only',
              command: 'sandboxed',
              gitPush: 'deny',
              requiresHumanFor: ['credential-use', 'external-write', 'create-pr'],
            },
          }
        }
        const handle = await gateway.start(request, {
          idempotencyKey: `${sessionId}:${execution.callId}`,
          correlationId: `${sessionId}/${execution.callId}`,
          mode: args.mode,
          signal: execution.signal,
          ...(bridge?.available === true && args.mode === 'foreground'
            ? { interactionHandler: bridge.bind(currentAgent, execution.callId) }
            : {}),
        })
        if (args.mode === 'durable') {
          await handle.dispose()
          return { runId: handle.id, status: handle.initialStatus, artifacts: [], warnings: [] }
        }
        return handle.result
      },
    },
    {
      name: 'agentcore_status',
      description: 'Read the current non-consuming status of an AgentCore team run.',
      parameters: { type: 'object', additionalProperties: false, required: ['run_id'], properties: { run_id: { type: 'string' } } },
      output: objectOutput,
      execute: (value, execution) => gateway.get(runId(value), execution.signal),
    },
    {
      name: 'agentcore_result',
      description: 'Read the current result and immutable artifact list for an AgentCore team run.',
      parameters: { type: 'object', additionalProperties: false, required: ['run_id'], properties: { run_id: { type: 'string' } } },
      output: objectOutput,
      async execute(value, execution) {
        const id = runId(value)
        const snapshot = await gateway.get(id, execution.signal)
        const artifacts = await gateway.artifacts(id, execution.signal)
        return snapshotWithArtifacts(snapshot, artifacts)
      },
    },
    {
      name: 'agentcore_cancel',
      description: 'Idempotently request cancellation of an AgentCore team run.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['run_id'],
        properties: { run_id: { type: 'string' }, reason: { type: 'string' } },
      },
      output: objectOutput,
      execute(value, execution) {
        const args = value as { run_id: string; reason?: string }
        return gateway.cancel(runId(value), args.reason, execution.signal)
      },
    },
    {
      name: 'agentcore_interactions',
      description: 'Read pending human decisions for an AgentCore team run. Decisions remain human-controlled.',
      parameters: { type: 'object', additionalProperties: false, required: ['run_id'], properties: { run_id: { type: 'string' } } },
      output: objectOutput,
      execute: (value, execution) => gateway.interactions(runId(value), execution.signal),
    },
  ]
}
