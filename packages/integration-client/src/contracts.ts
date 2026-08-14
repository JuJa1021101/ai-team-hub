import { z } from 'zod'
import { AgentCoreProtocolError } from './errors.ts'

const nonEmptyString = z.string().trim().min(1)
const identifier = z.string().trim().min(1).max(256)
const timestamp = z.string().datetime({ offset: true })
const sha256 = z.string().regex(/^[a-f0-9]{64}$/i)
const gitSha = z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/i)

/** Stable task content accepted by Integration API v1. */
export const AgentCoreTaskContentSchema = z.object({
  type: z.literal('text'),
  text: nonEmptyString.max(200_000),
}).strict()

/** Remote workspace reference; local absolute paths are intentionally absent. */
export const AgentCoreWorkspaceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({
    kind: z.literal('git'),
    repository: z.string().url().max(2_048),
    baseRef: nonEmptyString.max(512),
    baseSha: gitSha,
  }).strict(),
  z.object({
    kind: z.literal('snapshot'),
    uri: z.string().url().max(2_048),
    sha256,
  }).strict(),
])

/** Fail-closed execution policy sent with each immutable run request. */
export const AgentCorePolicySchema = z.object({
  network: z.enum(['deny', 'restricted']),
  fileWrite: z.enum(['deny', 'workspace-only']),
  command: z.enum(['deny', 'sandboxed']),
  gitPush: z.literal('deny'),
  requiresHumanFor: z.array(z.enum(['credential-use', 'external-write', 'create-pr'])).max(16),
}).strict()

/** Resource ceilings enforced by AgentCore for one run. */
export const AgentCoreBudgetSchema = z.object({
  maxWallSeconds: z.number().int().min(1).max(86_400),
  maxParallelAgents: z.number().int().min(1).max(64),
  maxInputTokens: z.number().int().min(1).max(10_000_000),
  maxOutputTokens: z.number().int().min(1).max(2_000_000),
  maxCost: z.object({
    amount: z.number().nonnegative().finite(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }).strict().optional(),
}).strict()

/** Idempotent run creation body for Integration API v1. */
export const AgentCoreCreateRunRequestSchema = z.object({
  contractVersion: z.literal('1.0'),
  externalSessionId: identifier,
  externalCallId: identifier,
  task: z.object({
    content: z.array(AgentCoreTaskContentSchema).min(1).max(64),
    expectedDeliverables: z.array(nonEmptyString.max(128)).min(1).max(32),
  }).strict(),
  workspace: AgentCoreWorkspaceSchema,
  policy: AgentCorePolicySchema,
  budget: AgentCoreBudgetSchema,
  callback: z.object({ mode: z.literal('sse') }).strict(),
  orchestrationDepth: z.number().int().min(1).max(8).optional(),
}).strict()

export type AgentCoreCreateRunRequest = z.input<typeof AgentCoreCreateRunRequestSchema>
export type AgentCoreWorkspace = z.infer<typeof AgentCoreWorkspaceSchema>

/** Integration run states. */
export const AgentCoreRunStatusSchema = z.enum([
  'accepted',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
])
export type AgentCoreRunStatus = z.infer<typeof AgentCoreRunStatusSchema>
export type AgentCoreTerminalStatus = Extract<AgentCoreRunStatus, 'completed' | 'failed' | 'cancelled'>

/** Aggregated usage safe to persist in the DSH session projection. */
export const AgentCoreUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  estimatedCost: z.number().nonnegative().finite().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
}).strict().refine(value => (value.estimatedCost === undefined) === (value.currency === undefined), {
  message: 'estimatedCost and currency must be supplied together',
})
export type AgentCoreUsage = z.infer<typeof AgentCoreUsageSchema>

/** Point-in-time run state returned by create, status, and cancel operations. */
export const AgentCoreRunSnapshotSchema = z.object({
  runId: identifier,
  status: AgentCoreRunStatusSchema,
  summary: z.string().max(500_000).optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
  finishedAt: timestamp.optional(),
  version: z.number().int().nonnegative(),
  warnings: z.array(z.string().max(2_048)).max(100).default([]),
  usage: AgentCoreUsageSchema.optional(),
  failure: z.object({
    code: identifier,
    message: z.string().max(8_192),
    retryable: z.boolean(),
  }).strict().optional(),
}).strict().superRefine((value, context) => {
  const terminal = value.status === 'completed' || value.status === 'failed' || value.status === 'cancelled'
  if (terminal && value.finishedAt === undefined) {
    context.addIssue({ code: 'custom', path: ['finishedAt'], message: 'terminal runs require finishedAt' })
  }
})
export type AgentCoreRunSnapshot = z.infer<typeof AgentCoreRunSnapshotSchema>

/** Immutable output produced by a run. */
export const AgentCoreArtifactSchema = z.object({
  id: identifier,
  path: nonEmptyString.max(1_024),
  mediaType: nonEmptyString.max(256),
  sha256,
  sizeBytes: z.number().int().nonnegative(),
  scanStatus: z.enum(['pending', 'clean', 'blocked']),
}).strict()
export type AgentCoreArtifact = z.infer<typeof AgentCoreArtifactSchema>

