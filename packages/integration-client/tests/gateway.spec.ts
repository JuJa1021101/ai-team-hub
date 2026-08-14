import { describe, expect, it, vi } from 'vitest'
import {
  AgentCoreGateway,
  type AgentCoreCreateRunRequest,
  type AgentCoreEvent,
  type AgentCoreInteraction,
  type AgentCoreTransport,
} from '../src/index.ts'

const request: AgentCoreCreateRunRequest = {
  contractVersion: '1.0',
  externalSessionId: 'session-1',
  externalCallId: 'call-1',
  task: { content: [{ type: 'text', text: 'Review' }], expectedDeliverables: ['summary'] },
  workspace: { kind: 'none' },
  policy: {
    network: 'restricted',
    fileWrite: 'deny',
    command: 'deny',
    gitPush: 'deny',
    requiresHumanFor: [],
  },
  budget: {
    maxWallSeconds: 900,
    maxParallelAgents: 3,
    maxInputTokens: 100_000,
    maxOutputTokens: 20_000,
  },
  callback: { mode: 'sse' },
}

function event(type: string, seq: number): AgentCoreEvent {
  return {
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    runId: 'acr-1',
    seq,
    type,
    occurredAt: '2026-08-14T10:00:00.000Z',
    payload: {},
  }
}

function interaction(): AgentCoreInteraction {
  return {
    id: 'int-1', runId: 'acr-1', kind: 'tool-approval', status: 'pending',
    title: 'Run tests', prompt: 'Allow sandboxed test execution?', risk: 'Repository scripts execute code.',
    target: { operation: 'command.execute', resource: 'pnpm test' },
    options: [
      { id: 'allow-once', label: 'Allow once', decision: 'approve' },
      { id: 'reject', label: 'Reject', decision: 'reject' },
    ],
    expiresAt: '2099-08-14T10:00:00.000Z',
  }
}

function transport(events: AgentCoreEvent[]): AgentCoreTransport {
  return {
    createRun: vi.fn(async () => ({
      runId: 'acr-1',
      status: 'accepted',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:00.000Z',
      version: 1,
      warnings: [],
    })),
    getRun: vi.fn(async () => ({
      runId: 'acr-1',
      status: 'completed',
      summary: 'No critical findings',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:01:00.000Z',
      finishedAt: '2026-08-14T10:01:00.000Z',
      version: 4,
      warnings: [],
      usage: { inputTokens: 1200, outputTokens: 300 },
    })),
    events: vi.fn(async function* () { yield* events }),
    cancel: vi.fn(async () => ({
      runId: 'acr-1',
      status: 'cancelled',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:10.000Z',
      finishedAt: '2026-08-14T10:00:10.000Z',
      version: 2,
      warnings: [],
    })),
    artifacts: vi.fn(async () => [{
      id: 'art-1',
      path: 'reports/review.md',
      mediaType: 'text/markdown',
      sha256: 'a'.repeat(64),
      sizeBytes: 128,
      scanStatus: 'clean',
    }]),
    listInteractions: vi.fn(async () => [interaction()]),
    resolveInteraction: vi.fn(async (_runId, _interactionId, resolution) => ({
      ...interaction(), status: 'resolved', resolution,
    }) as AgentCoreInteraction),
    createArtifactDownloadToken: vi.fn(),
    downloadArtifact: vi.fn(),
  }
}

