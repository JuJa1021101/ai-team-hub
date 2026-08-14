/** A response or event did not satisfy the Integration API contract. */
export class AgentCoreProtocolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AgentCoreProtocolError'
  }
}

/** A non-success response returned by the AgentCore Integration API. */
export class AgentCoreHttpError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(`AgentCore request failed (${status})${code === undefined ? '' : ` [${code}]`}: ${message}`)
    this.name = 'AgentCoreHttpError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/** An authenticated request could not be sent or its stream could not recover. */
export class AgentCoreTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AgentCoreTransportError'
  }
}
