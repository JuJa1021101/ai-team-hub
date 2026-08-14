import { describe, expect, it, vi } from 'vitest'
import type {
  AgentCoreGatewayLike,
  AgentCoreInteraction,
  AgentCoreRunHandle,
  AgentCoreRunResult,
} from '@ai-team-hub/integration-client'
import {
  createAgentCoreInteractionBridge,
  createAgentCoreTools,
  type DshAgent,
  type DshContext,
} from '../src/index.ts'

const signal = new AbortController().signal
const agent: DshAgent = { session: { id: 'session-1' } }

function interaction(overrides: Partial<AgentCoreInteraction> = {}): AgentCoreInteraction {
  return {
    id: 'int-1', runId: 'acr-1', kind: 'question', status: 'pending', title: 'Choose scope',
    prompt: 'Which package should the team change?', detail: 'The selected package limits write access.',
    options: [
      { id: 'client', label: 'Integration client', decision: 'answer' },
      { id: 'plugin', label: 'DSH plugin', decision: 'answer', requiresText: true },
    ],
    expiresAt: '2099-08-14T10:00:00.000Z',
    ...overrides,
  }
}

function context(overrides: Partial<DshContext> = {}): DshContext {
  return {
    credentials: { resolve: vi.fn() },
    subagents: { registerProvider: vi.fn() },
    tools: { register: vi.fn() },
    userQuestions: {
      ask: vi.fn(async request => ({
        answers: [{ id: request.questions[0]?.id ?? '', selected: ['DSH plugin'], custom: 'Only tools.ts' }],
      })),
    },
    approval: { request: vi.fn(async () => 'allowed-once') },
    ...overrides,
  }
}

function runResult(): AgentCoreRunResult {
  return { runId: 'acr-1', status: 'completed', summary: 'done', artifacts: [], warnings: [] }
}

function gateway(): AgentCoreGatewayLike & { handle: AgentCoreRunHandle } {
  const handle: AgentCoreRunHandle = {
    id: 'acr-1', initialStatus: 'accepted', result: Promise.resolve(runResult()),
    cancel: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
  }
  return {
    handle,
    start: vi.fn(async () => handle),
    get: vi.fn(), cancel: vi.fn(), artifacts: vi.fn(), interactions: vi.fn(async () => [interaction()]),
  }
}

describe('AgentCoreInteractionBridge', () => {
  it('maps an ordinary question and returns the exact server option with required text', async () => {
    const ctx = context()
    const bridge = createAgentCoreInteractionBridge(ctx)
    const handler = bridge.bind(agent, 'call-1')

    await expect(handler(interaction(), { runId: 'acr-1', event: {} as never, signal })).resolves.toEqual({
      optionId: 'plugin', answer: 'Only tools.ts',
    })
    expect(ctx.userQuestions?.ask).toHaveBeenCalledWith({
      questions: [{
        id: 'int-1', question: 'Which package should the team change?', header: 'Choose scope',
        detail: 'The selected package limits write access.',
        options: [{ label: 'Integration client' }, { label: 'DSH plugin' }], multiSelect: false,
      }],
      agent,
      signal,
    })
  })

  it('preserves plan-review detail and approval intent for the DSH UI', async () => {
    const ask = vi.fn(async () => ({ answers: [{ id: 'int-1', selected: ['Approve plan'] }] }))
    const ctx = context({ userQuestions: { ask } })
    const value = interaction({
      kind: 'plan-review', title: 'Review implementation plan', prompt: 'Approve this plan?', detail: '# Plan\n1. Patch\n2. Test',
      options: [
        { id: 'approve', label: 'Approve plan', decision: 'approve' },
        { id: 'reject', label: 'Request changes', decision: 'reject' },
      ],
    })
    await createAgentCoreInteractionBridge(ctx).bind(agent)(value, { runId: 'acr-1', event: {} as never, signal })

    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      questions: [expect.objectContaining({
        detail: '# Plan\n1. Patch\n2. Test',
        intent: { kind: 'plan-review', approve: 'Approve plan' },
      })],
    }))
  })

  it('routes high-risk actions through DSH approval and preserves risk and target', async () => {
    const request = vi.fn(async () => 'allowed-once' as const)
    const ctx = context({ approval: { request } })
    const value = interaction({
      kind: 'tool-approval', title: 'Run tests', prompt: 'Allow command?', detail: 'pnpm test',
      risk: 'Repository scripts execute code.', target: { operation: 'command.execute', resource: 'pnpm test' },
      options: [
        { id: 'allow-once', label: 'Allow once', decision: 'approve' },
        { id: 'deny', label: 'Reject', decision: 'reject' },
      ],
    })

    await expect(createAgentCoreInteractionBridge(ctx).bind(agent, 'call-1')(
      value, { runId: 'acr-1', event: {} as never, signal },
    )).resolves.toEqual({ optionId: 'allow-once' })
    expect(request).toHaveBeenCalledWith({
      agent, toolName: 'command.execute', callId: 'call-1', signal,
      reason: 'Repository scripts execute code.\nTarget: command.execute (pnpm test)\nDetails: pnpm test',
    })
  })

  it('maps every non-grant approval outcome to the exact rejection option', async () => {
    for (const outcome of ['rejected', 'cancelled', 'unavailable'] as const) {
      const ctx = context({ approval: { request: vi.fn(async () => outcome) } })
      const value = interaction({
        kind: 'tool-approval', target: { operation: 'file.write' },
        options: [
          { id: 'yes', label: 'Allow', decision: 'approve' },
          { id: 'no', label: 'Reject', decision: 'reject' },
        ],
      })
      await expect(createAgentCoreInteractionBridge(ctx).bind(agent)(
        value, { runId: 'acr-1', event: {} as never, signal },
      )).resolves.toEqual({ optionId: 'no' })
    }
  })

  it('fails closed when a provider is absent or a human answer is ambiguous', async () => {
    const noQuestions = context({ userQuestions: undefined })
    await expect(createAgentCoreInteractionBridge(noQuestions).bind(agent)(
      interaction(), { runId: 'acr-1', event: {} as never, signal },
    )).rejects.toThrow(/user-questions service/)

    const badAnswer = context({
      userQuestions: { ask: vi.fn(async () => ({ answers: [{ id: 'int-1', selected: ['Invented'] }] })) },
    })
    await expect(createAgentCoreInteractionBridge(badAnswer).bind(agent)(
      interaction(), { runId: 'acr-1', event: {} as never, signal },
    )).rejects.toThrow(/server option/)
  })
})

