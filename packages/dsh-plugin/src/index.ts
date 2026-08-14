import z from '@deepseek-ai/schemastery'
import { AgentCoreClient, AgentCoreGateway } from '@ai-team-hub/integration-client'
import { AgentCoreSubagentProvider } from './provider.ts'
import { createAgentCoreTools } from './tools.ts'
import { createAgentCoreInteractionBridge } from './interaction-bridge.ts'
import type { DshContext } from './types.ts'

export { AgentCoreSubagentProvider, readOnlyRequest } from './provider.ts'
export { createAgentCoreTools } from './tools.ts'
export { AgentCoreInteractionBridge, createAgentCoreInteractionBridge } from './interaction-bridge.ts'
export type * from './types.ts'

export const name = 'ai-team-hub-agentcore'
export const inject = ['credentials', 'subagents', 'tools']

/** Deployment configuration; it contains a credential reference, never a secret. */
export interface Config {
  endpoint: string
  credentialRef: string
  providerName: string
  maxReconnectAttempts: number
  reconnectDelayMs: number
  maxRequestAttempts?: number
  requestRetryDelayMs?: number
  allowInsecureHttp?: boolean
}

export const Config: z<Config> = z.object({
  endpoint: z.string().required(),
  credentialRef: z.string().pattern(/^[A-Za-z_][A-Za-z0-9_]*$/).required(),
  providerName: z.string().default('agentcore'),
  maxReconnectAttempts: z.number().step(1).min(0).default(3),
  reconnectDelayMs: z.number().min(0).default(500),
  maxRequestAttempts: z.number().step(1).min(1).default(3),
  requestRetryDelayMs: z.number().min(0).default(250),
  allowInsecureHttp: z.boolean().default(false),
})

/** Register the remote provider and model-facing tool family in DSH. */
export function apply(ctx: DshContext, config: Config): void {
  const client = new AgentCoreClient({
    baseUrl: config.endpoint,
    tokenProvider: async () => {
      const resolved = await ctx.credentials.resolve(config.credentialRef)
      if (resolved === undefined) throw new Error(`AgentCore credential reference "${config.credentialRef}" is not configured`)
      return resolved.value
    },
    maxReconnectAttempts: config.maxReconnectAttempts,
    reconnectDelayMs: config.reconnectDelayMs,
    ...(config.maxRequestAttempts === undefined ? {} : { maxRequestAttempts: config.maxRequestAttempts }),
    ...(config.requestRetryDelayMs === undefined ? {} : { requestRetryDelayMs: config.requestRetryDelayMs }),
    allowInsecureHttp: config.allowInsecureHttp ?? false,
  })
  const gateway = new AgentCoreGateway(client)
  const bridge = createAgentCoreInteractionBridge(ctx)
  ctx.subagents.registerProvider(new AgentCoreSubagentProvider(config.providerName, gateway))
  for (const tool of createAgentCoreTools(gateway, bridge)) ctx.tools.register(tool)
}
