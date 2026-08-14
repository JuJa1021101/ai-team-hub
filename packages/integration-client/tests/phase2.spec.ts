import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  AgentCoreClient,
  AgentCoreHttpError,
  AgentCoreProtocolError,
  parseInteraction,
  parseInteractions,
  type AgentCoreArtifact,
  type AgentCoreInteraction,
} from '../src/index.ts'

const future = '2099-08-14T10:00:00.000Z'

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function asFetch(mock: ReturnType<typeof vi.fn>): typeof fetch {
  return mock as unknown as typeof fetch
}

function interaction(overrides: Partial<AgentCoreInteraction> = {}): AgentCoreInteraction {
  return {
    id: 'int-1',
    runId: 'acr-1',
    kind: 'tool-approval',
    status: 'pending',
    title: 'Allow test execution',
    prompt: 'AgentCore requests a sandboxed command.',
    detail: 'pnpm test',
    risk: 'Executes repository-defined test scripts.',
    target: { operation: 'command.execute', resource: 'pnpm test' },
    options: [
      { id: 'approve-once', label: 'Allow once', decision: 'approve' },
      { id: 'reject', label: 'Reject', decision: 'reject' },
    ],
    expiresAt: future,
    ...overrides,
  }
}

function artifact(overrides: Partial<AgentCoreArtifact> = {}): AgentCoreArtifact {
  const bytes = new TextEncoder().encode('verified patch')
  return {
    id: 'art-1',
    path: 'patches/change.patch',
    mediaType: 'text/x-diff',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.byteLength,
    scanStatus: 'clean',
    ...overrides,
  }
}

describe('Phase 2 interaction contracts', () => {
  it('validates complete interactions and rejects unknown kinds or duplicate option ids', () => {
    expect(parseInteraction(interaction()).kind).toBe('tool-approval')
    expect(parseInteractions([interaction({ kind: 'plan-review' })])).toHaveLength(1)
    expect(() => parseInteraction({ ...interaction(), kind: 'model-decides' })).toThrow(AgentCoreProtocolError)
    expect(() => parseInteraction({
      ...interaction(),
      options: [
        { id: 'same', label: 'Yes', decision: 'approve' },
        { id: 'same', label: 'No', decision: 'reject' },
      ],
    })).toThrow(AgentCoreProtocolError)
  })

  it('requires pending interactions to expose at least one server-owned option', () => {
    expect(() => parseInteraction(interaction({ options: [] }))).toThrow(AgentCoreProtocolError)
  })
})

describe('Phase 2 interaction client', () => {
  it('lists and resolves an interaction using an idempotent exact-option decision', async () => {
    const resolved = interaction({ status: 'resolved' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse([interaction()]))
      .mockResolvedValueOnce(jsonResponse(resolved))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example',
      tokenProvider: async () => 'service-token',
      fetch: asFetch(fetchMock),
    })

    await expect(client.listInteractions('acr/1')).resolves.toHaveLength(1)
    await expect(client.resolveInteraction('acr/1', 'int/1', {
      optionId: 'approve-once',
    }, {
      idempotencyKey: 'acr-1:int-1',
      correlationId: 'session/call',
    })).resolves.toMatchObject({ status: 'resolved' })

    expect(fetchMock.mock.calls.map(call => String(call[0]))).toEqual([
      'https://agentcore.example/v1/integrations/dsh/runs/acr%2F1/interactions',
      'https://agentcore.example/v1/integrations/dsh/runs/acr%2F1/interactions/int%2F1/resolve',
    ])
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({ optionId: 'approve-once' })
    expect(new Headers(init.headers).get('idempotency-key')).toBe('acr-1:int-1')
  })

  it('requires idempotency and preserves an expired-interaction HTTP failure', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 'INTERACTION_EXPIRED', message: 'The interaction expired',
    }, 410))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
    })

    await expect(client.resolveInteraction('acr-1', 'int-1', { optionId: 'reject' }, {}))
      .rejects.toThrow(/idempotency key/)
    await expect(client.resolveInteraction('acr-1', 'int-1', { optionId: 'reject' }, {
      idempotencyKey: 'resolve-1',
    })).rejects.toMatchObject<Partial<AgentCoreHttpError>>({ status: 410, code: 'INTERACTION_EXPIRED' })
  })
})

