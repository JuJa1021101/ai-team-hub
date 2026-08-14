import { createHash } from 'node:crypto'
import { createParser, type EventSourceMessage } from 'eventsource-parser'
import {
  AgentCoreArtifactDownloadTokenSchema,
  AgentCoreCreateRunRequestSchema,
  AgentCoreInteractionResolutionSchema,
  TERMINAL_EVENT_TYPES,
  parseArtifactDownloadToken,
  parseArtifacts,
  parseEvent,
  parseInteraction,
  parseInteractions,
  parseRunSnapshot,
  type AgentCoreArtifact,
  type AgentCoreArtifactDownloadToken,
  type AgentCoreCreateRunRequest,
  type AgentCoreEvent,
  type AgentCoreInteraction,
  type AgentCoreInteractionResolution,
  type AgentCoreRunSnapshot,
  type AgentCoreVerifiedArtifact,
} from './contracts.ts'
import { AgentCoreHttpError, AgentCoreProtocolError, AgentCoreTransportError } from './errors.ts'

const MAX_ERROR_BODY_BYTES = 16_384
const DEFAULT_MAX_SSE_BUFFER_CHARS = 1_048_576
const DEFAULT_MAX_ARTIFACT_BYTES = 50 * 1_024 * 1_024

export interface AgentCoreRequestOptions {
  readonly idempotencyKey?: string
  readonly correlationId?: string
  readonly traceparent?: string
  readonly signal?: AbortSignal
}

export interface AgentCoreClientOptions {
  readonly baseUrl: string
  readonly tokenProvider: () => Promise<string>
  readonly fetch?: typeof fetch
  readonly allowInsecureHttp?: boolean
  readonly maxReconnectAttempts?: number
  readonly reconnectDelayMs?: number
  readonly maxRequestAttempts?: number
  readonly requestRetryDelayMs?: number
  readonly maxSseBufferChars?: number
  readonly maxArtifactBytes?: number
}

export interface AgentCoreArtifactDownloadOptions {
  readonly signal?: AbortSignal
  readonly maxBytes?: number
}

/** HTTP/SSE operations consumed by the gateway and replaceable in tests. */
export interface AgentCoreTransport {
  createRun(request: AgentCoreCreateRunRequest, options: AgentCoreRequestOptions): Promise<AgentCoreRunSnapshot>
  getRun(runId: string, options?: AgentCoreRequestOptions): Promise<AgentCoreRunSnapshot>
  events(runId: string, after?: string, signal?: AbortSignal): AsyncIterable<AgentCoreEvent>
  cancel(runId: string, reason?: string, options?: AgentCoreRequestOptions): Promise<AgentCoreRunSnapshot>
  artifacts(runId: string, options?: AgentCoreRequestOptions): Promise<AgentCoreArtifact[]>
  listInteractions(runId: string, options?: AgentCoreRequestOptions): Promise<AgentCoreInteraction[]>
  resolveInteraction(
    runId: string,
    interactionId: string,
    resolution: AgentCoreInteractionResolution,
    options: AgentCoreRequestOptions,
  ): Promise<AgentCoreInteraction>
  createArtifactDownloadToken(
    runId: string,
    artifactId: string,
    options?: AgentCoreRequestOptions,
  ): Promise<AgentCoreArtifactDownloadToken>
  downloadArtifact(
    token: AgentCoreArtifactDownloadToken,
    artifact: AgentCoreArtifact,
    options?: AgentCoreArtifactDownloadOptions,
  ): Promise<AgentCoreVerifiedArtifact>
}

function endpointUrl(raw: string, allowInsecureHttp: boolean): URL {
  const url = new URL(raw)
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(allowInsecureHttp && url.protocol === 'http:' && loopback)) {
    throw new TypeError('AgentCore endpoint must use HTTPS; insecure HTTP is allowed only for an explicit loopback development endpoint')
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`
  url.search = ''
  url.hash = ''
  return url
}

function requireHeaderValue(label: string, value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) throw new TypeError(`${label} must be a non-empty single-line value`)
  return trimmed
}

function cursorSeq(runId: string, cursor: string | undefined): number {
  if (cursor === undefined) return -1
  const match = /^(.*):(\d+)$/.exec(cursor)
  if (match === null || match[1] !== runId) throw new AgentCoreProtocolError(`Invalid event cursor for run ${runId}`)
  return Number(match[2])
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError')
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504
}

function positiveByteLimit(label: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${label} must be a positive safe integer`)
  return value
}

function safeArtifactPath(path: string): boolean {
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  const segments = path.split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms === 0) return
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

