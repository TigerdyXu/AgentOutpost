/**
 * Outpost's tools for Claude Code (M3.10), over MCP's Streamable HTTP transport, on one port of 127.0.0.1. Each research
 * session gets its own random token, and with it only its own tools: `claude` is given the URL and the token in its MCP
 * configuration, and calls the tools as the DSH sessions do (the same `ToolSpec`s, so the same checks of what it hands in).
 * Answers are plain JSON on each request; no server-sent events, no MCP session state.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ToolSpec } from '../ports.ts'
import { jsonObject, toolParameters } from '../tool-json.ts'

/** The protocol versions Outpost speaks; it answers the client's own when it is one of these, else the newest. */
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
/** A request body larger than this is refused: tool arguments are small. */
const MAX_BODY = 4 * 1024 * 1024

/** One session's tools on the endpoint: where `claude` reaches them, with which token, and how to take them away. */
export interface McpSession {
  url: string
  token: string
  /** How many requests have come with its token so far: none after a round means `claude` never reached the tools. */
  seen(): number
  close(): void
}

interface Rpc { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }

const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)

export class McpEndpoint {
  private server: Server | null = null
  private listening: Promise<number> | null = null
  /** Each open session's tools, and how many requests came for them, by its token. */
  private readonly sessions = new Map<string, { tools: ToolSpec[]; seen: number }>()

  /** Serves `tools` to whoever holds the returned token, until `close`; starts the server on first use. */
  async open(tools: ToolSpec[]): Promise<McpSession> {
    const port = await this.listen()
    const token = randomBytes(32).toString('hex')
    const session = { tools, seen: 0 }
    this.sessions.set(token, session)
    return { url: `http://127.0.0.1:${port}/mcp`, token, seen: () => session.seen, close: () => { this.sessions.delete(token) } }
  }

  /** Stops serving: every session ends, the port closes. */
  async close(): Promise<void> {
    this.sessions.clear()
    const server = this.server
    this.server = null
    this.listening = null
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => { void this.handle(req, res) })
      this.server = server
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
    })
    return this.listening
  }

  /** The tools of the session whose token `req` carries, or undefined. */
  private toolsOf(req: IncomingMessage): ToolSpec[] | undefined {
    const given = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    if (!given) return undefined
    const offered = Buffer.from(given)
    for (const [token, session] of this.sessions) {
      const known = Buffer.from(token)
      if (known.length === offered.length && timingSafeEqual(known, offered)) { session.seen++; return session.tools }
    }
    return undefined
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    try {
      if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== '/mcp') return send(404)
      const tools = this.toolsOf(req)
      if (!tools) return send(401)
      if (req.method !== 'POST') return send(405)
      let size = 0
      const chunks: Buffer[] = []
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > MAX_BODY) return send(413)
        chunks.push(chunk)
      }
      let body: unknown
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return send(400, failure(null, -32700, 'Parse error')) }
      if (Array.isArray(body)) {
        const answers = (await Promise.all(body.map(message => this.answer(message as Rpc, tools)))).filter(answer => answer !== null)
        return answers.length ? send(200, answers) : send(202)
      }
      const answer = await this.answer(body as Rpc, tools)
      return answer === null ? send(202) : send(200, answer)
    } catch (error) {
      if (!res.headersSent) send(500, failure(null, -32603, messageOf(error)))
    }
  }

  /** The answer to one JSON-RPC message, or null for a notification (or a response) that needs none. */
  private async answer(message: Rpc, tools: ToolSpec[]): Promise<unknown> {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || (typeof message.method !== 'string' && message.id === undefined)) {
      return failure(null, -32600, 'Invalid Request')
    }
    if (typeof message.method !== 'string' || message.id === undefined) return null // a notification, or a client's response
    const { id } = message
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    switch (message.method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'outpost', version: '1' } })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: toolParameters(tool.schema) })) })
      case 'tools/call': {
        const tool = tools.find(item => item.name === params.name)
        if (!tool) return failure(id, -32602, `Unknown tool: ${String(params.name)}`)
        try {
          const value = await tool.execute((params.arguments ?? {}) as never)
          return ok({ content: [{ type: 'text', text: JSON.stringify(jsonObject(value)) }], isError: false })
        } catch (error) {
          return ok({ content: [{ type: 'text', text: messageOf(error) }], isError: true })
        }
      }
      default:
        return failure(id, -32601, `Method not found: ${message.method}`)
    }
  }
}
