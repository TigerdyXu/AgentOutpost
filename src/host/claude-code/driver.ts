/**
 * Outpost's research sessions on Claude Code (M3.10): each round runs the user's own `claude -p`, on the model chosen, with
 * Claude's own web search and page reader and Outpost's tools (served over MCP on 127.0.0.1, `McpEndpoint`), and none of
 * the user's Claude Code settings, plugins or skills. A nudge resumes the same Claude session. What it used is read from
 * its final `result` event: tokens of every model it called (the small one that reads pages too), and what that would cost
 * at API prices (`Usage.claudeUsd`; the plan pays). A failure is the run's failure, in plain words: no other model stands in.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { say } from '../../core/messages.ts'
import type { Usage } from '../../core/types.ts'
import type { SessionOutcome, SessionSpec } from '../ports.ts'
import type { McpEndpoint, McpSession } from './mcp.ts'

export { CLAUDE_SESSION_PREFIX } from '../../core/models.ts'
/** Claude's own tools a session may use: search and reading pages; nothing that touches the machine. */
const OWN_TOOLS = 'WebSearch,WebFetch'
/** The MCP server Outpost's tools come from; allowing it allows all of them. */
const SERVER = 'outpost'
/** Outpost's prompts name the tools as DSH does; this says what they are called here. */
export const TOOL_NOTE = [
  '本会话在 Claude Code 里运行。提示里说的 web_search 就是 WebSearch，web_fetch 就是 WebFetch；',
  '前哨的工具在这里名字前面带 mcp__outpost__，比如 outpost_read 是 mcp__outpost__outpost_read，outpost_done 是 mcp__outpost__outpost_done。',
  '没有浏览器工具。结果只通过前哨的工具提交，不要在对话里写报告。',
].join('')
/** How much of claude's error output is kept to explain a failure. */
const STDERR_KEPT = 4000

/** How to start `claude`: the program and the arguments before Outpost's (a fake script's path, in tests); null when not found. */
export type ClaudeCommand = { file: string; args: string[] } | null

export interface ClaudeCodeOptions {
  command: () => ClaudeCommand
  /** The environment it runs in (`claudeEnv`). */
  env: () => NodeJS.ProcessEnv
  /** Where it runs: Outpost's workspace, which has no Claude Code settings of its own. */
  cwd: string
  endpoint: McpEndpoint
  /** How long a stopped `claude` gets to end before it is killed outright. */
  killGraceMs?: number
  log?: (message: string) => void
}

/** What `claude` printed and how it ended. */
export interface Ended { result: Record<string, unknown> | null; stderr: string; code: number | null; missing: boolean; aborted: boolean }

const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0

/**
 * The tokens a `result` event reports, every model together (`modelUsage`; else its `usage`), counted as Outpost counts
 * DSH's: input written to the cache is input; and its API-price cost.
 */
export function usageOf(result: Record<string, unknown> | null): Usage {
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
  if (!result) return usage
  const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.values(result.modelUsage as Record<string, Record<string, unknown>>) : []
  if (models.length) {
    for (const m of models) {
      usage.inputTokens += num(m.inputTokens) + num(m.cacheCreationInputTokens)
      usage.outputTokens += num(m.outputTokens)
      usage.cacheReadTokens += num(m.cacheReadInputTokens)
    }
  } else if (result.usage && typeof result.usage === 'object') {
    const u = result.usage as Record<string, unknown>
    usage.inputTokens = num(u.input_tokens) + num(u.cache_creation_input_tokens)
    usage.outputTokens = num(u.output_tokens)
    usage.cacheReadTokens = num(u.cache_read_input_tokens)
  }
  const usd = num(result.total_cost_usd)
  if (usd) usage.claudeUsd = Math.round(usd * 1e6) / 1e6
  return usage
}

const LOGGED_OUT = /not logged in|please run \/login|invalid api key|oauth token (has )?expired|authentication_error|unauthorized|\b401\b/i
const LIMIT = /usage limit|limit reached|hit your limit|out of (extra )?usage|weekly limit|session limit/i

/** A failure of `claude`, in the words Outpost shows: signed out, out of the plan's usage, or what it said. */
export function failureOf(detail: string): string {
  const text = detail.trim() || 'Claude Code'
  if (LOGGED_OUT.test(text)) return say('claudeLoggedOut')
  if (LIMIT.test(text)) return say('claudeLimit', { detail: text.slice(0, 200) })
  return say('claudeFailed', { detail: text.slice(0, 300) })
}

/** How a round ended, from what `claude` printed and how it exited. */
export function outcomeOf(ended: Ended): SessionOutcome {
  const usage = usageOf(ended.result)
  if (ended.aborted) return { reason: 'timeout', usage }
  if (ended.missing) return { reason: 'error', usage, error: say('claudeMissing') }
  const result = ended.result
  if (result) {
    if (result.subtype === 'error_max_turns') return { reason: 'max-tokens', usage }
    if (result.is_error !== true && result.subtype === 'success') return { reason: 'completed', usage }
    const said = typeof result.result === 'string' ? result.result : ''
    return { reason: 'error', usage, error: failureOf(said || ended.stderr || String(result.subtype ?? '')) }
  }
  return { reason: 'error', usage, error: failureOf(ended.stderr || `exit ${ended.code ?? '?'}`) }
}

