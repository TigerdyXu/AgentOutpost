/**
 * Which host runs what (M3.10): a research session on a Claude Code model runs on `ClaudeCodeDriver`, any other on DSH;
 * the one-shot writing likewise by the brief's model. 追问 chats and the tools shared with the user's chats are DSH's
 * alone (a 追问 chat is a DSH chat, never on Claude Code: `modelFor`).
 */
import { CLAUDE_SESSION_PREFIX, isClaudeCode, type ModelRef } from '../../core/models.ts'
import type { Usage } from '../../core/types.ts'
import type { ModelClient, SessionDriver, SessionOutcome, SessionSpec, ToolSpec } from '../ports.ts'
import type { ClaudeCodeDriver } from './driver.ts'
import type { ClaudeCodeModelClient } from './model.ts'

const isClaudeSession = (sessionId: string) => sessionId.startsWith(CLAUDE_SESSION_PREFIX)

export class RoutingSessionDriver implements SessionDriver {
  private readonly dsh: SessionDriver
  private readonly claude: Pick<ClaudeCodeDriver, 'run' | 'nudge' | 'release' | 'close' | 'knows'>

  constructor(dsh: SessionDriver, claude: Pick<ClaudeCodeDriver, 'run' | 'nudge' | 'release' | 'close' | 'knows'>) {
    this.dsh = dsh
    this.claude = claude
  }

  run(spec: SessionSpec, signal: AbortSignal): Promise<SessionOutcome> {
    return isClaudeCode(spec.model) ? this.claude.run(spec, signal) : this.dsh.run(spec, signal)
  }

  nudge(sessionId: string, text: string, signal: AbortSignal): Promise<SessionOutcome> {
    return this.claude.knows(sessionId) ? this.claude.nudge(sessionId, text, signal) : this.dsh.nudge(sessionId, text, signal)
  }

  startInteractive(spec: SessionSpec): Promise<void> { return this.dsh.startInteractive(spec) }
  onChatUsage(listener: (sessionId: string, usage: Usage) => void): void { this.dsh.onChatUsage(listener) }
  rebind(sessionId: string, tools: ToolSpec[]): void { this.dsh.rebind(sessionId, tools) }
  share(tool: ToolSpec): () => void { return this.dsh.share(tool) }

  close(): void {
    this.dsh.close()
    void this.claude.close()
  }

  release(sessionId: string): Promise<void> {
    return isClaudeSession(sessionId) || this.claude.knows(sessionId) ? this.claude.release(sessionId) : this.dsh.release(sessionId)
  }

  /** A Claude Code session has nothing in DSH to archive. */
  archive(sessionId: string): Promise<void> {
    return isClaudeSession(sessionId) ? Promise.resolve() : this.dsh.archive(sessionId)
  }
}

export class RoutingModelClient implements ModelClient {
  private readonly dsh: ModelClient
  private readonly claude: Pick<ClaudeCodeModelClient, 'complete'>
  private readonly model: () => ModelRef | null

  /** @param model - the brief's model as configured now (`modelFor('brief', …)`). */
  constructor(dsh: ModelClient, claude: Pick<ClaudeCodeModelClient, 'complete'>, model: () => ModelRef | null) {
    this.dsh = dsh
    this.claude = claude
    this.model = model
  }

  complete(req: { system: string; user: string }, signal: AbortSignal): Promise<{ text: string; usage: Usage }> {
    const model = this.model()
    return model && isClaudeCode(model) ? this.claude.complete(model.model, req, signal) : this.dsh.complete(req, signal)
  }
}
