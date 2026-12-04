/**
 * How Outpost starts the user's own `claude` command (M3.10): where it is, the environment it runs in, and what its saved
 * login says. Outpost never reads, stores or passes a Claude credential: it takes the inherited ones away, so `claude`
 * always runs on the login it keeps itself (the user's own plan), and asks `claude` only whether it is signed in, on which
 * plan and until when.
 */
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Variables `claude` must not inherit. A Claude sign-in or endpoint (`ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`) would
 * override its saved login: DSH opened from a terminal that runs Claude Code inherits that session's. `CLAUDE_CODE_*` and
 * `CLAUDECODE` make it think it runs inside another Claude Code; `NODE_CHANNEL_*` is DSH's own link to its host process.
 */
const DROPPED = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|NODE_CHANNEL_)/
const PROXIES = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
/** Outpost's own tools are served on 127.0.0.1: never through a proxy. */
const LOCAL = ['localhost', '127.0.0.1', '::1']

/** The HTTPS proxy macOS is set to (`scutil --proxy`), else its HTTP one, as a URL; null when neither is on. */
export function parseSystemProxy(scutil: string): string | null {
  const field = (name: string) => new RegExp(`^\\s*${name}\\s*:\\s*(\\S+)\\s*$`, 'm').exec(scutil)?.[1]
  for (const kind of ['HTTPS', 'HTTP']) {
    const host = field(`${kind}Proxy`)
    const port = field(`${kind}Port`)
    if (field(`${kind}Enable`) === '1' && host && port) return `http://${host}:${port}`
  }
  return null
}

/** The proxy macOS is set to now, or null (none, or `scutil` failed). */
export function systemProxy(): string | null {
  try { return parseSystemProxy(execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 })) } catch { return null }
}

/**
 * The environment `claude` runs in: `base` without the variables in `DROPPED`; with the system proxy (`proxy()`, asked only
 * then) when `base` sets none, since Anthropic is reached through it here and DSH opened from the Dock has no proxy
 * variables; and with local addresses kept off any proxy.
 */
export function claudeEnv(base: NodeJS.ProcessEnv, proxy: () => string | null = systemProxy): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) if (value !== undefined && !DROPPED.test(name)) env[name] = value
  if (!PROXIES.some(name => env[name])) {
    const found = proxy()
    if (found) { env.HTTPS_PROXY = found; env.HTTP_PROXY = found }
  }
  const skip = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map(item => item.trim()).filter(Boolean)
  const noProxy = [...skip, ...LOCAL.filter(host => !skip.includes(host))].join(',')
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
  return env
}

/** Where `claude` is: on `PATH`, else where Claude Code installs itself (DSH opened from the Dock has a short PATH). */
export function findClaude(env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): string | null {
  const home = env.HOME ?? ''
  const candidates = [
    ...(env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, 'claude')),
    ...home ? [join(home, '.local/bin/claude'), join(home, '.claude/local/claude')] : [],
    '/opt/homebrew/bin/claude', '/usr/local/bin/claude',
  ]
  return candidates.find(path => exists(path)) ?? null
}

/** What Outpost knows of the login `claude` keeps: never the email or the organization. */
export interface ClaudeLogin {
  loggedIn: boolean
  /** `claude.ai` (a Claude plan) or how else it signs in; null when not signed in. */
  authMethod: string | null
  /** `team`, `max`, `pro`…; null when it does not say. */
  subscriptionType: string | null
  /** When the login runs out (ISO), or null. */
  expiresAt: string | null
}

const str = (value: unknown) => typeof value === 'string' && value !== '' ? value : null

/** `claude auth status --json`, kept to what `ClaudeLogin` holds; anything unreadable is not signed in. */
export function readStatus(output: string): ClaudeLogin {
  let json: Record<string, unknown> = {}
  try { const parsed: unknown = JSON.parse(output); if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown> } catch { /* not JSON */ }
  const loggedIn = json.loggedIn === true
  return {
    loggedIn,
    authMethod: loggedIn ? str(json.authMethod) : null,
    subscriptionType: loggedIn ? str(json.subscriptionType) : null,
    expiresAt: loggedIn ? str(json.loginExpiresAt) : null,
  }
}

/** Asks `claude` (at `path`) about its login, within 15 seconds; a failure is not signed in. */
export function askStatus(path: string, env: NodeJS.ProcessEnv): Promise<ClaudeLogin> {
  return new Promise(resolve => {
    execFile(path, ['auth', 'status', '--json'], { env, timeout: 15_000, encoding: 'utf8' }, (_error, stdout) => { resolve(readStatus(stdout ?? '')) })
  })
}
