import {
  AgentCoreInteractionResolutionSchema,
  parseInteraction,
  type AgentCoreArtifact,
  type AgentCoreEvent,
  type AgentCoreCreateRunRequest,
  type AgentCoreInteraction,
  type AgentCoreInteractionResolution,
  type AgentCoreRunResult,
  type AgentCoreRunSnapshot,
  type AgentCoreTerminalStatus,
  TERMINAL_EVENT_TYPES,
} from './contracts.ts'
import type { AgentCoreRequestOptions, AgentCoreTransport } from './client.ts'

export type AgentCoreRunMode = 'foreground' | 'durable'

export interface AgentCoreInteractionContext {
  readonly runId: string
  readonly event: AgentCoreEvent
  readonly signal: AbortSignal
}

/** Human or enterprise-policy callback. It can only select an option supplied by AgentCore. */
export type AgentCoreInteractionHandler = (
  interaction: AgentCoreInteraction,
  context: AgentCoreInteractionContext,
) => Promise<AgentCoreInteractionResolution>

export interface AgentCoreStartOptions extends AgentCoreRequestOptions {
  readonly idempotencyKey: string
  readonly mode: AgentCoreRunMode
  readonly interactionHandler?: AgentCoreInteractionHandler
}

export interface AgentCoreRunHandle {
  readonly id: string
  readonly initialStatus: AgentCoreRunSnapshot['status']
  readonly result: Promise<AgentCoreRunResult>
  cancel(reason?: string): Promise<void>
  dispose(): Promise<void>
}

/** Service interface consumed by the DSH plugin and convenient to fake in tests. */
export interface AgentCoreGatewayLike {
  start(request: AgentCoreCreateRunRequest, options: AgentCoreStartOptions): Promise<AgentCoreRunHandle>
  get(runId: string, signal?: AbortSignal): Promise<AgentCoreRunSnapshot>
  cancel(runId: string, reason?: string, signal?: AbortSignal): Promise<AgentCoreRunSnapshot>
  artifacts(runId: string, signal?: AbortSignal): Promise<AgentCoreArtifact[]>
  interactions(runId: string, signal?: AbortSignal): Promise<AgentCoreInteraction[]>
}

