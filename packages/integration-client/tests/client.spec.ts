import { describe, expect, it, vi } from 'vitest'
import {
  AgentCoreClient,
  AgentCoreHttpError,
  AgentCoreProtocolError,
  AgentCoreTransportError,
  type AgentCoreCreateRunRequest,
  type AgentCoreEvent,
} from '../src/index.ts'

const createRequest: AgentCoreCreateRunRequest = {
  contractVersion: '1.0',
  externalSessionId: 'session-1',
  externalCallId: 'call-1',
  task: {
    content: [{ type: 'text', text: 'Review this repository' }],
    expectedDeliverables: ['code-review'],
  },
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

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function event(overrides: Partial<AgentCoreEvent> = {}): AgentCoreEvent {
  return {
    schemaVersion: 1,
    eventId: 'evt-1',
    runId: 'acr-1',
    seq: 1,
    type: 'run.accepted',
    occurredAt: '2026-08-14T10:00:00.000Z',
    payload: {},
    ...overrides,
  }
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function asFetch(mock: ReturnType<typeof vi.fn>): typeof fetch {
  return mock as unknown as typeof fetch
}

describe('AgentCoreClient', () => {
  it('rejects insecure remote endpoints by default', () => {
    expect(() => new AgentCoreClient({
      baseUrl: 'http://agentcore.example',
      tokenProvider: async () => 'secret',
    })).toThrow(/HTTPS/)
  })

  it('allows insecure HTTP only for an explicitly enabled loopback endpoint', () => {
    expect(() => new AgentCoreClient({
      baseUrl: 'http://localhost:8080',
      tokenProvider: async () => 'secret',
      allowInsecureHttp: true,
    })).not.toThrow()
    expect(() => new AgentCoreClient({
      baseUrl: 'http://agentcore.internal',
      tokenProvider: async () => 'secret',
      allowInsecureHttp: true,
    })).toThrow(/HTTPS/)
  })

  it('creates a run with per-operation authentication and correlation headers', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      runId: 'acr-1',
      status: 'accepted',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:00.000Z',
      version: 1,
      warnings: [],
    }, 202))
    const tokenProvider = vi.fn(async () => 'short-lived-token')
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example/root/',
      tokenProvider,
      fetch: asFetch(fetchMock),
    })

    const snapshot = await client.createRun(createRequest, {
      idempotencyKey: 'tenant-1:session-1:call-1',
      correlationId: 'session-1/call-1',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    })

    expect(snapshot.runId).toBe('acr-1')
    expect(tokenProvider).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://agentcore.example/root/v1/integrations/dsh/runs')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers)).toMatchObject({})
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe('Bearer short-lived-token')
    expect(headers.get('idempotency-key')).toBe('tenant-1:session-1:call-1')
    expect(headers.get('x-correlation-id')).toBe('session-1/call-1')
    expect(headers.get('traceparent')).toContain('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(JSON.parse(String(init.body))).toEqual(createRequest)
  })

  it('requires an idempotency key and retries a transport failure with the same identity', async () => {
    const accepted = {
      runId: 'acr-1', status: 'accepted', createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:00.000Z', version: 1, warnings: [],
    }
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(jsonResponse(accepted, 202))
    const tokenProvider = vi.fn()
      .mockResolvedValueOnce('token-1')
      .mockResolvedValueOnce('token-2')
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider, fetch: asFetch(fetchMock),
      maxRequestAttempts: 2, requestRetryDelayMs: 0,
    })

    await expect(client.createRun(createRequest, { idempotencyKey: 'idem-1' })).resolves.toMatchObject({ runId: 'acr-1' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(tokenProvider).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) {
      expect(new Headers((call[1] as RequestInit).headers).get('idempotency-key')).toBe('idem-1')
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual(createRequest)
    }

    await expect(client.createRun(createRequest, {})).rejects.toThrow(/idempotency key/)
  })

  it('retries retryable HTTP status codes but not policy denials', async () => {
    const accepted = {
      runId: 'acr-1', status: 'accepted', createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:00.000Z', version: 1, warnings: [],
    }
    const retryingFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ code: 'UNAVAILABLE', message: 'retry' }, 503))
      .mockResolvedValueOnce(jsonResponse(accepted))
    const retryingClient = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(retryingFetch),
      maxRequestAttempts: 2, requestRetryDelayMs: 0,
    })
    await expect(retryingClient.getRun('acr-1')).resolves.toMatchObject({ status: 'accepted' })

    const deniedFetch = vi.fn(async () => jsonResponse({ code: 'POLICY_DENIED', message: 'denied' }, 403))
    const deniedClient = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(deniedFetch),
      maxRequestAttempts: 3, requestRetryDelayMs: 0,
    })
    await expect(deniedClient.getRun('acr-1')).rejects.toMatchObject({ status: 403 })
    expect(deniedFetch).toHaveBeenCalledOnce()
  })

  it('surfaces bounded API error data without leaking the bearer token', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 'POLICY_DENIED',
      message: 'Write access is denied',
      details: { credential: 'must-not-escape' },
    }, 403))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example',
      tokenProvider: async () => 'top-secret-token',
      fetch: asFetch(fetchMock),
    })

    const error = await client.createRun(createRequest, { idempotencyKey: 'idem-1' })
      .then(() => undefined, reason => reason)

    expect(error).toBeInstanceOf(AgentCoreHttpError)
    expect(error).toMatchObject({ status: 403, code: 'POLICY_DENIED' })
    expect(String(error)).toContain('Write access is denied')
    expect(String(error)).not.toContain('top-secret-token')
    expect(String(error)).not.toContain('must-not-escape')
  })

  it('implements status, cancel, and artifact endpoints', async () => {
    const accepted = {
      runId: 'acr-1',
      status: 'accepted',
      createdAt: '2026-08-14T10:00:00.000Z',
      updatedAt: '2026-08-14T10:00:00.000Z',
      version: 1,
      warnings: [],
    }
    const cancelled = {
      ...accepted,
      status: 'cancelled',
      updatedAt: '2026-08-14T10:00:10.000Z',
      finishedAt: '2026-08-14T10:00:10.000Z',
      version: 2,
    }
    const artifacts = [{
      id: 'art-1', path: 'report.md', mediaType: 'text/markdown', sha256: 'b'.repeat(64), sizeBytes: 10, scanStatus: 'clean',
    }]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(accepted))
      .mockResolvedValueOnce(jsonResponse(cancelled))
      .mockResolvedValueOnce(jsonResponse(artifacts))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock), maxRequestAttempts: 1,
    })

    await expect(client.getRun('acr/1')).resolves.toMatchObject({ status: 'accepted' })
    await expect(client.cancel('acr/1', 'operator request')).resolves.toMatchObject({ status: 'cancelled' })
    await expect(client.artifacts('acr/1')).resolves.toEqual(artifacts)

    expect(fetchMock.mock.calls.map(call => String(call[0]))).toEqual([
      'https://agentcore.example/v1/integrations/dsh/runs/acr%2F1',
      'https://agentcore.example/v1/integrations/dsh/runs/acr%2F1/cancel',
      'https://agentcore.example/v1/integrations/dsh/runs/acr%2F1/artifacts',
    ])
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({ reason: 'operator request' })
  })

  it('rejects invalid JSON and non-SSE event responses', async () => {
    const jsonFetch = vi.fn(async () => new Response('not-json', { headers: { 'content-type': 'application/json' } }))
    const jsonClient = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(jsonFetch),
    })
    await expect(jsonClient.getRun('acr-1')).rejects.toBeInstanceOf(AgentCoreProtocolError)

    const streamFetch = vi.fn(async () => jsonResponse({ error: 'wrong transport' }))
    const streamClient = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(streamFetch), maxReconnectAttempts: 0,
    })
    const consume = async () => {
      for await (const _item of streamClient.events('acr-1')) { /* consume */ }
    }
    await expect(consume()).rejects.toBeInstanceOf(AgentCoreProtocolError)
  })

  it('recovers a transient stream connection failure', async () => {
    const completed = JSON.stringify(event({ eventId: 'evt-2', seq: 2, type: 'run.completed' }))
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(sseResponse([`id: acr-1:2\ndata: ${completed}\n\n`]))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
      maxReconnectAttempts: 1, reconnectDelayMs: 0,
    })

    const received: AgentCoreEvent[] = []
    for await (const item of client.events('acr-1', 'acr-1:1')) received.push(item)
    expect(received.map(item => item.seq)).toEqual([2])
  })

  it('fails after the configured stream recovery budget and validates cursors early', async () => {
    const fetchMock = vi.fn(async () => sseResponse([]))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
      maxReconnectAttempts: 1, reconnectDelayMs: 0,
    })
    const consumeClosed = async () => {
      for await (const _item of client.events('acr-1')) { /* consume */ }
    }
    await expect(consumeClosed()).rejects.toBeInstanceOf(AgentCoreTransportError)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const consumeBadCursor = async () => {
      for await (const _item of client.events('acr-1', 'other:5')) { /* consume */ }
    }
    await expect(consumeBadCursor()).rejects.toBeInstanceOf(AgentCoreProtocolError)
  })

  it('rejects an empty credential before sending a request', async () => {
    const fetchMock = vi.fn()
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => '  ', fetch: asFetch(fetchMock),
    })
    await expect(client.getRun('acr-1')).rejects.toThrow(/service token/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects invalid retry settings and multiline identifiers', async () => {
    expect(() => new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', maxReconnectAttempts: -1,
    })).toThrow(/maxReconnectAttempts/)
    expect(() => new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', reconnectDelayMs: Number.NaN,
    })).toThrow(/reconnectDelayMs/)
    expect(() => new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', maxRequestAttempts: 0,
    })).toThrow(/maxRequestAttempts/)
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(vi.fn()),
    })
    await expect(client.getRun('bad\nrun')).rejects.toThrow(/single-line/)
  })

  it('uses a bounded plain-text HTTP diagnostic', async () => {
    const fetchMock = vi.fn(async () => new Response('upstream\nfailed', { status: 502 }))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock), maxRequestAttempts: 1,
    })
    await expect(client.getRun('acr-1')).rejects.toThrow('upstream failed')
  })

  it('parses chunked SSE, ignores replay duplicates, and stops at a terminal event', async () => {
    const accepted = JSON.stringify(event())
    const progress = JSON.stringify(event({ eventId: 'evt-2', seq: 2, type: 'run.progress' }))
    const completed = JSON.stringify(event({ eventId: 'evt-3', seq: 3, type: 'run.completed' }))
    const fetchMock = vi.fn(async () => sseResponse([
      `id: acr-1:1\ndata: ${accepted.slice(0, 20)}`,
      `${accepted.slice(20)}\n\nid: acr-1:1\ndata: ${accepted}\n\n`,
      `id: acr-1:2\ndata: ${progress}\n\nid: acr-1:3\ndata: ${completed}\n\n`,
    ]))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example',
      tokenProvider: async () => 'token',
      fetch: asFetch(fetchMock),
      maxReconnectAttempts: 0,
    })

    const received: AgentCoreEvent[] = []
    for await (const item of client.events('acr-1')) received.push(item)

    expect(received.map(item => item.seq)).toEqual([1, 2, 3])
  })

  it('reconnects an interrupted stream with Last-Event-ID', async () => {
    const progress = JSON.stringify(event({ eventId: 'evt-5', seq: 5, type: 'run.progress' }))
    const completed = JSON.stringify(event({ eventId: 'evt-6', seq: 6, type: 'run.completed' }))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse([`id: acr-1:5\ndata: ${progress}\n\n`]))
      .mockResolvedValueOnce(sseResponse([`id: acr-1:6\ndata: ${completed}\n\n`]))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example',
      tokenProvider: async () => 'token',
      fetch: asFetch(fetchMock),
      maxReconnectAttempts: 1,
      reconnectDelayMs: 0,
    })

    const received: AgentCoreEvent[] = []
    for await (const item of client.events('acr-1', 'acr-1:4')) received.push(item)

    expect(received.map(item => item.seq)).toEqual([5, 6])
    const secondHeaders = new Headers((fetchMock.mock.calls[1]?.[1] as RequestInit).headers)
    expect(secondHeaders.get('last-event-id')).toBe('acr-1:5')
  })

  it('rejects an event belonging to a different run', async () => {
    const wrongRun = JSON.stringify(event({ runId: 'acr-other' }))
    const fetchMock = vi.fn(async () => sseResponse([`data: ${wrongRun}\n\n`]))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example',
      tokenProvider: async () => 'token',
      fetch: asFetch(fetchMock),
      maxReconnectAttempts: 0,
    })

    const consume = async () => {
      for await (const _item of client.events('acr-1')) { /* consume */ }
    }
    await expect(consume()).rejects.toBeInstanceOf(AgentCoreProtocolError)
  })
})
