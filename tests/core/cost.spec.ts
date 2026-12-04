import { describe, expect, it } from 'vitest'
import { addedUsage, canSpend, costOf, offPeak, pricesAt, pricesFor, SEARCH_TOKENS, type PriceTable } from '../../src/core/cost.ts'

// Yuan per million tokens.
const prices: PriceTable = { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 }
const usage = (inputTokens: number, outputTokens: number, cacheReadTokens: number) => ({ inputTokens, outputTokens, cacheReadTokens })

describe('costOf', () => {
  it('charges 1,000,000 uncached input tokens at exactly inputPerMTok', () => {
    expect(costOf(usage(1_000_000, 0, 0), prices)).toBe(prices.inputPerMTok)
  })

  it('charges output and cache-read tokens at their own prices', () => {
    expect(costOf(usage(0, 1_000_000, 0), prices)).toBe(prices.outputPerMTok)
    expect(costOf(usage(0, 0, 1_000_000), prices)).toBe(prices.cacheReadPerMTok)
  })

  it('adds the three parts together', () => {
    // 0.5M * 2 + 0.25M * 8 + 2M * 0.5 = 1 + 2 + 1
    expect(costOf(usage(500_000, 250_000, 2_000_000), prices)).toBe(4)
  })

  it('costs nothing when nothing was used', () => {
    expect(costOf(usage(0, 0, 0), prices)).toBe(0)
  })

  it('rounds to 4 decimal places', () => {
    // 1,234 * 2 / 1e6 = 0.002468
    expect(costOf(usage(1_234, 0, 0), prices)).toBe(0.0025)
    // 12,345 * 8 / 1e6 = 0.09876
    expect(costOf(usage(0, 12_345, 0), prices)).toBe(0.0988)
    // 100,000 * 0.5 / 1e6 = 0.05 stays as it is
    expect(costOf(usage(0, 0, 100_000), prices)).toBe(0.05)
  })

  it('rounds the total once, not each part', () => {
    const p: PriceTable = { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 1 }
    // Each part is 0.00003 (0 when rounded alone); together 0.00009 -> 0.0001.
    expect(costOf(usage(30, 30, 30), p)).toBe(0.0001)
  })

  it('returns a clean decimal, without floating-point tails', () => {
    // 0.1 + 0.2 is 0.30000000000000004 in floating point.
    expect(costOf(usage(1_000_000, 1_000_000, 0), { inputPerMTok: 0.1, outputPerMTok: 0.2, cacheReadPerMTok: 0 })).toBe(0.3)
  })
})

describe('costOf with searches', () => {
  it('charges each search as the hidden model call it is: SEARCH_TOKENS of uncached input and output', () => {
    expect(SEARCH_TOKENS).toEqual({ inputTokens: 8000, outputTokens: 800 })
    // 2 searches * (8,000 * 2 + 800 * 8) / 1e6 = 2 * 0.0224
    expect(costOf({ ...usage(0, 0, 0), searches: 2 }, prices)).toBe(0.0448)
    // on top of the session's own tokens
    expect(costOf({ ...usage(1_000_000, 0, 0), searches: 1 }, prices)).toBe(2.0224)
  })

  it('counts no searches when the record has none (runs stored before searches were counted)', () => {
    expect(costOf(usage(1_000_000, 0, 0), prices)).toBe(2)
  })
})

describe('addedUsage', () => {
  it('adds every count, the Search API searches too, and leaves out counts neither has', () => {
    const total = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 100, apiSearches: 3 }
    expect(addedUsage(total, { inputTokens: 5, searches: 1, apiSearches: 4 })).toEqual({ inputTokens: 15, outputTokens: 2, cacheReadTokens: 100, searches: 1, apiSearches: 7 })
    expect(addedUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 }, { outputTokens: 1 })).toStrictEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 })
    expect(total).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 100, apiSearches: 3 }) // not changed
  })

  it('adds what Claude Code reports a run would cost at API prices, without float dust (M3.10)', () => {
    const one = addedUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, claudeUsd: 0.1 }, { claudeUsd: 0.2 })
    expect(one.claudeUsd).toBe(0.3)
    expect(costOf(one, { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.04 })).toBe(0) // shown only, never priced in ¥
  })
})

