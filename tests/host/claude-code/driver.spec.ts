import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { say } from '../../../src/core/messages.ts'
import { CLAUDE_CODE } from '../../../src/core/models.ts'
import { ClaudeCodeDriver, CLAUDE_SESSION_PREFIX, TOOL_NOTE } from '../../../src/host/claude-code/driver.ts'
import { McpEndpoint } from '../../../src/host/claude-code/mcp.ts'
import type { SessionSpec, ToolSpec } from '../../../src/host/ports.ts'

const FAKE = join(import.meta.dirname, '../../fixtures/fake-claude.mjs')
let dir: string
let endpoint: McpEndpoint
let driver: ClaudeCodeDriver
let plan: Record<string, unknown>
let command: { file: string; args: string[] } | null
const done: unknown[] = []

const tools: ToolSpec[] = [
  { name: 'outpost_read', description: 'Reads', schema: z.object({}), execute: async () => ({ product: '小豆' }) },
  { name: 'outpost_done', description: 'Done', schema: z.object({ summary: z.string() }), execute: async args => { done.push(args); return { ok: true } } },
]
const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  sessionId: `${CLAUDE_SESSION_PREFIX}daily-1234abcd`, title: 'Outpost · 小豆 · daily', prompt: '你是「前哨」的产品分析师……', tools, model: { provider: CLAUDE_CODE, model: 'sonnet' }, ...over,
})
const logged = () => readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; stdin: string; lingering?: number })
const given = () => logged().filter(entry => entry.args)
/** The MCP server a round was given, read from the private file its `--mcp-config` names. */
const serverOf = (args: string[]) => (JSON.parse(readFileSync(flag(args, '--mcp-config')!, 'utf8')) as { mcpServers: { outpost: { type: string; url: string; headers: Record<string, string> } } }).mcpServers.outpost
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]
const never = () => new AbortController().signal

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outpost-claude-'))
  endpoint = new McpEndpoint()
  plan = {}
  done.length = 0
  command = { file: process.execPath, args: [FAKE] }
  driver = new ClaudeCodeDriver({
    command: () => command,
    env: () => ({ ...process.env, FAKE_CLAUDE: JSON.stringify(plan), FAKE_CLAUDE_LOG: join(dir, 'log.jsonl'), NO_PROXY: '127.0.0.1,localhost' }),
    cwd: dir, endpoint, killGraceMs: 200,
  })
})
afterEach(async () => { await driver.close(); await endpoint.close(); rmSync(dir, { recursive: true, force: true }) })

