/**
 * 今日哨报 (design §5.2, mockup 2 option A): the page the panel opens on. The day, when it finished and how much there is
 * to read; the day before and 全部已读; the one-sentence summary; the track filter; one stream of cards in the brief's
 * order; the minor updates folded into one row; what could not be run; and the products with no news.
 *
 * A card that has been in the viewport and then leaves it counts as read (it fades); the panel then reads the state again,
 * so the middle column's 「n 条新」 and the sidebar count follow. Nothing is marked on rendering.
 */
import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Brief, Finding, Id, Product, Source, Track } from '../../core/types.ts'
import { call, describeError, usePoll } from '../api.ts'
import type { T } from '../locales.ts'
import { PROMOTED, RESTING, VERIFY_BUDGET } from '../notes.ts'
import { useShell } from '../shell/context.ts'
import { clockTime } from '../time.ts'
import { FindingCard } from '../ui/FindingCard.tsx'
import { useNotes } from '../ui/useNotes.ts'
import { ChevronIcon } from '../ui/icons.tsx'
import { ProductIcon } from '../ui/ProductIcon.tsx'
import { Tag } from '../ui/Tag.tsx'
import { counted, labelOf, told } from '../words.ts'
import { ExportButton } from '../ui/ExportButton.tsx'

/** How often an open page reads the brief again (a late finding, a brief written while it is open). */
const POLL_MS = 5000

/** 「11月25日 · 周二」 for the local day `YYYY-MM-DD` (`key`: the format, 「11月25日 周二」 for a button). */
function dayTitle(t: T, day: string, key: 'today.date' | 'today.shortDate' = 'today.date'): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)
  const weekday = new Date(year, month - 1, date).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6
  return t(key, { month, day: date, weekday: t(`weekday.${weekday}`) })
}

/** The history is read again every 15 s: its unread counts follow the reading of the day shown. */
const HISTORY_POLL_MS = 15_000

/**
 * 「往期哨报」 (M3.5): every day with a brief, newest first, under the day shown: its date, its summary line, how many
 * findings worth a look and minor updates it shows, and how many are unread. Choosing one opens that day; the day shown
 * is marked.
 */
function BriefHistory({ current }: { current: string | undefined }): ReactNode {
  const { t, navigate, state } = useShell()
  const { data } = usePoll(() => call('GET briefs'), [], HISTORY_POLL_MS)
  const ids = useId()
  if (!data || data.days.length === 0) return null
  const today = state?.todayDate
  return <section className="op-history" aria-labelledby={`${ids}-title`}>
    <h2 className="op-history-title" id={`${ids}-title`}>{t('today.history')}<span className="op-search-count">{counted(t, 'today.historyDays', { count: data.days.length })}</span></h2>
    <ul className="op-history-list">
      {data.days.map(day => {
        const stats = day.worth + day.minor === 0 ? t('today.dayNone')
          : [day.worth > 0 && counted(t, 'today.dayWorth', { count: day.worth }), day.minor > 0 && counted(t, 'today.dayMinor', { count: day.minor })].filter(Boolean).join(' · ')
        return <li key={day.date}>
          <button type="button" className="op-history-day" aria-current={day.date === current ? 'page' : undefined}
            onClick={() => { navigate(day.date === today ? { page: 'today' } : { page: 'today', date: day.date }) }}>
            <span className="op-history-head">
              <b>{day.date === today ? `${t('today.todayTag')} · ${dayTitle(t, day.date)}` : dayTitle(t, day.date)}</b>
              <span className="op-search-meta">{stats}</span>
              {day.unread > 0 && <span className="op-history-unread">{t('today.dayUnread', { count: day.unread })}</span>}
            </span>
            {day.gist && day.worth + day.minor > 0 && <span className="op-search-snippet">{told(t, day.gist)}</span>}
          </button>
        </li>
      })}
    </ul>
  </section>
}

/**
 * What the brief says about the products it could not update: one line per reason for those the budget stopped (the
 * reason once, over their names), then one per product whose check the budget cut short (which goes on tomorrow, or,
 * for a product paused since, once it is resumed), then one per failure.
 */
