// A stand-in for `claude -p --output-format stream-json` (M3.10 tests). What it does comes from FAKE_CLAUDE (JSON):
//   calls:  [{ name, arguments }] tools to call over the MCP server in --mcp-config, in order
//   result: the final `result` event (merged over a success); null for none
//   stderr, exit, sleepMs: what it writes to stderr, its exit code, and how long it waits before answering
//   mcpStatus: the status its init event gives Outpost's server (default connected); noConnect: never reach the server
//   linger: leave a process behind holding its output, and exit (its pid goes to the log as { lingering })
// It appends what it was given (its arguments and stdin) as one JSON line to FAKE_CLAUDE_LOG.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const plan = JSON.parse(process.env.FAKE_CLAUDE ?? '{}')
const args = process.argv.slice(2)
let stdin = ''
for await (const chunk of process.stdin) stdin += chunk
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, stdin }) + '\n')
const out = event => process.stdout.write(JSON.stringify(event) + '\n')
const value = flag => args[args.indexOf(flag) + 1]

if (plan.sleepMs) await new Promise(resolve => setTimeout(resolve, plan.sleepMs))
const given = args.includes('--mcp-config') ? value('--mcp-config') : null
const config = given === null ? null : JSON.parse(given.trim().startsWith('{') ? given : readFileSync(given, 'utf8'))
const server = config?.mcpServers?.outpost
out({ type: 'system', subtype: 'init', session_id: value('--session-id') ?? value('--resume'), mcp_servers: server ? [{ name: 'outpost', status: plan.mcpStatus ?? 'connected' }] : [] })
let id = 0
const rpc = async (method, params) => {
  const response = await fetch(server.url, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
  return response.json()
}
// Like Claude Code, it connects to the MCP servers it is given as it starts, whether it calls them or not.
if (server && !plan.noConnect) {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } })
  for (const call of plan.calls ?? []) {
    const answer = await rpc('tools/call', { name: call.name, arguments: call.arguments ?? {} })
    out({ type: 'user', message: { content: [{ type: 'tool_result', content: answer.result?.content ?? answer.error }] } })
  }
}
if (plan.stderr) process.stderr.write(plan.stderr)
if (plan.linger) {
  const left = spawn('/bin/sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] })
  appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ lingering: left.pid }) + '\n')
}
if (plan.result !== null) {
  out({
    type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 3, session_id: value('--session-id') ?? value('--resume'),
    usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 300 },
    modelUsage: {
      'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 300, cacheReadInputTokens: 5000, cacheCreationInputTokens: 1000, webSearchRequests: 0, costUSD: 0.3 },
      'claude-haiku-5-5': { inputTokens: 2000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 2, costUSD: 0.12 },
    },
    total_cost_usd: 0.42,
    ...plan.result,
  })
}
process.exit(plan.exit ?? 0)