describe('AgentCoreGateway', () => {
  it('resolves a completed run with its verified artifacts', async () => {
    const remote = transport([event('run.started', 1), event('run.completed', 2)])
    const gateway = new AgentCoreGateway(remote)

    const handle = await gateway.start(request, {
      idempotencyKey: 'idem-1',
      mode: 'foreground',
    })

    await expect(handle.result).resolves.toMatchObject({
      runId: 'acr-1',
      status: 'completed',
      summary: 'No critical findings',
      artifacts: [{ path: 'reports/review.md', scanStatus: 'clean' }],
    })
  })

  it('cancels a foreground run exactly once when disposed', async () => {
    const remote = transport([])
    const gateway = new AgentCoreGateway(remote)
    const handle = await gateway.start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })

    await Promise.all([handle.dispose(), handle.dispose()])

    expect(remote.cancel).toHaveBeenCalledOnce()
    await expect(handle.result).resolves.toMatchObject({ status: 'cancelled' })
  })

  it('detaches a durable run without cancelling it', async () => {
    const remote = transport([])
    const gateway = new AgentCoreGateway(remote)
    const handle = await gateway.start(request, { idempotencyKey: 'idem-1', mode: 'durable' })

    await handle.dispose()

    expect(remote.cancel).not.toHaveBeenCalled()
  })

  it('settles an already-terminal create response without opening an event stream', async () => {
    const remote = transport([])
    vi.mocked(remote.createRun).mockResolvedValueOnce({
      runId: 'acr-1',
      status: 'completed',
      summary: 'Already complete',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:01.000Z',
      finishedAt: '2026-08-14T10:00:01.000Z',
      version: 2,
      warnings: [],
    })
    const handle = await new AgentCoreGateway(remote).start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })

    await expect(handle.result).resolves.toMatchObject({ status: 'completed', summary: 'Already complete' })
    expect(remote.events).not.toHaveBeenCalled()
  })

  it('maps a failed terminal event to a structured failure result', async () => {
    const remote = transport([event('run.failed', 1)])
    vi.mocked(remote.getRun).mockResolvedValueOnce({
      runId: 'acr-1',
      status: 'failed',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:10.000Z',
      finishedAt: '2026-08-14T10:00:10.000Z',
      version: 2,
      warnings: ['partial report available'],
      failure: { code: 'MODEL_FAILED', message: 'Model unavailable', retryable: true },
    })
    const handle = await new AgentCoreGateway(remote).start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })

    await expect(handle.result).resolves.toMatchObject({
      status: 'failed',
      failure: { code: 'MODEL_FAILED', retryable: true },
      warnings: ['partial report available'],
    })
  })

  it('rejects the result when event observation fails', async () => {
    const remote = transport([])
    remote.events = vi.fn(async function* () { throw new Error('stream failed') })
    const handle = await new AgentCoreGateway(remote).start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })
    await expect(handle.result).rejects.toThrow('stream failed')
  })

  it('exposes status, cancellation, and artifact operations', async () => {
    const remote = transport([])
    const gateway = new AgentCoreGateway(remote)
    await gateway.get('acr-1')
    await gateway.cancel('acr-1', 'stop')
    await gateway.artifacts('acr-1')
    await gateway.interactions('acr-1')
    expect(remote.getRun).toHaveBeenCalledWith('acr-1', {})
    expect(remote.cancel).toHaveBeenCalledWith('acr-1', 'stop', {})
    expect(remote.artifacts).toHaveBeenCalledWith('acr-1', {})
    expect(remote.listInteractions).toHaveBeenCalledWith('acr-1', {})
  })

  it('forwards optional cancellation signals on direct operations', async () => {
    const remote = transport([])
    const gateway = new AgentCoreGateway(remote)
    const signal = new AbortController().signal
    await gateway.get('acr-1', signal)
    await gateway.cancel('acr-1', undefined, signal)
    await gateway.artifacts('acr-1', signal)
    await gateway.interactions('acr-1', signal)
    expect(remote.getRun).toHaveBeenCalledWith('acr-1', { signal })
    expect(remote.cancel).toHaveBeenCalledWith('acr-1', undefined, { signal })
    expect(remote.artifacts).toHaveBeenCalledWith('acr-1', { signal })
    expect(remote.listInteractions).toHaveBeenCalledWith('acr-1', { signal })
  })

  it('cancels when the caller signal is already aborted', async () => {
    const remote = transport([])
    const controller = new AbortController()
    controller.abort()
    const handle = await new AgentCoreGateway(remote).start(request, {
      idempotencyKey: 'idem-1', mode: 'foreground', signal: controller.signal,
    })
    await expect(handle.result).resolves.toMatchObject({ status: 'cancelled' })
    expect(remote.cancel).toHaveBeenCalledOnce()
    await handle.cancel()
    expect(remote.cancel).toHaveBeenCalledOnce()
  })

  it('coalesces concurrent cancellation requests', async () => {
    const remote = transport([])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.mocked(remote.cancel).mockImplementationOnce(async () => {
      await gate
      return {
        runId: 'acr-1', status: 'cancelled', createdAt: '2026-08-14T10:00:00.000Z',
        updatedAt: '2026-08-14T10:00:01.000Z', finishedAt: '2026-08-14T10:00:01.000Z', version: 2, warnings: [],
      }
    })
    const handle = await new AgentCoreGateway(remote).start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })
    const first = handle.cancel('first')
    const second = handle.cancel('second')
    release()
    await Promise.all([first, second])
    expect(remote.cancel).toHaveBeenCalledOnce()
  })

  it('fails closed when the read-only phase receives an interaction request', async () => {
    const remote = transport([event('interaction.required', 1)])
    const handle = await new AgentCoreGateway(remote).start(request, { idempotencyKey: 'idem-1', mode: 'foreground' })
    await expect(handle.result).resolves.toMatchObject({ status: 'cancelled' })
    expect(remote.cancel).toHaveBeenCalledWith(
      'acr-1',
      'Interaction required but no approval bridge is configured',
      expect.objectContaining({ idempotencyKey: 'idem-1:cancel' }),
    )
  })

  it('bridges an interaction using the exact server-owned option and keeps observing', async () => {
    const required = event('interaction.required', 1)
    required.payload = interaction()
    const remote = transport([required, event('run.completed', 2)])
    const handler = vi.fn(async () => ({ optionId: 'reject' }))
    const handle = await new AgentCoreGateway(remote).start(request, {
      idempotencyKey: 'idem-1', mode: 'foreground', interactionHandler: handler,
    })

    await expect(handle.result).resolves.toMatchObject({ status: 'completed' })
    expect(handler).toHaveBeenCalledWith(interaction(), expect.objectContaining({ runId: 'acr-1' }))
    expect(remote.resolveInteraction).toHaveBeenCalledWith(
      'acr-1', 'int-1', { optionId: 'reject' },
      expect.objectContaining({ idempotencyKey: 'idem-1:interaction:int-1' }),
    )
    expect(remote.cancel).not.toHaveBeenCalled()
  })

  it('cancels when an interaction handler fails or chooses a non-server option', async () => {
    for (const handler of [
      vi.fn(async () => { throw new Error('no UI provider') }),
      vi.fn(async () => ({ optionId: 'invented-approval' })),
    ]) {
      const required = event('interaction.required', 1)
      required.payload = interaction()
      const remote = transport([required])
      const handle = await new AgentCoreGateway(remote).start(request, {
        idempotencyKey: 'idem-1', mode: 'foreground', interactionHandler: handler,
      })
      await expect(handle.result).resolves.toMatchObject({ status: 'cancelled' })
      expect(remote.cancel).toHaveBeenCalledWith(
        'acr-1', 'Interaction bridge failed closed',
        expect.objectContaining({ idempotencyKey: 'idem-1:cancel' }),
      )
      expect(remote.resolveInteraction).not.toHaveBeenCalled()
    }
  })

  it('rejects expired interactions before invoking the handler', async () => {
    const required = event('interaction.required', 1)
    required.payload = interaction()
    required.payload.expiresAt = '2020-01-01T00:00:00.000Z'
    const remote = transport([required])
    const handler = vi.fn(async () => ({ optionId: 'reject' }))
    const handle = await new AgentCoreGateway(remote).start(request, {
      idempotencyKey: 'idem-1', mode: 'foreground', interactionHandler: handler,
    })
    await expect(handle.result).resolves.toMatchObject({ status: 'cancelled' })
    expect(handler).not.toHaveBeenCalled()
    expect(remote.cancel).toHaveBeenCalledOnce()
  })
})
