/**
 * One-shot writing on Claude Code (M3.10): the brief's gist, the map, the weekly recap's paragraph. `claude -p` with no
 * tools at all, Outpost's own system prompt in place of Claude Code's, nothing kept in the user's Claude Code history, and
 * none of the user's settings. A failure throws, in plain words; no other model stands in.
 */
import { say } from '../../core/messages.ts'
import type { Usage } from '../../core/types.ts'
import { failureOf, runClaude, usageOf, type ClaudeCommand } from './driver.ts'

export interface ClaudeModelOptions {
  command: () => ClaudeCommand
  env: () => NodeJS.ProcessEnv
  cwd: string
  killGraceMs?: number
}

export class ClaudeCodeModelClient {
  private readonly options: ClaudeModelOptions

  constructor(options: ClaudeModelOptions) {
    this.options = options
  }

  /** `req.user` answered by `model` (a Claude Code model name, `sonnet`…) under `req.system`. */
  async complete(model: string, req: { system: string; user: string }, signal: AbortSignal): Promise<{ text: string; usage: Usage }> {
    const args = [
      '-p', '--output-format', 'json', '--model', model, '--tools', '', '--system-prompt', req.system,
      '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands',
    ]
    const { command, env, cwd, killGraceMs } = this.options
    const ended = await runClaude(command(), args, req.user, { env: env(), cwd, signal, killGraceMs })
    if (ended.aborted) throw new Error(say('modelAborted'))
    if (ended.missing) throw new Error(say('claudeMissing'))
    const result = ended.result
    if (!result || result.is_error === true || result.subtype !== 'success') {
      const said = typeof result?.result === 'string' ? result.result : ''
      throw new Error(failureOf(said || ended.stderr || `exit ${ended.code ?? '?'}`))
    }
    return { text: typeof result.result === 'string' ? result.result : '', usage: usageOf(result) }
  }
}
