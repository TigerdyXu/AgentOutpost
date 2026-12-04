import { describe, expect, it } from 'vitest'
import { claudeEnv, findClaude, parseSystemProxy, readStatus } from '../../../src/host/claude-code/env.ts'

const SCUTIL = `<dictionary> {
  ExceptionsList : <array> {
    0 : 192.168.0.0/16
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7898
  HTTPSProxy : 127.0.0.2
  SOCKSEnable : 1
}`

describe('the proxy macOS is set to', () => {
  it('is its HTTPS proxy, else its HTTP one, else none', () => {
    expect(parseSystemProxy(SCUTIL)).toBe('http://127.0.0.2:7898')
    expect(parseSystemProxy(SCUTIL.replace('HTTPSEnable : 1', 'HTTPSEnable : 0'))).toBe('http://127.0.0.1:7897')
    expect(parseSystemProxy('<dictionary> {\n  HTTPEnable : 0\n}')).toBeNull()
    expect(parseSystemProxy('')).toBeNull()
  })
})

describe('the environment claude runs in', () => {
  it('drops every Claude sign-in and session variable it would inherit, so claude uses its own saved login', () => {
    const env = claudeEnv({
      HOME: '/Users/me', PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7897',
      ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDE_CODE_SESSION_ID: 'x',
      CLAUDECODE: '1', NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: 'json', DEEPSEEK_API_KEY: 'kept',
    }, () => { throw new Error('not asked: a proxy is set') })
    expect(Object.keys(env).sort()).toEqual(['DEEPSEEK_API_KEY', 'HOME', 'HTTPS_PROXY', 'NO_PROXY', 'PATH', 'no_proxy'])
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897')
  })

  it('takes the system proxy when none is set (DSH opened from the Dock), and never sends local addresses through a proxy', () => {
    const env = claudeEnv({ HOME: '/Users/me', no_proxy: 'example.com' }, () => 'http://127.0.0.1:7897')
    expect([env.HTTPS_PROXY, env.HTTP_PROXY]).toEqual(['http://127.0.0.1:7897', 'http://127.0.0.1:7897'])
    expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
    expect(claudeEnv({ NO_PROXY: 'localhost,127.0.0.1,::1' }, () => null)).toEqual({ NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' })
  })
})

describe('the PATH claude starts with', () => {
  it('puts claude’s own folders and the usual homes of node first, so an npm-installed claude starts from the Dock too', () => {
    const env = claudeEnv({ PATH: '/usr/bin:/bin', HTTPS_PROXY: 'http://p:1' }, () => null, '/Users/me/.npm-global/bin/claude')
    expect(env.PATH).toBe('/Users/me/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')
    expect(claudeEnv({ PATH: '/usr/bin', HTTPS_PROXY: 'http://p:1' }, () => null).PATH).toBe('/usr/bin') // no claude, nothing added
  })

  it('takes the system proxy even when only a SOCKS ALL_PROXY is set, which Claude Code does not use', () => {
    expect(claudeEnv({ ALL_PROXY: 'socks5://127.0.0.1:7897' }, () => 'http://127.0.0.1:7897').HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    expect(claudeEnv({ http_proxy: 'http://p:2' }, () => { throw new Error('not asked') }).HTTPS_PROXY).toBeUndefined()
  })
})

describe('finding claude', () => {
  it('looks on PATH, then where Claude Code installs itself', () => {
    const at = (...files: string[]) => (path: string) => files.includes(path)
    expect(findClaude({ PATH: '/a:/b', HOME: '/Users/me' }, at('/b/claude', '/Users/me/.local/bin/claude'))).toBe('/b/claude')
    expect(findClaude({ PATH: '/usr/bin', HOME: '/Users/me' }, at('/Users/me/.local/bin/claude'))).toBe('/Users/me/.local/bin/claude')
    expect(findClaude({ HOME: '/Users/me' }, at('/Users/me/.claude/local/claude'))).toBe('/Users/me/.claude/local/claude')
    expect(findClaude({ HOME: '/Users/me' }, at('/opt/homebrew/bin/claude'))).toBe('/opt/homebrew/bin/claude')
    expect(findClaude({ HOME: '/Users/me' }, at())).toBeNull()
  })
})

describe('the login claude keeps', () => {
  it('keeps only whether it is signed in, how, on which plan and until when; never the email or organization', () => {
    const json = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'me@example.com', orgId: 'o', orgName: 'Acme', subscriptionType: 'team', loginExpiresAt: '2026-12-19T18:16:49.120Z' })
    expect(readStatus(json)).toEqual({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team', expiresAt: '2026-12-19T18:16:49.120Z' })
    expect(readStatus(JSON.stringify({ loggedIn: false }))).toEqual({ loggedIn: false, authMethod: null, subscriptionType: null, expiresAt: null })
    expect(readStatus('env: node: No such file or directory')).toBeNull() // no answer: not known, not signed out
    expect(readStatus('[]')).toBeNull()
  })
})
