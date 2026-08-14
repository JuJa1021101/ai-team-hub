import { describe, expect, it } from 'vitest'
import {
  AgentCoreProtocolError,
  parseEvent,
  parseRunSnapshot,
  type AgentCoreCreateRunRequest,
} from '../src/index.ts'

const request: AgentCoreCreateRunRequest = {
  contractVersion: '1.0',
  externalSessionId: 'session-1',
  externalCallId: 'call-1',
  task: {
    content: [{ type: 'text', text: 'Review the repository' }],
    expectedDeliverables: ['summary', 'code-review'],
  },
  workspace: {
    kind: 'git',
    repository: 'https://github.com/example/repository.git',
    baseRef: 'refs/heads/main',
    baseSha: '0123456789abcdef0123456789abcdef01234567',
  },
  policy: {
    network: 'restricted',
    fileWrite: 'deny',
    command: 'deny',
    gitPush: 'deny',
    requiresHumanFor: ['credential-use', 'external-write', 'create-pr'],
  },
  budget: {
    maxWallSeconds: 900,
    maxParallelAgents: 3,
    maxInputTokens: 100_000,
    maxOutputTokens: 20_000,
  },
  callback: { mode: 'sse' },
}

describe('integration contract validation', () => {
  it('accepts the read-only Phase 1 request', async () => {
    const { AgentCoreCreateRunRequestSchema } = await import('../src/index.ts')
    expect(AgentCoreCreateRunRequestSchema.parse(request)).toEqual(request)
  })

  it('rejects a Git workspace without an immutable base SHA', async () => {
    const { AgentCoreCreateRunRequestSchema } = await import('../src/index.ts')
    const invalid = structuredClone(request)
    if (invalid.workspace.kind === 'git') invalid.workspace.baseSha = 'main'
    expect(() => AgentCoreCreateRunRequestSchema.parse(invalid)).toThrow()
  })

  it('rejects malformed wire snapshots with a protocol error', () => {
    expect(() => parseRunSnapshot({ runId: 'acr_1', status: 'done' })).toThrow(AgentCoreProtocolError)
  })

  it('accepts forward-compatible event names while validating the envelope', () => {
    expect(parseEvent({
      schemaVersion: 1,
      eventId: 'evt_1',
      runId: 'acr_1',
      seq: 4,
      type: 'worker.metric-added',
      occurredAt: '2026-08-14T10:00:00.000Z',
      payload: { name: 'quality', value: 0.9 },
    }).type).toBe('worker.metric-added')

    expect(() => parseEvent({
      schemaVersion: 1,
      eventId: 'evt_1',
      runId: 'acr_1',
      seq: -1,
      type: 'run.progress',
      occurredAt: 'not-a-date',
      payload: {},
    })).toThrow(AgentCoreProtocolError)
  })
})