/** Production client for AgentCore Integration API v1. */
export class AgentCoreClient implements AgentCoreTransport {
  private readonly baseUrl: URL
  private readonly fetchImpl: typeof fetch
  private readonly maxReconnectAttempts: number
  private readonly reconnectDelayMs: number
  private readonly maxRequestAttempts: number
  private readonly requestRetryDelayMs: number
  private readonly maxSseBufferChars: number
  private readonly maxArtifactBytes: number

  constructor(private readonly options: AgentCoreClientOptions) {
    this.baseUrl = endpointUrl(options.baseUrl, options.allowInsecureHttp ?? false)
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 3
    this.reconnectDelayMs = options.reconnectDelayMs ?? 500
    this.maxRequestAttempts = options.maxRequestAttempts ?? 3
    this.requestRetryDelayMs = options.requestRetryDelayMs ?? 250
    this.maxSseBufferChars = options.maxSseBufferChars ?? DEFAULT_MAX_SSE_BUFFER_CHARS
    this.maxArtifactBytes = positiveByteLimit('maxArtifactBytes', options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES)
    if (!Number.isSafeInteger(this.maxReconnectAttempts) || this.maxReconnectAttempts < 0) {
      throw new TypeError('maxReconnectAttempts must be a non-negative safe integer')
    }
    if (!Number.isFinite(this.reconnectDelayMs) || this.reconnectDelayMs < 0) {
      throw new TypeError('reconnectDelayMs must be a non-negative finite number')
    }
    if (!Number.isSafeInteger(this.maxRequestAttempts) || this.maxRequestAttempts < 1) {
      throw new TypeError('maxRequestAttempts must be a positive safe integer')
    }
    if (!Number.isFinite(this.requestRetryDelayMs) || this.requestRetryDelayMs < 0) {
      throw new TypeError('requestRetryDelayMs must be a non-negative finite number')
    }
  }

  async createRun(request: AgentCoreCreateRunRequest, options: AgentCoreRequestOptions): Promise<AgentCoreRunSnapshot> {
    if (options.idempotencyKey === undefined) throw new TypeError('AgentCore run creation requires an idempotency key')
    const body = AgentCoreCreateRunRequestSchema.parse(request)
    return parseRunSnapshot(await this.requestJson('v1/integrations/dsh/runs', {
      method: 'POST',
      body: JSON.stringify(body),
    }, options))
  }

  async getRun(runId: string, options: AgentCoreRequestOptions = {}): Promise<AgentCoreRunSnapshot> {
    return parseRunSnapshot(await this.requestJson(this.runPath(runId), { method: 'GET' }, options))
  }