describe('controlled-write tools', () => {
  it('enables isolated workspace writes without ever granting Git Push', async () => {
    const remote = gateway()
    const bridge = createAgentCoreInteractionBridge(context())
    const team = createAgentCoreTools(remote, bridge)[0]
    const execution = { callId: 'call-1', rootCallId: 'call-1', signal, agent }

    await team?.execute({
      task: 'Fix and test the issue', mode: 'foreground', access: 'controlled-write', workspace: 'git',
      repository: 'https://example.test/repo.git', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40),
    }, execution)

    expect(remote.start).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ expectedDeliverables: ['patch', 'test-report', 'risk-report', 'audit-record'] }),
      policy: {
        network: 'restricted', fileWrite: 'workspace-only', command: 'sandboxed', gitPush: 'deny',
        requiresHumanFor: ['credential-use', 'external-write', 'create-pr'],
      },
    }), expect.objectContaining({ interactionHandler: expect.any(Function) }))
  })

  it('rejects controlled writes without a live bridge, foreground mode, or immutable Git workspace', async () => {
    const execution = { callId: 'call-1', rootCallId: 'call-1', signal, agent }
    const args = {
      task: 'Fix', mode: 'foreground', access: 'controlled-write', workspace: 'git',
      repository: 'https://example.test/repo.git', baseRef: 'main', baseSha: 'a'.repeat(40),
    }
    await expect(createAgentCoreTools(gateway())[0]?.execute(args, execution)).rejects.toThrow(/human interaction bridge/)
    await expect(createAgentCoreTools(gateway(), createAgentCoreInteractionBridge(context()))[0]?.execute(
      { ...args, mode: 'durable' }, execution,
    )).rejects.toThrow(/foreground/)
    await expect(createAgentCoreTools(gateway(), createAgentCoreInteractionBridge(context()))[0]?.execute(
      { ...args, workspace: 'none' }, execution,
    )).rejects.toThrow(/Git workspace/)
  })

  it('exposes pending interactions read-only and no model-facing approval tool', async () => {
    const remote = gateway()
    const tools = createAgentCoreTools(remote, createAgentCoreInteractionBridge(context()))
    expect(tools.map(tool => tool.name)).toEqual([
      'agentcore_team', 'agentcore_status', 'agentcore_result', 'agentcore_cancel', 'agentcore_interactions',
    ])
    expect(tools.some(tool => /resolve|approve/.test(tool.name))).toBe(false)
    await expect(tools[4]?.execute({ run_id: 'acr-1' }, {
      callId: 'call-1', rootCallId: 'call-1', signal, agent,
    })).resolves.toEqual([interaction()])
    expect(remote.interactions).toHaveBeenCalledWith('acr-1', signal)
  })
})
