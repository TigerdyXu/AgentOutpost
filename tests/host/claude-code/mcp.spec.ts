import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpEndpoint } from '../../../src/host/claude-code/mcp.ts'
import type { ToolSpec } from '../../../src/host/ports.ts'

const calls: unknown[] = []
const tools: ToolSpec[] = [
  { name: 'outpost_read', description: 'Reads the dossier', schema: z.object({}), execute: async () => ({ product: { name: '小豆' }, when: undefined }) },
  { name: 'outpost_done', description: 'Ends the task', schema: z.object({ summary: z.string() }), execute: async args => { calls.push(args); return { ok: true } } },
  { name: 'outpost_broken', description: 'A bug', schema: z.object({}), execute: async () => { throw new Error('boom') } },
]

let endpoint: McpEndpoint
beforeEach(() => { endpoint = new McpEndpoint(); calls.length = 0 })
afterEach(async () => { await endpoint.close() })

async function rpc(url: string, token: string, body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : null }
}

describe('Outpost’s tools over MCP, for Claude Code (M3.10)', () => {
  it('serves one session’s tools on 127.0.0.1: the handshake, the list with each tool’s JSON Schema, and calls answered as JSON text', async () => {
    const session = await endpoint.open(tools)
    expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const init = await rpc(session.url, session.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } } })
    expect(init.json).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'outpost' } } })
    expect((await rpc(session.url, session.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)

    const list = await rpc(session.url, session.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.json.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['outpost_read', 'outpost_done', 'outpost_broken'])
    expect(list.json.result.tools[1]).toMatchObject({ description: 'Ends the task', inputSchema: { type: 'object', required: ['summary'] } })

    const read = await rpc(session.url, session.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'outpost_read', arguments: {} } })
    expect(read.json.result).toEqual({ content: [{ type: 'text', text: '{"product":{"name":"小豆"}}' }], isError: false })
    await rpc(session.url, session.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'outpost_done', arguments: { summary: '无新动态' } } })
    expect(calls).toEqual([{ summary: '无新动态' }])
    expect((await rpc(session.url, session.token, { jsonrpc: '2.0', id: 5, method: 'ping' })).json).toEqual({ jsonrpc: '2.0', id: 5, result: {} })
  })

  it('answers a tool that fails as an error the agent can read, and an unknown tool or method as a protocol error', async () => {
    const session = await endpoint.open(tools)
    const broken = await rpc(session.url, session.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'outpost_broken', arguments: {} } })
    expect(broken.json.result).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true })
    expect((await rpc(session.url, session.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } })).json.error.code).toBe(-32602)
    expect((await rpc(session.url, session.token, { jsonrpc: '2.0', id: 3, method: 'resources/list' })).json.error.code).toBe(-32601)
    expect((await rpc(session.url, session.token, 'not json-rpc')).json.error.code).toBe(-32600)
  })

  it('lets in only the session’s own token, and none once the session is closed; each session sees only its tools', async () => {
    const one = await endpoint.open(tools.slice(0, 1))
    const two = await endpoint.open(tools.slice(1, 2))
    expect(one.url).toBe(two.url) // one port for every session
    expect([one.seen(), two.seen()]).toEqual([0, 0])
    expect((await rpc(one.url, 'wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
    expect((await rpc(two.url, two.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['outpost_done'])
    expect([one.seen(), two.seen()]).toEqual([0, 1]) // a wrong token counts for no session
    one.close()
    expect((await rpc(one.url, one.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
    const get = await fetch(two.url, { headers: { authorization: `Bearer ${two.token}` } })
    expect(get.status).toBe(405) // no server-sent events: every answer comes back on its own request
  })
})
