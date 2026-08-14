import type {
  AgentCoreInteraction,
  AgentCoreInteractionHandler,
  AgentCoreInteractionResolution,
} from '@ai-team-hub/integration-client'
import type {
  DshAgent,
  DshApprovalService,
  DshContext,
  DshUserQuestion,
  DshUserQuestionService,
} from './types.ts'

function service<T>(ctx: DshContext, name: string, direct: () => T | undefined): T | undefined {
  return ctx.get === undefined ? direct() : ctx.get<T>(name)
}

function uniqueOption(
  interaction: AgentCoreInteraction,
  predicate: (option: AgentCoreInteraction['options'][number]) => boolean,
  label: string,
): AgentCoreInteraction['options'][number] {
  const matches = interaction.options.filter(predicate)
  if (matches.length !== 1) throw new Error(`AgentCore interaction must provide exactly one ${label} server option`)
  return matches[0] as AgentCoreInteraction['options'][number]
}

function approvalReason(interaction: AgentCoreInteraction): string {
  if (interaction.target === undefined) throw new Error('Tool approval requires an exact target operation')
  const lines: string[] = []
  if (interaction.risk !== undefined && interaction.risk.trim() !== '') lines.push(interaction.risk)
  lines.push(`Target: ${interaction.target.operation}${
    interaction.target.resource === undefined ? '' : ` (${interaction.target.resource})`
  }`)
  if (interaction.detail !== undefined && interaction.detail.trim() !== '') lines.push(`Details: ${interaction.detail}`)
  return lines.join('\n')
}

/** Binds AgentCore interaction decisions to the live DSH human-interaction services. */
export class AgentCoreInteractionBridge {
  constructor(private readonly ctx: DshContext) {}

  /** Controlled writes require both question and high-risk approval paths. */
  get available(): boolean {
    return this.questions() !== undefined && this.approver() !== undefined
  }

  bind(agent: DshAgent, callId?: string): AgentCoreInteractionHandler {
    return async (interaction, context) => {
      if (interaction.kind === 'tool-approval') {
        return this.resolveApproval(interaction, agent, callId, context.signal)
      }
      return this.resolveQuestion(interaction, agent, context.signal)
    }
  }

  private async resolveQuestion(
    interaction: AgentCoreInteraction,
    agent: DshAgent,
    signal: AbortSignal,
  ): Promise<AgentCoreInteractionResolution> {
    const questions = this.questions()
    if (questions === undefined) throw new Error('DSH user-questions service is unavailable')
    const options = interaction.options.map(option => ({ label: option.label }))
    let intent: DshUserQuestion['intent']
    if (interaction.kind === 'plan-review') {
      if (interaction.detail === undefined || interaction.detail.trim() === '') {
        throw new Error('Plan review requires the reviewed plan detail')
      }
      const approve = uniqueOption(interaction, option => option.decision === 'approve', 'approval')
      intent = { kind: 'plan-review', approve: approve.label }
    }
    const question: DshUserQuestion = {
      id: interaction.id,
      question: interaction.prompt,
      header: interaction.title,
      ...(interaction.detail === undefined ? {} : { detail: interaction.detail }),
      options,
      multiSelect: false,
      ...(intent === undefined ? {} : { intent }),
    }
    const response = await questions.ask({ questions: [question], agent, signal })
    const answers = response.answers.filter(answer => answer.id === interaction.id)
    if (answers.length !== 1 || answers[0]?.selected.length !== 1) {
      throw new Error('DSH user answer must select exactly one server option')
    }
    const selectedLabel = answers[0].selected[0]
    const selected = uniqueOption(interaction, option => option.label === selectedLabel, 'selected')
    const custom = answers[0].custom
    if (selected.requiresText === true && (custom === undefined || custom.trim() === '')) {
      throw new Error('Selected server option requires a text answer')
    }
    return {
      optionId: selected.id,
      ...(custom === undefined ? {} : { answer: custom }),
    }
  }

  private async resolveApproval(
    interaction: AgentCoreInteraction,
    agent: DshAgent,
    callId: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentCoreInteractionResolution> {
    const approval = this.approver()
    if (approval === undefined) throw new Error('DSH approval service is unavailable')
    if (interaction.target === undefined) throw new Error('Tool approval requires an exact target operation')
    const outcome = await approval.request({
      agent,
      toolName: interaction.target.operation,
      ...(callId === undefined ? {} : { callId }),
      reason: approvalReason(interaction),
      signal,
    })
    const decision = outcome === 'allowed-once' ? 'approve' : 'reject'
    return { optionId: uniqueOption(interaction, option => option.decision === decision, decision).id }
  }

  private questions(): DshUserQuestionService | undefined {
    return service(this.ctx, 'userQuestions', () => this.ctx.userQuestions)
  }

  private approver(): DshApprovalService | undefined {
    return service(this.ctx, 'approval', () => this.ctx.approval)
  }
}

export function createAgentCoreInteractionBridge(ctx: DshContext): AgentCoreInteractionBridge {
  return new AgentCoreInteractionBridge(ctx)
}
