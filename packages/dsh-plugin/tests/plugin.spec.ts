import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentCoreGatewayLike, AgentCoreRunHandle, AgentCoreRunResult } from '@ai-team-hub/integration-client'
import {
  AgentCoreSubagentProvider,
  apply,
  createAgentCoreTools,
  type DshContext,
} from '../src/index.ts'

function result(status: AgentCoreRunResult['status'] = 'completed'): AgentCoreRunResult {
  return {
    runId: 'acr-1',
    status,
    summary: status === 'completed' ? 'Review completed' : undefined,
    artifacts: [],
    warnings: [],
  }
}

function gateway(runResult = result()): AgentCoreGatewayLike & { handle: AgentCoreRunHandle } {
  const handle: AgentCoreRunHandle = {
    id: 'acr-1',
    initialStatus: 'accepted',
    result: Promise.resolve(runResult),
    cancel: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  }
  return {
    handle,
    start: vi.fn(async () => handle),
    get: vi.fn(),
    cancel: vi.fn(),
    artifacts: vi.fn(),
  }
}

describe('AgentCoreSubagentProvider', () => {
  it('maps a DSH delegation to a read-only AgentCore team run', async () => {
    const remote = gateway()
    const provider = new AgentCoreSubagentProvider('agentcore', remote)
    const request = {
      prompt: [{ type: 'text', text: 'Review the authentication code' }],
      parent: { session: { id: 'session-1' } },
      signal: new AbortController().signal,
    }

    const run = await provider.start(request)

    expect(remote.start).toHaveBeenCalledWith(expect.objectContaining({
      externalSessionId: 'session-1',
      task: { content: request.prompt, expectedDeliverables: ['code-review', 'summary'] },
      workspace: { kind: 'none' },
      policy: expect.objectContaining({ fileWrite: 'deny', command: 'deny', gitPush: 'deny' }),
    }), expect.objectContaining({ mode: 'foreground', signal: request.signal }))
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'Review completed' }],
      structured: result(),
      stopReason: 'completed',
    })
    expect(run.localAgent).toBeUndefined()
    await run.dispose()
    expect(remote.handle.dispose).toHaveBeenCalledOnce()
  })

  it('maps remote cancellation to the DSH aborted stop reason', async () => {
    const provider = new AgentCoreSubagentProvider('agentcore', gateway(result('cancelled')))
    const run = await provider.start({
      prompt: [{ type: 'text', text: 'Review' }],
      parent: { session: { id: 'session-1' } },
      signal: new AbortController().signal,
    })

    await expect(run.result).resolves.toMatchObject({ stopReason: 'aborted' })
  })

  it('maps remote failure and infrastructure rejection to error results', async () => {
    const failed = new AgentCoreSubagentProvider('agentcore', gateway(result('failed')))
    const failedRun = await failed.start({
      prompt: [{ type: 'text', text: 'Review' }], parent: { session: { id: 'session-1' } }, signal: new AbortController().signal,
    })
    await expect(failedRun.result).resolves.toMatchObject({ stopReason: 'error' })

    const remote = gateway()
    remote.handle.result = Promise.reject(new Error('transport unavailable'))
    const rejected = new AgentCoreSubagentProvider('agentcore', remote)
    const rejectedRun = await rejected.start({
      prompt: [{ type: 'text', text: 'Review' }], parent: { session: { id: 'session-1' } }, signal: new AbortController().signal,
    })
    await expect(rejectedRun.result).resolves.toEqual({
      output: [{ type: 'text', text: 'transport unavailable' }], stopReason: 'error',
    })
  })

  it('rejects unsupported non-text prompt content', async () => {
    const provider = new AgentCoreSubagentProvider('agentcore', gateway())
    await expect(provider.start({
      prompt: [{ type: 'image', url: 'https://example.test/image.png' }],
      parent: { session: { id: 'session-1' } },
      signal: new AbortController().signal,
    })).rejects.toThrow(/text blocks only/)
  })
})