/** Where and how one run of `claude` goes. */
export interface RunOptions {
  env: NodeJS.ProcessEnv
  cwd: string
  signal: AbortSignal
  killGraceMs?: number | undefined
  /** Called with its `system`/`init` event. */
  onInit?: ((event: Record<string, unknown>) => void) | undefined
}

/**
 * Runs `claude` (`command`; null: not found) once with `args`, `input` on its stdin, until it exits or `signal` aborts (then
 * it is stopped: SIGTERM, and SIGKILL after `killGraceMs`). Never rejects: how it ended is in the answer.
 */
export function runClaude(command: ClaudeCommand, args: string[], input: string, options: RunOptions): Promise<Ended> {
  const { signal } = options
  if (!command) return Promise.resolve({ result: null, stderr: '', code: null, missing: true, aborted: false })
  return new Promise<Ended>(resolve => {
    const ended: Ended = { result: null, stderr: '', code: null, missing: false, aborted: false }
    if (signal.aborted) { resolve({ ...ended, aborted: true }); return }
    const child = spawn(command.file, [...command.args, ...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let killer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      ended.aborted = true
      child.kill('SIGTERM')
      killer = setTimeout(() => { child.kill('SIGKILL') }, options.killGraceMs ?? 5000)
      killer.unref()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') ended.missing = true
      else ended.stderr += `${error.message}\n`
    })
    createInterface({ input: child.stdout }).on('line', line => {
      let event: unknown
      try { event = JSON.parse(line) } catch { return }
      if (!event || typeof event !== 'object') return
      const e = event as Record<string, unknown>
      if (e.type === 'result') ended.result = e
      else if (e.type === 'system' && e.subtype === 'init') options.onInit?.(e)
    })
    child.stderr.on('data', (chunk: Buffer) => { ended.stderr = (ended.stderr + chunk.toString('utf8')).slice(-STDERR_KEPT) })
    child.stdin.on('error', () => { /* claude ended before reading it all: its exit says why */ })
    child.stdin.end(input)
    child.on('close', code => {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(killer)
      ended.code = code
      ended.stderr = ended.stderr.trim()
      resolve(ended)
    })
  })
}

/** One live session: its Claude session id, its model, and its tools on the endpoint. */
interface Live { uuid: string; model: string; tools: McpSession }

export class ClaudeCodeDriver {
  private readonly options: ClaudeCodeOptions
  private readonly live = new Map<string, Live>()

  constructor(options: ClaudeCodeOptions) {
    this.options = options
  }

  /** Whether `sessionId` is a session this driver runs now. */
  knows(sessionId: string): boolean {
    return this.live.has(sessionId)
  }

  async run(spec: SessionSpec, signal: AbortSignal): Promise<SessionOutcome> {
    await this.release(spec.sessionId) // a session run again starts anew
    const tools = await this.options.endpoint.open(spec.tools)
    const live: Live = { uuid: randomUUID(), model: spec.model?.model ?? 'sonnet', tools }
    this.live.set(spec.sessionId, live)
    return this.round(live, ['--session-id', live.uuid], spec.prompt, signal)
  }

  async nudge(sessionId: string, text: string, signal: AbortSignal): Promise<SessionOutcome> {
    const live = this.live.get(sessionId)
    if (!live) return { reason: 'error', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }, error: say('claudeFailed', { detail: `no session ${sessionId}` }) }
    return this.round(live, ['--resume', live.uuid], text, signal)
  }

  /** Takes the session's tools away; Claude keeps its transcript (in the user's Claude Code history, under Outpost's workspace). */
  async release(sessionId: string): Promise<void> {
    this.live.get(sessionId)?.tools.close()
    this.live.delete(sessionId)
  }

  async close(): Promise<void> {
    for (const id of [...this.live.keys()]) await this.release(id)
  }

  /** The arguments of one round: print mode, the model, the session, the tools, and none of the user's own Claude Code setup. */
  private args(live: Live, session: string[]): string[] {
    const mcp = { mcpServers: { [SERVER]: { type: 'http', url: live.tools.url, headers: { Authorization: `Bearer ${live.tools.token}` } } } }
    return [
      '-p', '--output-format', 'stream-json', '--verbose', '--model', live.model, ...session,
      '--mcp-config', JSON.stringify(mcp), '--strict-mcp-config',
      '--tools', OWN_TOOLS, '--allowedTools', `${OWN_TOOLS},mcp__${SERVER}`,
      '--setting-sources', 'project', '--disable-slash-commands',
      '--append-system-prompt', TOOL_NOTE,
    ]
  }

  private round(live: Live, session: string[], input: string, signal: AbortSignal): Promise<SessionOutcome> {
    const { command, env, cwd, killGraceMs } = this.options
    return runClaude(command(), this.args(live, session), input, { env: env(), cwd, signal, killGraceMs, onInit: event => { this.checkInit(event) } }).then(outcomeOf)
  }

  /** Logs it when Outpost's tools did not connect: the session will not be able to hand anything in. */
  private checkInit(event: Record<string, unknown>): void {
    const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers as { name?: unknown; status?: unknown }[] : []
    const ours = servers.find(server => server.name === SERVER)
    if (!ours || ours.status !== 'connected') this.options.log?.(`Claude Code did not connect to Outpost's tools: ${JSON.stringify(ours ?? null)}`)
  }
}