function skippedNotes(t: T, skipped: Brief['skipped'], productOf: (id: Id) => Pick<Product, 'name' | 'status'> | undefined): string[] {
  const stopped = new Map<string, string[]>()
  const unchecked: string[] = []
  const failed: string[] = []
  const resting: string[] = []
  for (const entry of skipped) {
    const product = productOf(entry.productId)
    if (product === undefined) continue
    const { name } = product
    if (entry.failed) failed.push(t('today.failed', { name, reason: told(t, entry.reason) }))
    else if (entry.reason === RESTING) resting.push(name)
    else if (entry.reason === VERIFY_BUDGET) unchecked.push(t(product.status === 'paused' ? 'today.verifyBudgetPaused' : 'today.verifyBudget', { name }))
    else stopped.set(entry.reason, [...stopped.get(entry.reason) ?? [], name])
  }
  return [
    ...[...stopped].map(([reason, names]) => t('today.skipped', { names: names.join(t('today.list')), reason: told(t, reason) })),
    ...unchecked,
    ...failed,
    ...resting.length ? [t('today.resting', { names: resting.join(t('today.list')) })] : [],
  ]
}

export function Today(): ReactNode {
  const { t, route, navigate, state, refresh } = useShell()
  const date = route.page === 'today' ? route.date : undefined
  // The answer carries the day it was asked for, so that the previous day's page does not stand in while the next one loads.
  const { data, error } = usePoll(async () => ({ date, view: await call('GET brief', { query: date ? { date } : {} }) }), [date], POLL_MS)
  const view = data && data.date === date ? data.view : undefined
  const { noteOf, saved: noteSaved } = useNotes(view?.notes)

  // Cards read on this page, ahead of what the server says; and the folded row.
  const [read, setRead] = useState<ReadonlySet<Id>>(new Set())
  const [minorOpen, setMinorOpen] = useState(false)
  const [trackId, setTrackId] = useState<Id | null>(null)
  const [readingAll, setReadingAll] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [startingAll, setStartingAll] = useState(false)

  // One read of the state after a burst of cards leaving the viewport, not one each.
  const marking = useRef({ inflight: 0, changed: false })
  const markRead = useCallback(async (id: Id) => {
    setRead(previous => new Set(previous).add(id))
    marking.current.inflight++
    try {
      await call('POST findings/:id/read', { id })
      marking.current.changed = true
    } catch {
      setRead(previous => { const next = new Set(previous); next.delete(id); return next })
    } finally {
      if (--marking.current.inflight === 0 && marking.current.changed) { marking.current.changed = false; refresh() }
    }
  }, [refresh])

  const index = useMemo(() => ({
    findings: new Map<Id, Finding>(view?.findings.map(f => [f.id, f] as const)),
    products: new Map<Id, Product>(view?.products.map(p => [p.id, p] as const)),
    sources: new Map<Id, Source>(view?.sources.map(s => [s.id, s] as const)),
  }), [view])
  const tracksOf = (productId: Id): Track[] => state?.tracks.filter(entry => entry.products.some(item => item.product.id === productId)).map(entry => entry.track) ?? []
  const visible = (productId: Id) => trackId === null || tracksOf(productId).some(track => track.id === trackId)

  /** An earlier day than today's. */
  const past = date !== undefined && date !== state?.todayDate

  if (!view) {
    return <div className="op-page op-today">
      <h1 className="op-page-title">{t('nav.today')}</h1>
      {error && <p className="op-day-problem" role="status">{describeError(t, error)}</p>}
    </div>
  }

  const { brief, prevDate, nextDate } = view
  // Forward from a past day: the next day with a brief, or today's page when the next one is today's (or none is later).
  const forward = past ? (nextDate !== null && nextDate !== state?.todayDate ? { page: 'today' as const, date: nextDate } : { page: 'today' as const }) : null
  const heading = brief?.date ?? date ?? state?.todayDate
  const present = (ids: Id[]) => ids.flatMap(id => index.findings.get(id) ?? [])
  const main = brief ? present(brief.findingIds) : []
  const minor = brief ? present(brief.minorIds) : []
  const noNews = main.length === 0 && minor.length === 0
  const everyFinding = [...main, ...minor]
  const allRead = everyFinding.every(f => f.read || read.has(f.id))

  // 「全部立即更新」 (M3.11): every tracked product's update now; the brief fills in as they finish (it is polled).
  const canUpdateAll = !past && (state?.tracks.some(entry => entry.products.some(({ product }) => product.status === 'tracking' || product.status === 'baselining')) ?? false)
  const updatingAll = state?.updatingAll ?? null
  const updateAll = async () => {
    setStartingAll(true)
    setProblem(null)
    try {
      await call('POST update-all', {})
      refresh()
    } catch (failure) {
      setProblem(describeError(t, failure instanceof Error ? failure : new Error(String(failure))))
    } finally {
      setStartingAll(false)
    }
  }
  const readAll = async () => {
    if (!brief) return
    setReadingAll(true)
    setProblem(null)
    try {
      await call('POST brief/read-all', { body: { date: brief.date } })
      setRead(previous => new Set([...previous, ...everyFinding.map(f => f.id)]))
      refresh()
    } catch (failure) {
      setProblem(describeError(t, failure instanceof Error ? failure : new Error(String(failure))))
    } finally {
      setReadingAll(false)
    }
  }

  const card = (finding: Finding, isMinor = false): ReactNode => {
    const product = index.products.get(finding.productId)
    if (!product) return null
    const tracks = tracksOf(product.id)
    const labels = new Map(tracks.flatMap(track => track.dimensions).map(dimension => [dimension.key, labelOf(t, dimension)] as const))
    // Only what the check verified went into the profile (design §8), and only where a card took a version resting on it.
    // A dimension that no track of the product lists is not on its profile: not named, and not what 看改动 opens.
    const changed = finding.status === 'verified' ? (view.changed?.[finding.id] ?? []).flatMap(key => labels.has(key) ? [{ key, label: labels.get(key)! }] : []) : []
    // The track the brief is filtered to, else every track the product is in (in the track list's order).
    const trackName = tracks.find(track => track.id === trackId)?.name ?? (tracks.map(track => track.name).join(t('today.list')) || undefined)
    return <FindingCard key={finding.id} finding={finding} product={product} trackName={trackName}
      sources={finding.sourceIds.flatMap(id => index.sources.get(id) ?? [])} changed={changed} read={finding.read || read.has(finding.id)}
      promoted={finding.verifiedOn === brief!.date && finding.statusNote === PROMOTED}
      minor={isMinor} onRead={id => { void markRead(id) }} note={noteOf(finding.id)} onNoteSaved={noteSaved} />
  }

  const shownMain = main.filter(f => visible(f.productId))
  const shownMinor = minor.filter(f => visible(f.productId))
  const countIn = (id: Id) => main.filter(f => tracksOf(f.productId).some(track => track.id === id)).length
  const finishedAt = brief ? clockTime(brief.createdAt) : null
  const unconfirmedCount = main.filter(f => f.status === 'unconfirmed').length
  const metaParts = brief ? [
    ...finishedAt ? [t('today.finished', { time: finishedAt })] : [],
    counted(t, 'today.products', { count: view.products.length }),
    ...noNews ? [] : [t('today.worth', { count: main.length })],
    ...noNews || main.length === 0 ? [] : [unconfirmedCount > 0 ? t('today.unconfirmed', { count: unconfirmedCount }) : t('today.checked')],
  ] : []

  const notes = brief ? skippedNotes(t, brief.skipped.filter(entry => visible(entry.productId)), id => index.products.get(id)) : []
  const quiet = brief ? brief.quietProductIds.flatMap(id => index.products.get(id) ?? []).filter(p => visible(p.id)) : []

  return <div className="op-page op-today">
    <header className="op-day-head">
      <div className="op-day-titles">
        <h1 className="op-page-title">{heading ? dayTitle(t, heading) : t('nav.today')}</h1>
        {metaParts.length > 0 && <p className="op-day-meta">{metaParts.join(' · ')}</p>}
      </div>
      <div className="op-day-nav">
        {heading && <ExportButton name={dayTitle(t, heading)} />}
        {prevDate !== null && <button type="button" className="op-button" data-size="small"
          onClick={() => { navigate({ page: 'today', date: prevDate }) }}>{t('today.prevDay', { day: dayTitle(t, prevDate, 'today.shortDate') })}</button>}
        {forward && <button type="button" className="op-button" data-size="small" onClick={() => { navigate(forward) }}>
          {forward.date ? t('today.nextDay', { day: dayTitle(t, forward.date, 'today.shortDate') }) : t('today.back')}</button>}
        {canUpdateAll && <button type="button" className="op-button op-update-all" data-size="small" disabled={startingAll || updatingAll !== null}
          aria-busy={startingAll || updatingAll !== null || undefined} onClick={() => { void updateAll() }}>
          {updatingAll ? t('today.updatingAll', { done: updatingAll.done, total: updatingAll.total }) : t('today.updateAll')}</button>}
        {!noNews && <button type="button" className="op-button" data-size="small" disabled={allRead || readingAll} onClick={() => { void readAll() }}>{t('today.readAll')}</button>}
      </div>
    </header>
    {problem && <p className="op-day-problem" role="alert">{problem}</p>}
    {state?.autoPaused && !past && <p className="op-day-note op-paused" role="status" data-export="omit">{t('today.paused')}</p>}
    {/* 「上周回顾已出」 (M3.4): on the day a recap's paragraph was written, quiet day or not. */}
    {view && view.recaps.length > 0 && <p className="op-recaps-out">{t('today.recaps')}{view.recaps.map((r, i) => <span key={r.trackId}>{i > 0 && t('today.list')}
      <button type="button" className="op-link" data-export="keep" onClick={() => { navigate({ page: 'recap', trackId: r.trackId, week: r.week }) }}>{r.track}</button></span>)}</p>}

    {!brief && <p className="op-day-empty">{past ? t('today.noBriefThatDay') : state ? t('today.noBrief', { time: state.runTime }) : t('today.noBriefAnyTime')}</p>}
    {brief && noNews && <p className="op-day-empty">{t('today.noNews')}</p>}
    {brief && !noNews && <>
      {brief.gist && <div className="op-gist"><Tag kind="ai" /><span>{told(t, brief.gist)}</span></div>}
      {state && main.length > 0 && state.tracks.some(entry => entry.products.length > 0) && <div className="op-filter" role="group" aria-label={t('today.filter')}>
        <button type="button" aria-pressed={trackId === null} onClick={() => { setTrackId(null) }}>{t('today.all', { count: main.length })}</button>
        {state.tracks.filter(entry => entry.products.length > 0).map(({ track }) => <button key={track.id} type="button" aria-pressed={trackId === track.id}
          onClick={() => { setTrackId(track.id) }}>{`${track.name} ${countIn(track.id)}`}</button>)}
      </div>}
      {shownMain.length > 0 && <div className="op-cards">{shownMain.map(finding => card(finding))}</div>}
      {shownMinor.length > 0 && <>
        <button type="button" className="op-fold" aria-expanded={minorOpen} onClick={() => { setMinorOpen(open => !open) }}>
          <ChevronIcon size={14} />
          <span>{minorOpen ? t('today.minorHide') : counted(t, 'today.minor', { count: shownMinor.length })}</span>
        </button>
        {minorOpen && <div className="op-cards">{shownMinor.map(finding => card(finding, true))}</div>}
      </>}
    </>}
    {notes.map(line => <p key={line} className="op-day-note">{line}</p>)}
    {!noNews && quiet.length > 0 && <p className="op-quiet">
      <span>{t('today.quiet')}</span>
      {quiet.map(item => <span key={item.id} className="op-quiet-item"><ProductIcon product={item} size={18} /><span>{item.name}</span></span>)}
    </p>}
    <BriefHistory current={brief?.date ?? date ?? state?.todayDate} />
  </div>
}
