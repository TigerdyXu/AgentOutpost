import { describe, expect, it, vi } from 'vitest'
import { CLAUDE_CODE } from '../../../src/core/models.ts'
import { RoutingModelClient, RoutingSessionDriver } from '../../../src/host/claude-code/routing.ts'
import type { SessionDriver, SessionSpec } from '../../../src/host/ports.ts'

const outcome = { reason: 'completed' as const, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } }
const dshDriver = () => ({
  run: vi.fn(async () => outcome), nudge: vi.fn(async () => outcome), startInteractive: vi.fn(async () => {}), onChatUsage: vi.fn(), rebind: vi.fn(),
  share: vi.fn(() => () => {}), close: vi.fn(), release: vi.fn(async (_id: string) => {}), archive: vi.fn(async (_id: string) => {}),
}) satisfies SessionDriver
const claudeDriver = (known: string[] = []) => ({
  run: vi.fn(async () => outcome), nudge: vi.fn(async () => outcome), release: vi.fn(async (_id: string) => {}), close: vi.fn(async () => {}), knows: vi.fn((id: string) => known.includes(id)),
})
const spec = (provider: string, sessionId: string): SessionSpec => ({ sessionId, title: 't', prompt: 'p', tools: [], model: { provider, model: 'sonnet' } })
const never = new AbortController().signal

describe('which host runs what (M3.10)', () => {
  it('runs a session on a Claude Code model on Claude Code, any other on DSH; nudges and lets go where it ran', async () => {
    const dsh = dshDriver()
    const claude = claudeDriver(['claude-daily-1'])
    const routing = new RoutingSessionDriver(dsh, claude)
    await routing.run(spec(CLAUDE_CODE, 'claude-daily-1'), never)
    await routing.run(spec('deepseek-official', 'outpost-daily-2'), never)
    expect(claude.run).toHaveBeenCalledTimes(1)
    expect(dsh.run).toHaveBeenCalledTimes(1)
    await routing.nudge('claude-daily-1', 'go on', never)
    await routing.nudge('outpost-daily-2', 'go on', never)
    expect([claude.nudge.mock.calls.length, dsh.nudge.mock.calls.length]).toEqual([1, 1])
    await routing.release('claude-daily-1')
    await routing.release('claude-daily-9') // after a restart, known by its name
    await routing.release('outpost-daily-2')
    expect(claude.release.mock.calls.map(([id]) => id)).toEqual(['claude-daily-1', 'claude-daily-9'])
    expect(dsh.release.mock.calls.map(([id]) => id)).toEqual(['outpost-daily-2'])
  })

  it('archives only DSH’s sessions, and leaves 追问 chats and shared tools to DSH', async () => {
    const dsh = dshDriver()
    const claude = claudeDriver()
    const routing = new RoutingSessionDriver(dsh, claude)
    await routing.archive('claude-verify-1')
    await routing.archive('outpost-verify-2')
    expect(dsh.archive.mock.calls.map(([id]) => id)).toEqual(['outpost-verify-2'])
    await routing.startInteractive(spec('deepseek-official', 'outpost-followup-3'))
    routing.share({ name: 'outpost_lookup', description: '', schema: undefined as never, execute: async () => ({}) })
    routing.close()
    expect([dsh.startInteractive.mock.calls.length, dsh.share.mock.calls.length, dsh.close.mock.calls.length, claude.close.mock.calls.length]).toEqual([1, 1, 1, 1])
  })

  it('writes on Claude Code when the brief’s model is one of it, else on DSH', async () => {
    const dsh = { complete: vi.fn(async () => ({ text: 'dsh', usage: outcome.usage })) }
    const claude = { complete: vi.fn(async () => ({ text: 'claude', usage: outcome.usage })) }
    let model: { provider: string; model: string } | null = { provider: CLAUDE_CODE, model: 'opus' }
    const client = new RoutingModelClient(dsh, claude, () => model)
    expect((await client.complete({ system: 's', user: 'u' }, never)).text).toBe('claude')
    expect(claude.complete).toHaveBeenCalledWith('opus', { system: 's', user: 'u' }, never)
    model = null
    expect((await client.complete({ system: 's', user: 'u' }, never)).text).toBe('dsh')
  })
})