function terminal(status: AgentCoreRunSnapshot['status']): status is AgentCoreTerminalStatus {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function resultFrom(snapshot: AgentCoreRunSnapshot, artifacts: AgentCoreArtifact[]): AgentCoreRunResult {
  if (!terminal(snapshot.status)) throw new TypeError(`Run ${snapshot.runId} is not terminal`)
  return {
    runId: snapshot.runId,
    status: snapshot.status,
    ...(snapshot.summary === undefined ? {} : { summary: snapshot.summary }),
    artifacts,
    ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
    warnings: snapshot.warnings,
    ...(snapshot.failure === undefined ? {} : { failure: snapshot.failure }),
  }
}

class RemoteRunHandle implements AgentCoreRunHandle {
  readonly id: string
  readonly initialStatus: AgentCoreRunSnapshot['status']
  readonly result: Promise<AgentCoreRunResult>
  private settleResolve!: (result: AgentCoreRunResult) => void
  private settleReject!: (error: unknown) => void
  private settled = false
  private disposePromise?: Promise<void>
  private cancelPromise?: Promise<void>
  private settlementPromise?: Promise<void>
  private readonly controller = new AbortController()

  constructor(
    private readonly transport: AgentCoreTransport,
    snapshot: AgentCoreRunSnapshot,
    private readonly options: AgentCoreStartOptions,
  ) {
    this.id = snapshot.runId
    this.initialStatus = snapshot.status
    this.result = new Promise<AgentCoreRunResult>((resolve, reject) => {
      this.settleResolve = resolve
      this.settleReject = reject
    })
    if (options.signal !== undefined) {
      const onAbort = () => { void this.cancel('DSH caller aborted') }
      options.signal.addEventListener('abort', onAbort, { once: true })
      if (options.signal.aborted) onAbort()
    }
    if (terminal(snapshot.status)) void this.settle(snapshot)
    else void this.observe()
  }

  cancel(reason?: string): Promise<void> {
    if (this.settled) return Promise.resolve()
    this.cancelPromise ??= this.cancelOwned(reason)
    return this.cancelPromise
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = this.disposeOwned()
    return this.disposePromise
  }

  private async disposeOwned(): Promise<void> {
    if (this.options.mode === 'foreground' && !this.settled) await this.cancel('DSH foreground run disposed')
    if (this.options.mode === 'durable') this.controller.abort()
  }

  private async cancelOwned(reason?: string): Promise<void> {
    try {
      const snapshot = await this.transport.cancel(this.id, reason, {
        idempotencyKey: `${this.options.idempotencyKey}:cancel`,
        ...(this.options.correlationId === undefined ? {} : { correlationId: this.options.correlationId }),
      })
      if (terminal(snapshot.status)) await this.settle(snapshot)
    } catch (error) {
      this.reject(error)
      throw error
    }
  }

  private async observe(): Promise<void> {
    try {
      for await (const event of this.transport.events(this.id, undefined, this.controller.signal)) {
        if (event.type === 'interaction.required') {
          if (this.options.interactionHandler === undefined) {
            await this.cancel('Interaction required but no approval bridge is configured')
            return
          }
          try {
            await this.handleInteraction(event)
          } catch {
            await this.cancel('Interaction bridge failed closed')
            return
          }
          continue
        }
        if (!TERMINAL_EVENT_TYPES.has(event.type)) continue
        const snapshot = await this.transport.getRun(this.id)
        await this.settle(snapshot)
        return
      }
    } catch (error) {
      if (this.controller.signal.aborted && this.options.mode === 'durable') return
      this.reject(error)
    }
  }

  private async handleInteraction(event: AgentCoreEvent): Promise<void> {
    const interaction = parseInteraction(event.payload)
    if (interaction.runId !== this.id || interaction.status !== 'pending') {
      throw new TypeError('Interaction is not pending for the active run')
    }
    if (interaction.expiresAt !== undefined && Date.parse(interaction.expiresAt) <= Date.now()) {
      throw new TypeError('Interaction has expired')
    }
    const resolution = AgentCoreInteractionResolutionSchema.parse(await this.options.interactionHandler?.(
      interaction,
      { runId: this.id, event, signal: this.controller.signal },
    ))
    const selected = interaction.options.find(option => option.id === resolution.optionId)
    if (selected === undefined) throw new TypeError('Interaction handler selected an option not supplied by AgentCore')
    if (selected.requiresText === true && (resolution.answer === undefined || resolution.answer.trim() === '')) {
      throw new TypeError('Selected interaction option requires a text answer')
    }
    const resolved = await this.transport.resolveInteraction(this.id, interaction.id, resolution, {
      idempotencyKey: `${this.options.idempotencyKey}:interaction:${interaction.id}`,
      ...(this.options.correlationId === undefined ? {} : { correlationId: this.options.correlationId }),
      signal: this.controller.signal,
    })
    if (resolved.id !== interaction.id || resolved.runId !== this.id || resolved.status !== 'resolved') {
      throw new TypeError('AgentCore returned an inconsistent interaction resolution')
    }
  }

  private settle(snapshot: AgentCoreRunSnapshot): Promise<void> {
    if (this.settled) return Promise.resolve()
    this.settlementPromise ??= this.settleOwned(snapshot)
    return this.settlementPromise
  }

  private async settleOwned(snapshot: AgentCoreRunSnapshot): Promise<void> {
    try {
      const artifacts = await this.transport.artifacts(this.id)
      if (this.settled) return
      this.settled = true
      this.controller.abort()
      this.settleResolve(resultFrom(snapshot, artifacts))
    } catch (error) {
      this.reject(error)
    }
  }

  private reject(error: unknown): void {
    if (this.settled) return
    this.settled = true
    this.controller.abort()
    this.settleReject(error)
  }
}

/** DSH-facing gateway that owns remote run handles and their lifecycle semantics. */
export class AgentCoreGateway implements AgentCoreGatewayLike {
  constructor(private readonly transport: AgentCoreTransport) {}

  async start(request: AgentCoreCreateRunRequest, options: AgentCoreStartOptions): Promise<AgentCoreRunHandle> {
    const snapshot = await this.transport.createRun(request, options)
    return new RemoteRunHandle(this.transport, snapshot, options)
  }

  get(runId: string, signal?: AbortSignal): Promise<AgentCoreRunSnapshot> {
    return this.transport.getRun(runId, signal === undefined ? {} : { signal })
  }

  cancel(runId: string, reason?: string, signal?: AbortSignal): Promise<AgentCoreRunSnapshot> {
    return this.transport.cancel(runId, reason, signal === undefined ? {} : { signal })
  }

  artifacts(runId: string, signal?: AbortSignal): Promise<AgentCoreArtifact[]> {
    return this.transport.artifacts(runId, signal === undefined ? {} : { signal })
  }

  interactions(runId: string, signal?: AbortSignal): Promise<AgentCoreInteraction[]> {
    return this.transport.listInteractions(runId, signal === undefined ? {} : { signal })
  }
}
