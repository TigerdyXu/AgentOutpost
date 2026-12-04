import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { say } from '../../../src/core/messages.ts'
import { CLAUDE_CODE } from '../../../src/core/models.ts'
import { ClaudeCodeDriver, CLAUDE_SESSION_PREFIX } from '../../../src/host/claude-code/driver.ts'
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
const given = () => readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; stdin: string })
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
    const config = JSON.parse(flag(args, '--mcp-config')!) as { mcpServers: { outpost: { type: string; url: string; headers: Record<string, string> } } }
    expect(config.mcpServers.outpost).toMatchObject({ type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) })
    expect(config.mcpServers.outpost.headers.Authorization).toMatch(/^Bearer [0-9a-f]{64}$/)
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

    await driver.release(spec().sessionId)
    expect(driver.knows(spec().sessionId)).toBe(false)
    const token = (JSON.parse(flag(second!.args, '--mcp-config')!) as { mcpServers: { outpost: { url: string; headers: Record<string, string> } } }).mcpServers.outpost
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
