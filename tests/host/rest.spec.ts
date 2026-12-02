import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FindingStatus, Importance, RunStatus } from '../../src/core/types.ts'
import { NEW_DAYS, QUIET_DAYS, REST_NOTE, rest, restingOn, restsOn, QUIET_REST_OFF } from '../../src/host/jobs/rest.ts'
import { openDb, type Db } from '../../src/store/db.ts'
import { Repo } from '../../src/store/repo.ts'

const TODAY = '2026-12-03'
let dir: string
let db: Db
let repo: Repo
let now: Date

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outpost-rest-'))
  db = openDb(join(dir, 'outpost.sqlite'))
  now = new Date(2026, 11, 3, 8)
  repo = new Repo(db, () => now)
  repo.upsertProduct({ id: 'p1', name: '灵光', company: '蚂蚁', region: 'domestic', form: 'App', iconPath: null, officialDomains: [], status: 'tracking', dailyBudgetYuan: null })
  profiled(new Date(2026, 10, 20))
  ran('2026-12-02', 'done')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function profiled(at: Date) {
  repo.addCardVersion({ productId: 'p1', dimension: 'positioning', version: 1, summary: 's', bullets: ['b'], body: 'b', sourceIds: [], inferenceSpans: [], addedSpans: [], changeNote: '建档', findingIds: [], createdAt: at.toISOString() })
}
function ran(date: string, status: RunStatus) {
  const run = repo.createRun({ kind: 'daily', date, trackId: null, productId: 'p1' })
  repo.updateRun(run.id, { status })
}
function finding(at: Date, importance: Importance, status: FindingStatus = 'verified') {
  now = at
  const run = repo.createRun({ kind: 'daily', date: '2026-12-01', trackId: null, productId: 'p1' })
  repo.addFinding({
    productId: 'p1', runId: run.id, headline: 'h', why: 'w', importance, claimKind: 'self', sourceIds: [], status, statusNote: null,
    unconfirmedUntil: null, dimensions: [], inference: false, read: false, late: false, dedupeKey: `${at.toISOString()}${importance}${status}`, verifiedOn: null,
  })
  now = new Date(2026, 11, 3, 8)
}

describe('restsOn', () => {
  it('rests a product that ran yesterday with no major or notable news in the last 3 days; minor news does not count', () => {
    expect([QUIET_DAYS, NEW_DAYS]).toEqual([3, 7])
    finding(new Date(2026, 11, 2, 9), 'minor')
    finding(new Date(2026, 10, 29, 9), 'major') // four days back: outside the window
    finding(new Date(2026, 11, 1, 9), 'notable', 'withdrawn') // withdrawn: no news
    expect(restsOn(repo, 'p1', TODAY)).toBe(true)
  })

  it('runs it after major or notable news in the 3 days before, checked, unconfirmed or not checked yet', () => {
    for (const status of ['verified', 'unconfirmed', 'pending'] as const) {
      db.prepare('DELETE FROM findings').run()
      expect(restsOn(repo, 'p1', TODAY), status).toBe(true)
      finding(new Date(2026, 10, 30, 9), 'notable', status) // 11-30: three days back, inside
      expect(restsOn(repo, 'p1', TODAY), status).toBe(false)
    }
  })

  it('runs it when it did not run yesterday (it rested, or failed): so a quiet one runs every other day', () => {
    db.prepare("DELETE FROM runs WHERE date = '2026-12-02'").run()
    ran('2026-12-02', 'skipped')
    expect(restsOn(repo, 'p1', TODAY)).toBe(false)
    ran('2026-12-02', 'failed')
    expect(restsOn(repo, 'p1', TODAY)).toBe(false)
  })

  it('runs a product profiled in the last 7 days, or one with no dossier yet', () => {
    db.prepare('DELETE FROM card_versions').run()
    expect(restsOn(repo, 'p1', TODAY)).toBe(false)
    profiled(new Date(2026, 10, 27)) // six days before
    expect(restsOn(repo, 'p1', TODAY)).toBe(false)
    db.prepare('DELETE FROM card_versions').run()
    profiled(new Date(2026, 10, 26)) // seven days before
    expect(restsOn(repo, 'p1', TODAY)).toBe(true)
  })
})

describe('the switch and the day of rest', () => {
  it('is on unless turned off, and records the day as a run skipped with why', () => {
    expect(restingOn(repo)).toBe(true)
    repo.setSetting(QUIET_REST_OFF, true)
    expect(restingOn(repo)).toBe(false)
    rest(repo, 'p1', TODAY, now)
    expect(repo.runsOfDate(TODAY, 'daily')).toMatchObject([{ productId: 'p1', status: 'skipped', error: REST_NOTE, costYuan: 0 }])
  })
})