describe('offPeak / pricesAt', () => {
  // Beijing time is UTC+8 all year. 2026-11-27 is a Friday, 2026-11-28 a Saturday.
  const beijing = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+08:00`)

  it('is peak on weekdays 9:00-12:00 and 14:00-18:00 Beijing time, off-peak otherwise', () => {
    for (const t of ['09:00', '11:59', '14:00', '17:59']) expect(offPeak(beijing('2026-11-27', t)), t).toBe(false)
    for (const t of ['00:00', '08:00', '08:59', '12:00', '13:59', '18:00', '23:59']) expect(offPeak(beijing('2026-11-27', t)), t).toBe(true)
  })

  it('is off-peak all weekend', () => {
    for (const t of ['10:00', '15:00']) expect(offPeak(beijing('2026-11-28', t)), t).toBe(true)
    expect(offPeak(beijing('2026-11-29', '10:00'))).toBe(true)
  })

  it('reads the clock in Beijing time whatever the machine\'s time zone: 01:30 UTC on a Friday is 09:30 in Beijing', () => {
    expect(offPeak(new Date('2026-11-27T01:30:00Z'))).toBe(false)
  })

  it('halves a DeepSeek price table off-peak and leaves it whole at peak', () => {
    expect(pricesAt(prices, beijing('2026-11-27', '08:00'), true)).toEqual({ inputPerMTok: 1, outputPerMTok: 4, cacheReadPerMTok: 0.25 })
    expect(pricesAt(prices, beijing('2026-11-27', '10:00'), true)).toEqual(prices)
  })

  it('leaves other providers\' prices as they are at any hour', () => {
    expect(pricesAt(prices, beijing('2026-11-27', '08:00'), false)).toEqual(prices)
  })
})

describe('canSpend', () => {
  const base = { spentToday: 1, dailyBudget: 5, productSpentToday: 0.5, productBudget: 2 }

  it('allows spending while both budgets have room', () => {
    expect(canSpend(base)).toEqual({ ok: true })
  })

  it('refuses when the daily total is used up', () => {
    expect(canSpend({ ...base, spentToday: 5 })).toEqual({ ok: false, reason: '今日总预算已用完' })
    expect(canSpend({ ...base, spentToday: 7.25 })).toEqual({ ok: false, reason: '今日总预算已用完' })
  })

  it('refuses when the product budget is used up', () => {
    expect(canSpend({ ...base, productSpentToday: 2 })).toEqual({ ok: false, reason: '该产品今日预算已用完' })
    expect(canSpend({ ...base, productSpentToday: 3.1 })).toEqual({ ok: false, reason: '该产品今日预算已用完' })
  })

  it('puts no limit on a product without a budget of its own', () => {
    expect(canSpend({ ...base, productBudget: null, productSpentToday: 4.9 })).toEqual({ ok: true })
    // ... but the daily total still applies to it.
    expect(canSpend({ ...base, productBudget: null, spentToday: 5 })).toEqual({ ok: false, reason: '今日总预算已用完' })
  })

  it('names the daily total first when both are used up', () => {
    expect(canSpend({ spentToday: 5, dailyBudget: 5, productSpentToday: 2, productBudget: 2 })).toEqual({ ok: false, reason: '今日总预算已用完' })
  })

  it('a budget of 0 allows nothing', () => {
    expect(canSpend({ ...base, spentToday: 0, dailyBudget: 0 })).toEqual({ ok: false, reason: '今日总预算已用完' })
    expect(canSpend({ ...base, productSpentToday: 0, productBudget: 0 })).toEqual({ ok: false, reason: '该产品今日预算已用完' })
  })
})

describe('pricesFor', () => {
  it('prices a local or subscription model at nothing, and a metered one by the table as it is', () => {
    const none = { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0 }
    expect(pricesFor('local', prices)).toEqual(none)
    expect(pricesFor('subscription', prices)).toEqual(none)
    expect(pricesFor('metered', prices)).toEqual(prices)
    expect(costOf(usage(1_000_000, 1_000_000, 1_000_000), pricesFor('local', prices))).toBe(0)
  })
})

it('adds ¥0.005 for each Search API search, whatever the model and the hour (M3.7)', async () => {
  const { costOf, SEARCH_API_YUAN } = await import('../../src/core/cost.ts')
  expect(SEARCH_API_YUAN).toBe(0.005)
  const free = { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0 }
  expect(costOf({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, apiSearches: 400 }, free)).toBe(2)
  expect(costOf({ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, apiSearches: 2 }, { inputPerMTok: 1, outputPerMTok: 4, cacheReadPerMTok: 0.02 })).toBe(1.01)
})