describe('DSH tools', () => {
  it('uses the DSH call identity as the durable idempotency key', async () => {
    const remote = gateway()
    const tools = createAgentCoreTools(remote)
    const teamTool = tools.find(tool => tool.name === 'agentcore_team')
    expect(teamTool).toBeDefined()

    const value = await teamTool?.execute({
      task: 'Review this repository',
      mode: 'foreground',
      workspace: 'none',
    }, {
      callId: 'call-1',
      rootCallId: 'call-1',
      signal: new AbortController().signal,
      agent: { session: { id: 'session-1' } },
    })

    expect(remote.start).toHaveBeenCalledWith(expect.objectContaining({
      externalSessionId: 'session-1',
      externalCallId: 'call-1',
    }), expect.objectContaining({
      idempotencyKey: 'session-1:call-1',
      correlationId: 'session-1/call-1',
    }))
    expect(value).toEqual(result())
  })

  it('returns a durable handle without waiting and supports status, result, and cancel', async () => {
    const remote = gateway()
    vi.mocked(remote.get).mockResolvedValue({ runId: 'acr-1', status: 'running' })
    vi.mocked(remote.artifacts).mockResolvedValue([{ id: 'art-1' }])
    vi.mocked(remote.cancel).mockResolvedValue({ runId: 'acr-1', status: 'cancelled' })
    const tools = createAgentCoreTools(remote)
    const execution = {
      callId: 'call-1', rootCallId: 'call-1', signal: new AbortController().signal, agent: { session: { id: 'session-1' } },
    }

    await expect(tools[0]?.execute({ task: 'Review', mode: 'durable', workspace: 'none' }, execution)).resolves.toEqual({
      runId: 'acr-1', status: 'accepted', artifacts: [], warnings: [],
    })
    expect(remote.handle.dispose).toHaveBeenCalledOnce()
    await expect(tools[1]?.execute({ run_id: 'acr-1' }, execution)).resolves.toMatchObject({ status: 'running' })
    await expect(tools[2]?.execute({ run_id: 'acr-1' }, execution)).resolves.toEqual({
      runId: 'acr-1', status: 'running', artifacts: [{ id: 'art-1' }],
    })
    await expect(tools[3]?.execute({ run_id: 'acr-1', reason: 'operator' }, execution)).resolves.toMatchObject({ status: 'cancelled' })
    expect(remote.cancel).toHaveBeenCalledWith('acr-1', 'operator', execution.signal)
  })

  it('validates active session and immutable Git workspace inputs', async () => {
    const remote = gateway()
    const tools = createAgentCoreTools(remote)
    const signal = new AbortController().signal
    const execution = {
      callId: 'call-1', rootCallId: 'call-1', signal, agent: { session: { id: 'session-1' } },
    }
    await expect(tools[0]?.execute(null, execution)).rejects.toThrow(/must be an object/)
    await expect(tools[0]?.execute({ task: '', mode: 'foreground', workspace: 'none' }, execution)).rejects.toThrow(/non-empty string/)
    await expect(tools[0]?.execute({ task: 'Review', mode: 'later', workspace: 'none' }, execution)).rejects.toThrow(/foreground or durable/)
    await expect(tools[0]?.execute({ task: 'Review', mode: 'foreground', workspace: 'local' }, execution)).rejects.toThrow(/none or git/)
    await expect(tools[0]?.execute({ task: 'Review', mode: 'foreground', workspace: 'none' }, {
      callId: 'call-1', rootCallId: 'call-1', signal,
    })).rejects.toThrow(/active DSH agent session/)
    await expect(tools[0]?.execute({ task: 'Review', mode: 'foreground', workspace: 'git' }, {
      callId: 'call-1', rootCallId: 'call-1', signal, agent: { session: { id: 'session-1' } },
    })).rejects.toThrow(/immutable baseSha/)

    await tools[0]?.execute({
      task: 'Review', mode: 'foreground', workspace: 'git', repository: 'https://example.test/repo.git',
      baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40),
    }, execution)
    expect(remote.start).toHaveBeenLastCalledWith(expect.objectContaining({
      workspace: {
        kind: 'git', repository: 'https://example.test/repo.git', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40),
      },
    }), expect.anything())

    expect(() => tools[1]?.execute({}, execution)).toThrow(/run_id is required/)
    expect(() => tools[1]?.execute({ run_id: '' }, execution)).toThrow(/non-empty string/)
    expect(tools[0]?.output.render({}, { runId: 'acr-1' })).toEqual([
      { type: 'text', text: '{\n  "runId": "acr-1"\n}' },
    ])
  })
})

describe('plugin registration', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('registers one provider and the run tool family', () => {
    const providers: unknown[] = []
    const tools: Array<{ name: string }> = []
    const context = {
      credentials: { resolve: vi.fn(async () => ({ value: 'token', source: 'test' })) },
      subagents: { registerProvider: vi.fn(provider => { providers.push(provider) }) },
      tools: { register: vi.fn(tool => { tools.push(tool) }) },
    } as unknown as DshContext

    apply(context, {
      endpoint: 'https://agentcore.example',
      credentialRef: 'AGENTCORE_SERVICE_TOKEN',
      providerName: 'agentcore',
      maxReconnectAttempts: 3,
      reconnectDelayMs: 250,
    })

    expect(providers).toHaveLength(1)
    expect(tools.map(tool => tool.name)).toEqual([
      'agentcore_team',
      'agentcore_status',
      'agentcore_result',
      'agentcore_cancel',
      'agentcore_interactions',
    ])
  })

  it('resolves the configured credential for each remote operation', async () => {
    const terminal = {
      runId: 'acr-1', status: 'cancelled', createdAt: '2026-08-14T10:00:00.000Z', updatedAt: '2026-08-14T10:00:01.000Z',
      finishedAt: '2026-08-14T10:00:01.000Z', version: 2, warnings: [],
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(terminal), { status: 202, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response('[]', { headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const providers: AgentCoreSubagentProvider[] = []
    const resolve = vi.fn(async () => ({ value: 'rotated-token', source: 'test' }))
    const context = {
      credentials: { resolve },
      subagents: { registerProvider: vi.fn(provider => providers.push(provider as AgentCoreSubagentProvider)) },
      tools: { register: vi.fn() },
    } as unknown as DshContext
    apply(context, {
      endpoint: 'https://agentcore.example', credentialRef: 'AGENTCORE_SERVICE_TOKEN', providerName: 'agentcore',
      maxReconnectAttempts: 0, reconnectDelayMs: 0,
    })

    const run = await providers[0]?.start({
      prompt: [{ type: 'text', text: 'Review' }], parent: { session: { id: 'session-1' } }, signal: new AbortController().signal,
    })
    await expect(run?.result).resolves.toMatchObject({ stopReason: 'aborted' })
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).get('authorization')).toBe('Bearer rotated-token')
  })
})
