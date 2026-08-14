import {
  type AgentCoreArtifact,
  type AgentCoreCreateRunRequest,
  type AgentCoreRunResult,
  type AgentCoreRunSnapshot,
  type AgentCoreTerminalStatus,
  TERMINAL_EVENT_TYPES,
} from './contracts.ts'
import type { AgentCoreRequestOptions, AgentCoreTransport } from './client.ts'

export type AgentCoreRunMode = 'foreground' | 'durable'

export interface AgentCoreStartOptions extends AgentCoreRequestOptions {
  readonly idempotencyKey: string
  readonly mode: AgentCoreRunMode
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
          await this.cancel('Interaction required but no approval bridge is configured')
          return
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
}
