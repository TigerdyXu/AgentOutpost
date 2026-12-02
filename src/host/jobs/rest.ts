/**
 * Quiet products rest every other day (M3.7): a tracked product with no major or notable finding in the last
 * `QUIET_DAYS` days is updated one day and rests the next. Nothing is missed by resting: each daily run looks for what
 * is new since the product's last finished run (prompts/daily.md, 「上次更新」), so a rested day's news comes the day after.
 * A product profiled less than `NEW_DAYS` days ago always runs; 「立即更新」 always runs. A day of rest is a `daily` run
 * `skipped` with `REST_NOTE`, so the day counts as done for it, and the brief and 运行记录 say why.
 */
import { localDate, shiftDate } from '../../core/calendar.ts'
import { say } from '../../core/messages.ts'
import type { Id } from '../../core/types.ts'
import type { Repo } from '../../store/repo.ts'

/** Settings key: `true` when the user turned resting off on 设置; quiet products rest unless they did. */
export const QUIET_REST_OFF = 'quietRestOff'
/** How many days without major or notable news make a product quiet. */
export const QUIET_DAYS = 3
/** A product profiled fewer days ago than this always runs: a new one is watched every day at first. */
export const NEW_DAYS = 7
/** Why a product did not run that day. */
export const REST_NOTE = say('restDay')

/** Local midnight at the start of `date`, as a stored time. */
const midnight = (date: string) => { const [y, m, d] = date.split('-').map(Number); return new Date(y!, m! - 1, d!).toISOString() }

/**
 * Whether the product rests on `date`: profiled at least `NEW_DAYS` days before, no major or notable finding (checked,
 * unconfirmed or not checked yet) in the `QUIET_DAYS` days before, and updated the day before.
 */
export function restsOn(repo: Repo, productId: Id, date: string): boolean {
  const profiled = repo.firstCardAt(productId)
  if (profiled === null || localDate(new Date(profiled)) > shiftDate(date, -NEW_DAYS)) return false
  const news = repo.findingsBetween(productId, midnight(shiftDate(date, -QUIET_DAYS)), midnight(date))
    .some(f => (f.importance === 'major' || f.importance === 'notable') && (f.status === 'verified' || f.status === 'unconfirmed' || f.status === 'pending'))
  if (news) return false
  return repo.runsOfDate(shiftDate(date, -1), 'daily').some(r => r.productId === productId && r.status === 'done')
}

/** Whether quiet products rest (設置; on unless the user turned it off). */
export const restingOn = (repo: Repo) => repo.getSetting<boolean>(QUIET_REST_OFF) !== true

/** Records the product's day of rest on `date`: a `daily` run, skipped, with `REST_NOTE`. */
export function rest(repo: Repo, productId: Id, date: string, now: Date): void {
  const run = repo.createRun({ kind: 'daily', date, trackId: null, productId })
  repo.updateRun(run.id, { status: 'skipped', error: REST_NOTE, endedAt: now.toISOString() })
}