describe('a research round on Claude Code (M3.10)', () => {
  it('runs claude on the model, with only its own web tools and Outpost’s, none of the user’s settings, the prompt on stdin', async () => {
    plan = { calls: [{ name: 'outpost_read' }, { name: 'outpost_done', arguments: { summary: '提交 1 条' } }] }
    const outcome = await driver.run(spec(), never())

    expect(done).toEqual([{ summary: '提交 1 条' }]) // its tools ran, in Outpost
    expect(outcome).toEqual({ reason: 'completed', usage: { inputTokens: 3010, outputTokens: 400, cacheReadTokens: 5000, claudeUsd: 0.42 } })
    const { args, stdin } = given()[0]!
    expect(stdin).toBe('你是「前哨」的产品分析师……')
    expect(args.slice(0, 7)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--session-id'])
    expect(flag(args, '--session-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(flag(args, '--tools')).toBe('WebSearch,WebFetch')
    expect(flag(args, '--allowedTools')).toBe('WebSearch,WebFetch,mcp__outpost')
    expect(flag(args, '--setting-sources')).toBe('project')
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--disable-slash-commands']))
    expect(flag(args, '--append-system-prompt')).toContain('mcp__outpost__outpost_read')
    // The token is in a private file, not on the command line where any process could read it.
    expect(args.join(' ')).not.toMatch(/Bearer/)
    const file = flag(args, '--mcp-config')!
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(serverOf(args)).toMatchObject({ type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) })
    expect(serverOf(args).headers.Authorization).toMatch(/^Bearer [0-9a-f]{64}$/)
    await driver.release(spec().sessionId)
    expect(existsSync(file)).toBe(false)
  })

  it('tells a session what its kind needs beside the tool names, on every round (M3.12)', async () => {
    await driver.close()
    driver = new ClaudeCodeDriver({
      command: () => command, env: () => ({ ...process.env, FAKE_CLAUDE: JSON.stringify(plan), FAKE_CLAUDE_LOG: join(dir, 'log.jsonl'), NO_PROXY: '127.0.0.1,localhost' }),
      cwd: dir, endpoint, killGraceMs: 200, note: id => id.includes('daily') ? '先查全，再下结论。' : null,
    })
    await driver.run(spec(), never())
    await driver.nudge(spec().sessionId, 'go on', never())
    await driver.run(spec({ sessionId: 'claude-verify-1234abcd' }), never())
    const [first, nudged, verify] = given().map(entry => flag(entry.args, '--append-system-prompt')!)
    expect(first).toBe(`${TOOL_NOTE}\n\n先查全，再下结论。`)
    expect(nudged).toBe(first)
    expect(verify).toBe(TOOL_NOTE)
  })

  it('counts a resumed round as what it adds: Claude Code reports the session’s total so far', async () => {
    const report = (output: number, usd: number) => ({ result: { modelUsage: { 'claude-sonnet-5-5': { inputTokens: 100 * output, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: usd } }, total_cost_usd: usd } })
    plan = report(10, 0.1)
    expect((await driver.run(spec(), never())).usage).toEqual({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 0, claudeUsd: 0.1 })
    plan = report(25, 0.16)
    expect((await driver.nudge(spec().sessionId, 'go on', never())).usage).toEqual({ inputTokens: 1500, outputTokens: 15, cacheReadTokens: 0, claudeUsd: 0.06 })
  })

  it('nudges by resuming the same Claude session, its tools still there; letting go takes them away', async () => {
    plan = {}
    await driver.run(spec(), never())
    plan = { calls: [{ name: 'outpost_done', arguments: { summary: '无新动态' } }] }
    const outcome = await driver.nudge(spec().sessionId, '请继续完成任务；全部提交后调用 outpost_done。', never())
    expect(outcome.reason).toBe('completed')
    expect(done).toEqual([{ summary: '无新动态' }])
    const [first, second] = given()
    expect(flag(second!.args, '--resume')).toBe(flag(first!.args, '--session-id'))
    expect(second!.args).not.toContain('--session-id')
    expect(second!.stdin).toBe('请继续完成任务；全部提交后调用 outpost_done。')
    expect(driver.knows(spec().sessionId)).toBe(true)

    const token = serverOf(second!.args)
    await driver.release(spec().sessionId)
    expect(driver.knows(spec().sessionId)).toBe(false)
    expect((await fetch(token.url, { method: 'POST', headers: token.headers, body: '{}' })).status).toBe(401)
  })

  it('says in plain words when claude is missing, signed out, or out of its plan’s usage; never tries another model', async () => {
    command = null
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeMissing') })
    command = { file: join(dir, 'no-such-claude'), args: [] }
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeMissing') })
    command = { file: process.execPath, args: [FAKE] }

    plan = { result: null, stderr: 'Invalid API key · Please run /login\n', exit: 1 }
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeLoggedOut') })
    plan = { result: { subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1733450400' } }
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeLimit', { detail: 'Claude AI usage limit reached|1733450400' }) })
    plan = { result: { subtype: 'error_during_execution', is_error: true, result: '' }, stderr: 'API Error: 529 overloaded' }
    const overloaded = await driver.run(spec(), never())
    expect(overloaded).toMatchObject({ reason: 'error', error: say('claudeFailed', { detail: 'API Error: 529 overloaded' }) })
    expect(overloaded.usage.claudeUsd).toBe(0.42) // what it used before failing still counts
    plan = { result: null, exit: 2 }
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeFailed', { detail: 'exit 2' }) })
  })

  it('fails a round that never reached Outpost’s tools, instead of calling it a quiet day', async () => {
    plan = { noConnect: true }
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeNoTools', { detail: 'no connection' }) })
    plan = { noConnect: true, result: { subtype: 'error_max_turns', is_error: true, result: '' } }
    expect((await driver.run(spec(), never())).reason).toBe('error')
    plan = { noConnect: true, result: null, stderr: 'Not logged in · Please run /login', exit: 1 }
    expect(await driver.run(spec(), never())).toMatchObject({ error: say('claudeLoggedOut') }) // its own reason stands
  })

  it('stops a round at its start when Claude Code reports Outpost’s tools failed to connect', async () => {
    plan = { mcpStatus: 'failed', sleepMs: 0, calls: [], result: {} }
    const started = Date.now()
    expect(await driver.run(spec(), never())).toMatchObject({ reason: 'error', error: say('claudeNoTools', { detail: 'failed' }) })
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('ends the round, and stops what claude left behind, when its output stays open after it exits', async () => {
    plan = { linger: true }
    const started = Date.now()
    expect((await driver.run(spec(), never())).reason).toBe('completed')
    expect(Date.now() - started).toBeLessThan(8000)
    const left = logged().find(entry => entry.lingering)!.lingering!
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(() => process.kill(left, 0)).toThrow() // gone
  })

  it('treats running out of turns as a round that may go on (it gets the nudge)', async () => {
    plan = { result: { subtype: 'error_max_turns', is_error: true, result: '' } }
    expect((await driver.run(spec(), never())).reason).toBe('max-tokens')
  })

  it('stops claude at the time limit, quickly', async () => {
    plan = { sleepMs: 30_000 }
    const controller = new AbortController()
    const started = Date.now()
    const running = driver.run(spec(), controller.signal)
    setTimeout(() => controller.abort(), 300)
    expect((await running).reason).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
