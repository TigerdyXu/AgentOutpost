import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { say } from '../../../src/core/messages.ts'
import { ClaudeCodeModelClient } from '../../../src/host/claude-code/model.ts'

const FAKE = join(import.meta.dirname, '../../fixtures/fake-claude.mjs')
let dir: string
let plan: Record<string, unknown>
let client: ClaudeCodeModelClient
const never = () => new AbortController().signal

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outpost-claude-model-'))
  plan = {}
  client = new ClaudeCodeModelClient({
    command: () => ({ file: process.execPath, args: [FAKE] }),
    env: () => ({ ...process.env, FAKE_CLAUDE: JSON.stringify(plan), FAKE_CLAUDE_LOG: join(dir, 'log.jsonl') }), cwd: dir, killGraceMs: 200,
  })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('one-shot writing on Claude Code (M3.10)', () => {
  it('answers with no tools, Outpost’s system prompt, nothing kept in the history, none of the user’s settings', async () => {
    plan = { result: { result: '小豆上线 16.1.0，接入更多连接器。' } }
    const answer = await client.complete('sonnet', { system: '你写哨报的一句话。', user: '今天的发现……' }, never())
    expect(answer).toEqual({ text: '小豆上线 16.1.0，接入更多连接器。', usage: { inputTokens: 3010, outputTokens: 400, cacheReadTokens: 5000, claudeUsd: 0.42 } })
    const { args, stdin } = JSON.parse(readFileSync(join(dir, 'log.jsonl'), 'utf8').trim()) as { args: string[]; stdin: string }
    expect(stdin).toBe('今天的发现……')
    expect(args).toEqual(['-p', '--output-format', 'json', '--model', 'sonnet', '--tools', '', '--system-prompt', '你写哨报的一句话。',
      '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands'])
  })

  it('throws in plain words when it fails', async () => {
    plan = { result: { is_error: true, result: 'Claude AI usage limit reached|1733450400' } }
    await expect(client.complete('sonnet', { system: 's', user: 'u' }, never())).rejects.toThrow(say('claudeLimit', { detail: 'Claude AI usage limit reached|1733450400' }))
    plan = { result: null, stderr: 'Not logged in · Please run /login', exit: 1 }
    await expect(client.complete('sonnet', { system: 's', user: 'u' }, never())).rejects.toThrow(say('claudeLoggedOut'))
  })
})
