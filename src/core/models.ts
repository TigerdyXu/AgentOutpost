/**
 * Which model each of Outpost's uses runs on, and how a model's provider is billed. Research (recommendations,
 * baselines, daily updates) runs on `model`; the check, the brief's gist and a 追问 chat each have a model of their own,
 * which, left unset, is the research model; and with no research model either, DSH's default model (null).
 */

/** One model of one DSH provider, as `ctx.llm` routes it. */
export interface ModelRef { provider: string; model: string }

/**
 * The provider id of Claude Code (M3.10): the user's own `claude` command, on the login it keeps (their Claude plan). Not
 * a provider of DSH: Outpost runs it itself (src/host/claude-code/). Its models are Claude Code's names (`sonnet`…).
 */
export const CLAUDE_CODE = 'claude-code'

/** Research sessions on Claude Code are named `claude-<kind>-<run>`, apart from DSH's `outpost-…`: DSH has nothing to open or archive for them. */
export const CLAUDE_SESSION_PREFIX = 'claude-'

/** The kind of run a Claude Code session is for (`claude-daily-1234abcd` → `daily`), or null for any other session. */
export function claudeSessionKind(sessionId: string): string | null {
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) return null
  return /^([A-Za-z]+)-[0-9a-f]{8}$/.exec(sessionId.slice(CLAUDE_SESSION_PREFIX.length))?.[1] ?? null
}

/** Whether `ref` is a model of Claude Code rather than one of DSH. */
export const isClaudeCode = (ref: ModelRef | null | undefined): boolean => ref?.provider === CLAUDE_CODE

/** What a model is used for. Recommendations, baselines and daily updates are all `research`. */
export type ModelRole = 'research' | 'verify' | 'brief' | 'followup'

/** The configured models (the plugin configuration's fields of the same names). null: not chosen. */
export interface ModelSettings {
  /** Research; null uses DSH's default model. */
  model: ModelRef | null
  /** The check; null uses the research model. */
  verifyModel: ModelRef | null
  /** The brief's one-sentence gist; null uses the research model. */
  briefModel: ModelRef | null
  /** A 追问 chat; null uses the research model. */
  followupModel: ModelRef | null
}

const OWN: Record<Exclude<ModelRole, 'research'>, Exclude<keyof ModelSettings, 'model'>> = {
  verify: 'verifyModel', brief: 'briefModel', followup: 'followupModel',
}

/**
 * The model `role` runs on: its own, else the research model, else null (DSH's default model). A field the configuration
 * leaves out (`undefined`, as Schemastery keeps it) counts as null.
 */
export function modelFor(role: ModelRole, s: ModelSettings): ModelRef | null {
  const ref = (role === 'research' ? null : s[OWN[role]]) ?? s.model ?? null
  // A 追问 chat is a chat of DSH, which runs only DSH's models: with Claude Code it gets DSH's default model.
  return role === 'followup' && isClaudeCode(ref) ? null : ref
}

/** How a model's use is paid: by the token (Outpost's price table), or not by the token at all (counted as ¥0). */
export type Billing = 'metered' | 'local' | 'subscription'

const LOCAL = /ollama|lm-?studio|llama\.?cpp|local/i

/** Whether `provider` is one of DeepSeek's own routes, whose prices are half in DeepSeek's off-peak hours (`pricesAt`). */
export function onDeepSeek(provider: string): boolean {
  return /deepseek/i.test(provider)
}

/**
 * How a provider is billed: a local service (its id or name says Ollama, LM Studio, llama.cpp or local) costs nothing;
 * `anthropic` is DSH's Claude Pro/Max sign-in, paid by the subscription; every other provider is estimated with
 * Outpost's price table. (Anthropic with a pay-as-you-go API key is counted as the subscription too, so Outpost does not
 * count that spending; Settings says so.)
 * @param provider - the provider's id, as DSH routes it.
 * @param providerName - its display name, from `ctx.llm.listProviders()`, when known.
 */
export function billingOf(provider: string, providerName?: string): Billing {
  if (LOCAL.test(provider) || (providerName !== undefined && LOCAL.test(providerName))) return 'local'
  if (provider === 'anthropic' || provider === CLAUDE_CODE) return 'subscription'
  return 'metered'
}