describe('verified artifact download', () => {
  it('rejects unclean artifacts and unsafe relative paths before network access', async () => {
    const fetchMock = vi.fn()
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
    })
    const token = {
      artifactId: 'art-1', downloadUrl: 'https://objects.example/art-1?signature=short-lived', expiresAt: future,
      sha256: artifact().sha256, sizeBytes: artifact().sizeBytes,
    }

    for (const scanStatus of ['pending', 'blocked'] as const) {
      await expect(client.downloadArtifact(token, artifact({ scanStatus }))).rejects.toThrow(/scan-clean/)
    }
    for (const path of ['../secret', '/etc/passwd', 'C:\\secret.txt', 'patches\\change.patch', 'a/../b', 'bad\0name']) {
      await expect(client.downloadArtifact(token, artifact({ path }))).rejects.toThrow(/safe relative path/)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('creates a short-lived token and downloads a clean artifact without forwarding service credentials', async () => {
    const bytes = new TextEncoder().encode('verified patch')
    const expected = artifact()
    const token = {
      artifactId: expected.id,
      downloadUrl: 'https://objects.example/download/art-1?signature=short-lived',
      expiresAt: future,
      sha256: expected.sha256,
      sizeBytes: expected.sizeBytes,
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(token, 201))
      .mockResolvedValueOnce(new Response(bytes, {
        headers: { 'content-type': expected.mediaType, 'content-length': String(bytes.byteLength) },
      }))
    const tokenProvider = vi.fn(async () => 'service-token')
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider, fetch: asFetch(fetchMock),
    })

    const issued = await client.createArtifactDownloadToken('acr-1', 'art-1')
    await expect(client.downloadArtifact(issued, expected)).resolves.toMatchObject({
      artifact: expected,
      bytes,
    })
    expect(tokenProvider).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://agentcore.example/v1/integrations/dsh/runs/acr-1/artifacts/art-1/download-token',
    )
    const downloadHeaders = new Headers((fetchMock.mock.calls[1]?.[1] as RequestInit).headers)
    expect(downloadHeaders.has('authorization')).toBe(false)
  })

  it('enforces byte limits while streaming and rejects size or SHA-256 mismatches', async () => {
    const expected = artifact()
    const baseToken = {
      artifactId: expected.id, downloadUrl: 'https://objects.example/art-1', expiresAt: future,
      sha256: expected.sha256, sizeBytes: expected.sizeBytes,
    }
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8))
        controller.enqueue(new Uint8Array(8))
        controller.close()
      },
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(oversizedStream))
      .mockResolvedValueOnce(new Response('too short'))
      .mockResolvedValueOnce(new Response('verified patcx'))
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
      maxArtifactBytes: 64,
    })

    await expect(client.downloadArtifact(
      { ...baseToken, sizeBytes: 12, sha256: 'a'.repeat(64) },
      artifact({ sizeBytes: 12, sha256: 'a'.repeat(64) }),
      { maxBytes: 12 },
    )).rejects.toThrow(/size limit/)
    await expect(client.downloadArtifact(baseToken, expected)).rejects.toThrow(/size mismatch/)
    await expect(client.downloadArtifact(baseToken, expected)).rejects.toThrow(/SHA-256 mismatch/)
  })

  it('rejects expired or contract-mismatched download tokens', async () => {
    const fetchMock = vi.fn()
    const client = new AgentCoreClient({
      baseUrl: 'https://agentcore.example', tokenProvider: async () => 'token', fetch: asFetch(fetchMock),
    })
    const expected = artifact()
    const token = {
      artifactId: expected.id, downloadUrl: 'https://objects.example/art-1', expiresAt: '2020-01-01T00:00:00.000Z',
      sha256: expected.sha256, sizeBytes: expected.sizeBytes,
    }
    await expect(client.downloadArtifact(token, expected)).rejects.toThrow(/expired/)
    await expect(client.downloadArtifact({ ...token, expiresAt: future, artifactId: 'other' }, expected))
      .rejects.toThrow(/does not match/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