/** Human decision requested by a governed AgentCore run. */
export const AgentCoreInteractionSchema = z.object({
  id: identifier,
  runId: identifier,
  kind: z.enum(['question', 'plan-review', 'team-start', 'tool-approval']),
  status: z.enum(['pending', 'resolved', 'expired']),
  title: nonEmptyString.max(256),
  prompt: nonEmptyString.max(8_192),
  detail: z.string().max(100_000).optional(),
  risk: z.string().max(8_192).optional(),
  target: z.object({
    operation: nonEmptyString.max(256),
    resource: z.string().max(2_048).optional(),
  }).strict().optional(),
  options: z.array(z.object({
    id: identifier,
    label: nonEmptyString.max(256),
    decision: z.enum(['approve', 'reject', 'answer']),
    requiresText: z.boolean().optional(),
  }).strict()).min(1).max(32),
  expiresAt: timestamp.optional(),
}).strict().superRefine((value, context) => {
  const ids = new Set<string>()
  for (const [index, option] of value.options.entries()) {
    if (ids.has(option.id)) {
      context.addIssue({ code: 'custom', path: ['options', index, 'id'], message: 'option ids must be unique' })
    }
    ids.add(option.id)
  }
})
export type AgentCoreInteraction = z.infer<typeof AgentCoreInteractionSchema>

/** Exact server-owned option selected to settle an interaction. */
export const AgentCoreInteractionResolutionSchema = z.object({
  optionId: identifier,
  answer: z.string().max(4_000).optional(),
}).strict()
export type AgentCoreInteractionResolution = z.infer<typeof AgentCoreInteractionResolutionSchema>

/** Short-lived signed download capability for one immutable artifact. */
export const AgentCoreArtifactDownloadTokenSchema = z.object({
  artifactId: identifier,
  downloadUrl: z.string().url().max(8_192),
  expiresAt: timestamp,
  sha256,
  sizeBytes: z.number().int().nonnegative(),
}).strict()
export type AgentCoreArtifactDownloadToken = z.infer<typeof AgentCoreArtifactDownloadTokenSchema>

/** In-memory artifact whose wire bytes have passed all integrity checks. */
export interface AgentCoreVerifiedArtifact {
  readonly artifact: AgentCoreArtifact
  readonly bytes: Uint8Array
}

/** Durable Integration API event. Unknown names remain parseable for forward compatibility. */
export const AgentCoreEventSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: identifier,
  runId: identifier,
  seq: z.number().int().nonnegative(),
  type: identifier,
  occurredAt: timestamp,
  payload: z.record(z.string(), z.unknown()),
}).strict()
export type AgentCoreEvent = z.infer<typeof AgentCoreEventSchema>

/** Stable terminal event names. */
export const TERMINAL_EVENT_TYPES = new Set(['run.completed', 'run.failed', 'run.cancelled'])

/** Canonical tool and subagent result returned to DSH. */
export interface AgentCoreRunResult {
  readonly runId: string
  readonly status: AgentCoreTerminalStatus
  readonly summary?: string
  readonly artifacts: AgentCoreArtifact[]
  readonly usage?: AgentCoreUsage
  readonly warnings: string[]
  readonly failure?: { readonly code: string; readonly message: string; readonly retryable: boolean }
}

function parseWire<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new AgentCoreProtocolError(`Invalid AgentCore ${label}: ${z.prettifyError(parsed.error)}`)
  }
  return parsed.data
}

/** Validate a run snapshot received across the HTTP boundary. */
export function parseRunSnapshot(value: unknown): AgentCoreRunSnapshot {
  return parseWire(AgentCoreRunSnapshotSchema, value, 'run snapshot')
}

/** Validate a durable event received across the SSE boundary. */
export function parseEvent(value: unknown): AgentCoreEvent {
  return parseWire(AgentCoreEventSchema, value, 'event')
}

/** Validate an artifact list received across the HTTP boundary. */
export function parseArtifacts(value: unknown): AgentCoreArtifact[] {
  return parseWire(z.array(AgentCoreArtifactSchema).max(10_000), value, 'artifact list')
}

/** Validate one interaction received across the HTTP or event boundary. */
export function parseInteraction(value: unknown): AgentCoreInteraction {
  return parseWire(AgentCoreInteractionSchema, value, 'interaction')
}

/** Validate an interaction list received across the HTTP boundary. */
export function parseInteractions(value: unknown): AgentCoreInteraction[] {
  return parseWire(z.array(AgentCoreInteractionSchema).max(1_000), value, 'interaction list')
}

/** Validate a short-lived artifact download capability. */
export function parseArtifactDownloadToken(value: unknown): AgentCoreArtifactDownloadToken {
  return parseWire(AgentCoreArtifactDownloadTokenSchema, value, 'artifact download token')
}
