/** Minimal DSH interfaces used by the plugin; current upstream implementations satisfy them structurally. */
export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface DshAgent {
  readonly session: { readonly id: string }
}

export interface DshUserQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: Array<{ readonly label: string; readonly description?: string }>
  readonly multiSelect?: boolean
  readonly intent?: { readonly kind: 'plan-review'; readonly approve: string }
}

export interface DshUserQuestionService {
  ask(request: {
    readonly questions: DshUserQuestion[]
    readonly agent?: DshAgent
    readonly signal?: AbortSignal
  }): Promise<{
    readonly answers: Array<{
      readonly id: string
      readonly selected: string[]
      readonly custom?: string
    }>
  }>
}

export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface DshApprovalService {
  request(request: {
    readonly agent: DshAgent
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly signal?: AbortSignal
  }): Promise<DshApprovalOutcome>
}

export interface DshSubagentStartRequest {
  readonly prompt: DshContentBlock[]
  readonly parent: DshAgent
  readonly signal: AbortSignal
}

export interface DshSubagentResult {
  readonly output: DshContentBlock[]
  readonly structured?: unknown
  readonly stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'
}

export interface DshSubagentRun {
  readonly id: string
  readonly localAgent: undefined
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshToolExecution {
  readonly callId: string
  readonly rootCallId: string
  readonly signal: AbortSignal
  readonly agent?: DshAgent
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): DshContentBlock[]
  }
  execute(args: unknown, execution: DshToolExecution): Promise<unknown>
}

export interface DshContext {
  readonly credentials: {
    resolve(ref: string): Promise<{ readonly value: string; readonly source: string } | undefined>
  }
  readonly subagents: { registerProvider(provider: unknown): unknown }
  readonly tools: { register(tool: DshToolDefinition): unknown }
  readonly userQuestions?: DshUserQuestionService
  readonly approval?: DshApprovalService
  get?<T>(name: string): T | undefined
}