  async cancel(runId: string, reason?: string, options: AgentCoreRequestOptions = {}): Promise<AgentCoreRunSnapshot> {
    return parseRunSnapshot(await this.requestJson(`${this.runPath(runId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason === undefined ? {} : { reason }),
    }, options))
  }

  async artifacts(runId: string, options: AgentCoreRequestOptions = {}): Promise<AgentCoreArtifact[]> {
    return parseArtifacts(await this.requestJson(`${this.runPath(runId)}/artifacts`, { method: 'GET' }, options))
  }

  async listInteractions(runId: string, options: AgentCoreRequestOptions = {}): Promise<AgentCoreInteraction[]> {
    return parseInteractions(await this.requestJson(`${this.runPath(runId)}/interactions`, { method: 'GET' }, options))
  }

  async resolveInteraction(
    runId: string,
    interactionId: string,
    resolution: AgentCoreInteractionResolution,
    options: AgentCoreRequestOptions,
  ): Promise<AgentCoreInteraction> {
    if (options.idempotencyKey === undefined) throw new TypeError('AgentCore interaction resolution requires an idempotency key')
    const body = AgentCoreInteractionResolutionSchema.parse(resolution)
    const path = `${this.runPath(runId)}/interactions/${encodeURIComponent(requireHeaderValue('interactionId', interactionId))}/resolve`
    return parseInteraction(await this.requestJson(path, { method: 'POST', body: JSON.stringify(body) }, options))
  }

  async createArtifactDownloadToken(
    runId: string,
    artifactId: string,
    options: AgentCoreRequestOptions = {},
  ): Promise<AgentCoreArtifactDownloadToken> {
    const id = encodeURIComponent(requireHeaderValue('artifactId', artifactId))
    return parseArtifactDownloadToken(await this.requestJson(
      `${this.runPath(runId)}/artifacts/${id}/download-token`,
      { method: 'POST', body: JSON.stringify({}) },
      options,
    ))
  }

  async downloadArtifact(
    rawToken: AgentCoreArtifactDownloadToken,
    rawArtifact: AgentCoreArtifact,
    options: AgentCoreArtifactDownloadOptions = {},
  ): Promise<AgentCoreVerifiedArtifact> {
    const token = AgentCoreArtifactDownloadTokenSchema.parse(rawToken)
    const artifact = parseArtifacts([rawArtifact])[0] as AgentCoreArtifact
    if (artifact.scanStatus !== 'clean') throw new AgentCoreProtocolError('Artifact must be scan-clean before download')
    if (!safeArtifactPath(artifact.path)) throw new AgentCoreProtocolError('Artifact path must be a safe relative path')
    if (token.artifactId !== artifact.id || token.sha256.toLowerCase() !== artifact.sha256.toLowerCase()
      || token.sizeBytes !== artifact.sizeBytes) {
      throw new AgentCoreProtocolError('Artifact download token does not match the selected artifact')
    }
    if (Date.parse(token.expiresAt) <= Date.now()) throw new AgentCoreProtocolError('Artifact download token has expired')
    const limit = positiveByteLimit('maxBytes', options.maxBytes ?? this.maxArtifactBytes)
    if (artifact.sizeBytes > limit) throw new AgentCoreProtocolError(`Artifact exceeds the ${limit}-byte size limit`)

    const url = new URL(token.downloadUrl)
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    if (url.username !== '' || url.password !== ''
      || (url.protocol !== 'https:' && !(this.options.allowInsecureHttp === true && url.protocol === 'http:' && loopback))) {
      throw new AgentCoreProtocolError('Artifact download URL must be credential-free HTTPS')
    }
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/octet-stream' },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) await this.throwHttpError(response)
    const declaredLength = response.headers.get('content-length')
    if (declaredLength !== null) {
      const parsedLength = Number(declaredLength)
      if (!Number.isSafeInteger(parsedLength) || parsedLength > limit) {
        await response.body?.cancel()
        throw new AgentCoreProtocolError(`Artifact exceeds the ${limit}-byte size limit`)
      }
    }
    if (response.body === null) throw new AgentCoreProtocolError('Artifact download returned an empty body')

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    const hash = createHash('sha256')
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel()
          throw new AgentCoreProtocolError(`Artifact exceeds the ${limit}-byte size limit`)
        }
        hash.update(value)
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (total !== artifact.sizeBytes) throw new AgentCoreProtocolError('Artifact size mismatch')
    if (hash.digest('hex').toLowerCase() !== artifact.sha256.toLowerCase()) {
      throw new AgentCoreProtocolError('Artifact SHA-256 mismatch')
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { artifact, bytes }
  }

  async *events(runId: string, after?: string, signal?: AbortSignal): AsyncIterable<AgentCoreEvent> {
    let lastSeq = cursorSeq(runId, after)
    let cursor = after
    let reconnects = 0

    while (true) {
      try {
        const headers = await this.headers(signal === undefined ? {} : { signal })
        headers.set('accept', 'text/event-stream')
        if (cursor !== undefined) headers.set('last-event-id', cursor)
        const response = await this.fetchImpl(new URL(`${this.runPath(runId)}/events`, this.baseUrl).toString(), {
          method: 'GET',
          headers,
          ...(signal === undefined ? {} : { signal }),
        })
        if (!response.ok) {
          if (isRetryableStatus(response.status)) {
            await response.body?.cancel()
            throw new AgentCoreTransportError(`AgentCore event stream returned retryable status ${response.status}`)
          }
          await this.throwHttpError(response)
        }
        if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
          throw new AgentCoreProtocolError('AgentCore event stream did not return text/event-stream')
        }
        if (response.body === null) throw new AgentCoreProtocolError('AgentCore event stream returned an empty body')

        for await (const message of this.parseSse(response.body)) {
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(message.data)
          } catch (error) {
            throw new AgentCoreProtocolError('AgentCore event data is not valid JSON', { cause: error })
          }
          const event = parseEvent(parsedJson)
          if (event.runId !== runId) throw new AgentCoreProtocolError(`Event ${event.eventId} belongs to a different run`)
          const expectedCursor = `${runId}:${event.seq}`
          if (message.id !== undefined && message.id !== expectedCursor) {
            throw new AgentCoreProtocolError(`Event ${event.eventId} has cursor ${message.id}, expected ${expectedCursor}`)
          }
          if (event.seq <= lastSeq) continue
          lastSeq = event.seq
          cursor = expectedCursor
          yield event
          if (TERMINAL_EVENT_TYPES.has(event.type)) return
        }
      } catch (error) {
        if (isAbort(error, signal)) throw error
        if (error instanceof AgentCoreProtocolError || error instanceof AgentCoreHttpError) throw error
        if (reconnects >= this.maxReconnectAttempts) {
          throw new AgentCoreTransportError(`AgentCore event stream could not recover after ${reconnects} reconnect attempts`, { cause: error })
        }
      }

      if (reconnects >= this.maxReconnectAttempts) {
        throw new AgentCoreTransportError(`AgentCore event stream ended before a terminal event after ${reconnects} reconnect attempts`)
      }
      reconnects += 1
      await wait(this.reconnectDelayMs, signal)
    }
  }

  private runPath(runId: string): string {
    return `v1/integrations/dsh/runs/${encodeURIComponent(requireHeaderValue('runId', runId))}`
  }

  private async headers(options: AgentCoreRequestOptions): Promise<Headers> {
    const token = requireHeaderValue('AgentCore service token', await this.options.tokenProvider())
    const headers = new Headers({ authorization: `Bearer ${token}` })
    if (options.idempotencyKey !== undefined) headers.set('idempotency-key', requireHeaderValue('idempotencyKey', options.idempotencyKey))
    if (options.correlationId !== undefined) headers.set('x-correlation-id', requireHeaderValue('correlationId', options.correlationId))
    if (options.traceparent !== undefined) headers.set('traceparent', requireHeaderValue('traceparent', options.traceparent))
    return headers
  }

  private async requestJson(path: string, init: RequestInit, options: AgentCoreRequestOptions): Promise<unknown> {
    const mayRetry = init.method === 'GET' || options.idempotencyKey !== undefined
    for (let attempt = 1; attempt <= this.maxRequestAttempts; attempt += 1) {
      const headers = await this.headers(options)
      headers.set('accept', 'application/json')
      if (init.body !== undefined) headers.set('content-type', 'application/json')
      let response: Response
      try {
        response = await this.fetchImpl(new URL(path, this.baseUrl).toString(), {
          ...init,
          headers,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      } catch (error) {
        if (isAbort(error, options.signal)) throw error
        if (!mayRetry || attempt === this.maxRequestAttempts) {
          throw new AgentCoreTransportError('AgentCore request could not reach the integration service', { cause: error })
        }
        await wait(this.requestRetryDelayMs, options.signal)
        continue
      }
      if (!response.ok) {
        if (mayRetry && isRetryableStatus(response.status) && attempt < this.maxRequestAttempts) {
          await response.body?.cancel()
          await wait(this.requestRetryDelayMs, options.signal)
          continue
        }
        await this.throwHttpError(response)
      }
      try {
        return await response.json()
      } catch (error) {
        throw new AgentCoreProtocolError('AgentCore response is not valid JSON', { cause: error })
      }
    }
    throw new AgentCoreTransportError('AgentCore request exhausted its retry budget')
  }

  private async throwHttpError(response: Response): Promise<never> {
    const raw = (await response.text()).slice(0, MAX_ERROR_BODY_BYTES)
    let code: string | undefined
    let message = response.statusText || 'Request rejected'
    try {
      const parsed = JSON.parse(raw) as { code?: unknown; message?: unknown }
      if (typeof parsed.code === 'string' && parsed.code.length <= 128) code = parsed.code
      if (typeof parsed.message === 'string' && parsed.message.length <= 2_048) message = parsed.message
    } catch {
      if (raw.trim() !== '') message = raw.replace(/[\r\n]+/g, ' ').slice(0, 2_048)
    }
    throw new AgentCoreHttpError(response.status, message, code)
  }

  private async *parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<EventSourceMessage> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    const pending: EventSourceMessage[] = []
    let parserError: Error | undefined
    const parser = createParser({
      maxBufferSize: this.maxSseBufferChars,
      onEvent: event => pending.push(event),
      onError: error => { parserError = error },
    })
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parser.feed(decoder.decode(value, { stream: true }))
        if (parserError !== undefined) throw new AgentCoreProtocolError('Malformed AgentCore event stream', { cause: parserError })
        while (pending.length > 0) yield pending.shift() as EventSourceMessage
      }
      parser.feed(decoder.decode())
      parser.reset({ consume: true })
      if (parserError !== undefined) throw new AgentCoreProtocolError('Malformed AgentCore event stream', { cause: parserError })
      while (pending.length > 0) yield pending.shift() as EventSourceMessage
    } finally {
      reader.releaseLock()
    }
  }
}
