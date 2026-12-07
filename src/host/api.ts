/**
 * The panel's API under `/outpost/api/`: the route table (`createApi`) and its contract (`Api`), which the client imports
 * with `import type` only. Each entry names its query, body and response; `:name` segments are the route's params.
 *
 * Rules every route keeps: request bodies are checked with zod (a bad or over-long field is a 400 naming it); an id that
 * names nothing is a 404; a request that cannot be done in the current state is a 409 with a sentence the panel shows.
 */
import { readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { unreadCount } from '../core/brief.ts'
import { localDate, shiftDate } from '../core/calendar.ts'
import { say } from '../core/messages.ts'
import { DEFAULT_DIMENSIONS, slugDimension } from '../core/dimensions.ts'
import { FOLLOWED, hasNameKey, nameKey } from '../core/identity.ts'
import { CLAUDE_CODE, type Billing, type ModelRef } from '../core/models.ts'
import type {
  Axes, Brief, Candidate, CardVersion, Dimension, DimensionKey, Facts, Finding, Id, Landscape, Note, Placement, Product, ProductStatus, Run, RunStatus, Source, Topic, TopicCadence, TopicVersion, Track,
} from '../core/types.ts'
import { NOTE_MAX } from '../core/notes.ts'
import { listModelGroups } from './dsh-model.ts'
import { BASIC_AGENT_PRESET } from './dsh-sessions.ts'
import { startFollowup } from './followup.ts'
import { ApiError, matchRoute, RawReply, type ApiRequestParts } from './http.ts'
import { ICON_TYPES } from './icons.ts'
import { isBaselining } from './jobs/baseline.ts'
import { CHECK_NOT_DONE } from './jobs/daily.ts'
import { startIdentify } from './jobs/identify.ts'
import { AXIS_LABEL_MAX, MAP_MIN_PRODUCTS, mappable, sameAxes } from './jobs/landscape.ts'
import { WEEKLY_REFINE, WEEKLY_SUBJECT, weeklyOffKey, weeklyState, type WeeklyState } from './jobs/weekly.ts'
import { topicSchedule } from './jobs/topic.ts'
import { QUERY_MAX, search, type SearchResults } from './search.ts'
import { composeRecap, weekStart, writeRecap, type RecapView } from './jobs/recap.ts'
import { QUIET_REST_OFF, restingOn } from './jobs/rest.ts'
import { AUTO_PAUSED } from './scheduler.ts'
import type { ClaudeLogin } from './claude-code/env.ts'
import { LAST_COMPLETED } from './scheduler.ts'
import { UI_LANGUAGE } from './titles.ts'
import { startRecommendation } from './jobs/recommend.ts'
import { joinTrack, type Joined } from './join.ts'
import type { Runtime } from './runtime.ts'

// ---- the contract ----

/** One tracked product in the middle column. */
export interface TrackProductView {
  product: Product
  /** It has an unread finding in today's brief (the blue dot). */
  hasNew: boolean
  /** The progress of its baseline while one runs (建档中), else null. */
  progress: Run['progress']
}
export interface TrackView {
  track: Track
  products: TrackProductView[]
  /** Candidates of the track's latest batch that wait to be looked at (not those the user had seen when they started tracking from it; later ones count). */
  candidatesToReview: number
  /** The track's latest recommendation is queued or running: what the panel reads the state quickly for (a track merely being picked is not). */
  recommending: boolean
}
export interface StateView {
  tracks: TrackView[]
  todayDate: string
  /** Unread findings shown in today's brief (the sidebar number): its main list, verified or 「待确认」, not read. */
  todayUnread: number
  todayCostYuan: number
  /** When the daily run is due (`HH:MM`, local), as configured: the page that waits for the first brief names it. */
  runTime: string
  /** A browser provider is registered with DSH's browser use, so pages behind verification walls can be opened. */
  browserAvailable: boolean
  /**
   * The research preset with the browser did not load (its packages are not installed) or clashes with a Playwright browser
   * of the whole profile, so research runs on the preset without one (`Runtime.researchPreset`). With no browser of the
   * profile's either (`browserAvailable` false), 设置 says how to install the browser packages.
   */
  browserMissing: boolean
  /** The user turned the browser fallback off on 设置 (M2.4): research runs on the preset without it. */
  browserOff: boolean
  /** The user turned off `outpost_lookup` on 设置 (M3.1): other chats in DSH cannot look Outpost up. */
  lookupOff: boolean
  /** The user turned off quiet products resting every other day (M3.7). */
  quietRestOff: boolean
  /** Outpost's automatic work is paused on 设置 (M3.9): nothing starts on its own until it is resumed. */
  autoPaused: boolean
  /**
   * Claude Code (M3.10), when research, the check or the brief runs on it, else null: whether `claude` is there, and its
   * login (null when it could not be asked). Never the email or the organization.
   */
  claudeCode: { found: boolean; login: ClaudeLogin | null } | null
  /** 「全部立即更新」 in flight (M3.11): products done of all; null when it is not running. */
  updatingAll: { done: number; total: number } | null
  /** Neither research preset can compose a session (`Runtime.researchPreset`): no research runs at all until it is fixed. */
  researchBroken: boolean
  /** The data directory in use (database, icons, working files), for 设置 to show; it cannot be changed while Outpost runs. */
  dataDir: string
}
export interface BriefView {
  brief: Brief | null
  /**
   * The findings of the brief that are still shown (verified or 「待确认」), main and minor. An id of the brief without a
   * finding here (withdrawn or unproven since) is not shown.
   */
  findings: Finding[]
  /** Every product the brief names: in its findings, quiet or skipped. */
  products: Product[]
  /** The sources of `findings`. */
  sources: Source[]
  /** For each of `findings` that changed the profile, the dimensions it changed (`changedBy`). */
  changed: Record<Id, DimensionKey[]>
  /** The latest earlier day with a brief (「‹ 11-27 周五」), or null. */
  prevDate: string | null
  /** The earliest later day with a brief, or null (M3.5: stepping forward through the history). */
  nextDate: string | null
  /** The user's notes on `findings` (M3.3), by finding. */
  notes: Record<Id, Note>
  /** The weekly recaps whose paragraph was written that day (M3.4): 「上周回顾已出」. */
  recaps: { trackId: Id; track: string; week: string }[]
}
/** One day of the brief's history (M3.5). */
export interface BriefDay { date: string; gist: string; worth: number; minor: number; unread: number }
export interface CandidatesView {
  /** The latest recommendation of the track (its run id), or null when it never had one. */
  batchId: Id | null
  running: boolean
  /** That run's status, and why it was skipped or failed (「今日总预算已用完」, say): what explains an empty list. Null without a run. */
  status: RunStatus | null
  error: string | null
  /** How long the recommendation has run, or ran, in whole seconds. */
  elapsedSec: number
  /**
   * `trackedIn`: the names of the other tracks (archived ones aside) that Outpost already follows the candidate's product
   * in, in the order the tracks are listed: the product itself, or another row that reads alike (`findSameProduct`), tracked,
   * paused or in 建档中. Empty for a product no other track follows. A product runs once a day whatever its tracks.
   * `trackedStatus`: with `trackedIn`, the status of the followed product that 开始跟踪 would put in this track (the
   * candidate's product, or for a candidate row its twin): a paused one neither runs nor gets the missing dimensions. Null
   * when `trackedIn` is empty.
   */
  candidates: (Candidate & { product: Product; trackedIn: string[]; trackedStatus: FollowedStatus | null })[]
}
/** The statuses of a product Outpost follows (`FOLLOWED`). */
export type FollowedStatus = Extract<ProductStatus, 'tracking' | 'paused' | 'baselining'>
export interface ProductView {
  product: Product
  facts: Facts | null
  /** The newest version of each dimension's card. */
  cards: CardVersion[]
  /** Every version of each of the product's dimensions (and of any other dimension it has a card for), oldest first. */
  history: Record<DimensionKey, { version: number; changeNote: string; createdAt: string }[]>
  /** The sources the cards cite. */
  sources: Source[]
  dimensions: Dimension[]
  progress: Run['progress']
  /** The user's own note on the product (M3.3), or null. */
  note: Note | null
}
export type RunRow = Run & { productName: string | null }
/** A track's page (M2.1, design §5.5): its comparison table and its map. */
export interface TrackOverview {
  track: Track
  /** The track's products in its order (tracked, paused, in 建档中), each with its newest card of each of the track's dimensions. */
  products: { product: Product; cards: CardVersion[] }[]
  /** The newest drawing of the map, or null. Its positions may name a product no longer in the track: the page leaves those out. */
  landscape: Landscape | null
  /**
   * Where the products stood in the first drawing of the latest run of drawings on the same axes, and that drawing's date:
   * the map's dashed circles. Null when the newest drawing is that first one.
   */
  since: { date: string; positions: Placement[] } | null
  /** The map is being drawn now. */
  drawing: boolean
  /** How many products the map can place (it needs `MAP_MIN_PRODUCTS`): followed ones with at least one card. */
  mappable: number
  /** The latest drawing ended without a map (skipped, failed, or its answer unusable), and why; null when it drew one. */
  unmapped: { status: RunStatus; error: string | null; at: string | null } | null
  /** Its weekly suggestions (M2.2): on or off, the last and the next. */
  weekly: WeeklyState
  /** Its 专题 (M2.3), oldest first. */
  topics: TopicRow[]
}
/** A 专题 in a list (M2.3): the track page's, a product's 专题 tab. */
export interface TopicRow {
  topic: Topic
  /** The names of its products that still exist, in its order. */
  productNames: string[]
  /** How many versions it has, the day of the first and of the newest, and what the newest changed. */
  versions: number
  first: string | null
  last: string | null
  lastNote: string | null
  /** A round is under way. */
  researching: boolean
  /** The latest round made no version after the newest one: why. */
  problem: string | null
  /** When the next round is due (a weekly topic, or a first round still owed), or null. */
  next: string | null
  /** It made no version three rounds in a row and is not tried again by itself (「立即更新」 still runs one). */
  gaveUp: boolean
}
/** A 专题's own page (M2.3). */
export interface TopicView {
  row: TopicRow
  track: { id: Id; name: string }
  /** Its products that still exist, in its order. */
  products: Product[]
  /** The newest version, or null before the first. */
  version: TopicVersion | null
  /** Every version, newest first: what it changed and when. */
  history: { version: number; changeNote: string; createdAt: string }[]
  /** The sources the newest version's cards cite. */
  sources: Source[]
}
/** The models DSH offers now, for the four model choices of 设置. */
export interface ModelsView {
  /** One group per provider, in DSH's order. */
  groups: {
    provider: string
    /** DSH's name for the provider: the group's title. */
    name: string
    /** How its use is counted: by the price table (`metered`), or ¥0 (`local`, `subscription`). */
    billing: Billing
    models: { id: string; name: string }[]
    /** 「读取失败」 when the provider did not list its models in time, or failed to; `models` is then empty. */
    error: string | null
  }[]
  /** DSH's default model (what research runs on with no model chosen), or null when DSH cannot say. */
  defaultModel: ModelRef | null
}

/** The API, route by route. A done run's `error` is a note (it finished, with that remark), not a failure. */
export interface Api {
  'GET health': { response: { ok: true } }
  'GET state': { response: StateView }
  'GET brief': { query?: { date?: string }; response: BriefView }
  /**
   * Every day with a brief, newest first (M3.5, 「往期哨报」): its summary, how many findings it shows (main and minor,
   * those still shown) and how many of the main ones are unread.
   */
  'GET briefs': { response: { days: BriefDay[] } }
  'POST findings/:id/read': { response: { ok: true } }
  /**
   * Writes the user's note on a product or a finding (M3.3); a blank `text` erases it. At most `NOTE_MAX[kind]`
   * characters (400 beyond); 404 when there is no such product or finding.
   */
  'POST notes/:kind/:id': { body: { text: string }; response: { note: Note | null } }
  /** Marks every finding of that day's brief read. */
  'POST brief/read-all': { body: { date: string }; response: { ok: true } }
  /** Creates the track (status `picking`; dimensions: the six defaults, then the custom ones) and starts its recommendation. */
  'POST tracks': { body: { name: string; brief: string; extraDimensions: string[] }; response: { trackId: Id; batchId: Id } }
  /**
   * `extraDimensions` replaces the custom dimensions (the six defaults stay as the track has them); a label the track keeps
   * keeps its key. `dimensions` (M1.5, not with `extraDimensions`) is the whole list instead, in its order: an entry with a
   * `key` is one of the track's dimensions, renamed if its label changed (its cards stay); one without is a new one; a
   * dimension left out is removed (its cards stay stored, out of sight). At least one; a label twice, or a key the track
   * does not have, is a 400. A dimension added is filled in at once for the track's tracked products that lack its card:
   * `toppedUp` is how many products that is.
   */
  'PATCH tracks/:id': { body: { name?: string; brief?: string; extraDimensions?: string[]; dimensions?: { key?: DimensionKey; label: string }[] }; response: Track & { toppedUp: number } }
  /**
   * Deletes the track (M1.5): its products that no other track has are erased with it (`Repo.deleteProduct`), the others
   * only leave it; its candidates go, its runs stay. `deletedProducts` is how many products Outpost followed that were
   * erased. 409 while the track's recommendation or a confirmation of a product for it runs, and while one of the
   * products to erase has work in flight.
   */
  'POST tracks/:id/delete': { response: { ok: true; deletedProducts: number } }
  /** A new batch, with the user's one-sentence adjustment; 409 while the previous one still runs. */
  'POST tracks/:id/recommend': { body?: { refine?: string }; response: { batchId: Id } }
  'GET tracks/:id/candidates': { response: CandidatesView }
  'GET tracks/:id/overview': { response: TrackOverview }
  /**
   * The track's weekly recap (M3.4) of the week `week` is in (its Monday is used); without `week`, last week's, or this
   * week's when the track is newer than last week. A week after this one is this one.
   */
  'GET tracks/:id/recap': { query?: { week?: string }; response: RecapView }
  /**
   * Draws the track's map now (M2.1), in the background: the page reads `drawing` until it is over. With `axes` (换轴),
   * the map is drawn on those, and its dashed circles start again from this drawing. It costs one call to the brief's
   * model, held to the day's budget. 409 while it is being drawn, for an archived track, and with fewer than two products
   * to place.
   */
  'POST tracks/:id/map': { body?: { axes?: Axes }; response: { ok: true } }
  /**
   * 「这批都不要」 (M2.2): the candidates of the batch the 候选推荐 page shows count as looked at, so that they no longer
   * wait (`candidatesToReview`), without starting to follow any. 409 for a track still being picked (that page is where
   * its products come from).
   */
  'POST tracks/:id/dismiss': { response: { ok: true } }
  /**
   * Starts a 专题 (M2.3) on the track: the question, 1–8 of its products, once or weekly. Its first round starts at once,
   * in the background (a research session and a check, held to the day's budget). 409 for a track not started.
   */
  'POST tracks/:id/topics': { body: { question: string; productIds: Id[]; cadence: TopicCadence }; response: { topicId: Id } }
  'GET topics/:id': { response: TopicView }
  /** A new round now (立即更新); 409 while one is under way. */
  'POST topics/:id/update': { response: { ok: true } }
  'PATCH topics/:id': { body: { cadence: TopicCadence }; response: Topic }
  /** Erases the topic, its versions and their sources; 409 while a round is under way. */
  'POST topics/:id/delete': { response: { ok: true } }
  /** The 专题 about the product, oldest first (its 专题 tab). */
  'GET products/:id/topics': { response: { topics: TopicRow[] } }
  /** Turns the browser fallback on or off (设置, M2.4); it is on unless turned off. */
  'POST browser': { body: { on: boolean }; response: { ok: true } }
  /** Offers `outpost_lookup` to the other chats in DSH, or takes it back (设置, M3.1); it is offered unless turned off. */
  'POST lookup': { body: { on: boolean }; response: { ok: true } }
  /** Lets quiet products rest every other day, or not (设置, M3.7); they rest unless turned off. */
  'POST quietRest': { body: { on: boolean }; response: { ok: true } }
  /** `on`: pause Outpost's automatic work (M3.9); off resumes it, and a day whose run time has passed runs within a minute. */
  'POST autoPause': { body: { on: boolean }; response: { ok: true } }
  /** The tracks in the order the user dragged them into (M2.4): those named first, in that order; the rest after. */
  'POST tracks/reorder': { body: { trackIds: Id[] }; response: { ok: true } }
  /** The track's products in the order the user dragged them into (M2.4), likewise. */
  'POST tracks/:id/reorder': { body: { productIds: Id[] }; response: { ok: true } }
  /** The panel's language (`zh` for Chinese, else English), in which the sessions Outpost opens are named (src/host/titles.ts). */
  'POST language': { body: { language: string }; response: { ok: true } }
  /** Turns the track's weekly suggestions (M2.2) on or off; they are on unless turned off. */
  'POST tracks/:id/weekly': { body: { on: boolean }; response: WeeklyState }
  /**
   * The track becomes `active`, the chosen products join it, and those new to Outpost are baselined (建档中); a tracked one
   * that the track gives dimensions it lacks gets their cards at once.
   */
  'POST tracks/:id/start': { body: { candidateIds: Id[] }; response: { ok: true } }
  /**
   * Adds a product to the track by its name (and official site, if known). When exactly one product Outpost follows has
   * that name (`findFollowedByName`: width, case, spaces and punctuation aside), it joins at once, as 开始跟踪 joins it,
   * without a run: `linked` is its id and `status` how it stands (a tracked one gets the cards of the dimensions this track
   * adds; a paused one stays paused, with nothing filled in); `already` says it was in the track before, and nothing
   * changed. Otherwise a confirmation starts (`identify`, see `startIdentify`), and `runId` is its run: once over, the run
   * names the product that joined (`productId`), or says why none did (`error`). While a confirmation of the same name
   * (by `nameKey`) for the track is queued or running, `runId` is that one and nothing new starts. A blank official site is
   * one not given. 409 「这个赛道已归档」 for an archived track.
   */
  'POST tracks/:id/add-product': { body: { name: string; officialUrl?: string }; response: { linked: Id; status: FollowedStatus; already?: true } | { runId: Id } }
  /**
   * 「也加到其他赛道」: the product joins the track and stays in its others, as `POST tracks/:id/start` joins a product that
   * is followed already (`joinTrack`): its dossier and history are kept and only the cards for what the track adds are
   * asked for, at once, after its daily run or baseline if one is in flight. `toppedUp` is how many cards that is (0: none,
   * and none for a paused product, which is linked as it is). The product runs once a day however many tracks it is in.
   * 409 for a product that is not followed, a track that is unknown or archived, and a product that is in the track already.
   */
  'POST products/:id/link': { body: { trackId: Id }; response: { toppedUp: number } }
  /**
   * 「从X拿掉」: the product leaves the track. Its cards and their history stay stored, so nothing is lost; the product
   * page shows only the dimensions that some track the product is still in lists, so the cards of a dimension only that
   * track had are hidden, and show again if the product joins a track that lists the dimension. 409 when no other track
   * that is on (not archived) would keep it (「这是它唯一的赛道。不想跟了就用「暂停跟踪」。」), and for a track the product is
   * not in.
   */
  'POST products/:id/unlink': { body: { trackId: Id }; response: { ok: true } }
  /**
   * 「移到其他赛道」: `link` to `to` and `unlink` from `from`, in one transaction (the joining first, so that a failure
   * leaves the product in `from`). The answer and the 409s are `link`'s (an unknown, archived or already-joined `to`, a
   * product that is not followed), and 409 too for a `from` the product is not in. There is no 「唯一的赛道」 refusal as
   * `unlink` has: the product is in `to`, which is not archived, when it leaves `from`. What `unlink` says of the cards
   * of a dimension only `from` had holds here too: kept, hidden on the product page, shown again by a track that lists
   * them. A paused product stays paused.
   */
  'POST products/:id/move': { body: { from: Id; to: Id }; response: { toppedUp: number } }
  'GET products/:id': { response: ProductView }
  /** The product's findings, newest first: verified, 「待确认」 and unproven ones (not those unchecked or withdrawn). */
  'GET products/:id/findings': { response: { findings: Finding[]; sources: Source[]; changed: Record<Id, DimensionKey[]>; notes: Record<Id, Note> } }
  /**
   * Pauses or resumes, sets the product's own budget, and (M1.5) renames it or sets its official sites. A name and company
   * that read as those of another product Outpost follows (`findSameProduct`) are a 409 (「已经有一个X在跟踪了」); a row
   * that is only a recommendation of that very name merges into this product. `officialDomains` takes web addresses or
   * domains and keeps their host names (lower case, without `www.`); one that is neither is a 400.
   */
  'PATCH products/:id': { body: { status?: 'tracking' | 'paused'; dailyBudgetYuan?: number | null; name?: string; company?: string; officialDomains?: string[] }; response: Product }
  /**
   * Erases the product and everything about it (`Repo.deleteProduct`, M1.5); its runs stay. 409 while it has work in flight
   * (a baseline, daily run or check, queued or running).
   */
  'POST products/:id/delete': { response: { ok: true } }
  /**
   * 「全部立即更新」 (M3.11): 「立即更新」 of every tracked product at once (the paused not), then the day's brief anew;
   * answers at once with how many products it covers. Asked again while it runs, it is the same round.
   */
  'POST update-all': { response: { total: number } }
  /** 「立即更新」: answers at once with the run it started (a baseline first, if a card is missing), or the one in flight. */
  'POST products/:id/update-now': { response: { runId: Id } }
  /** The icon's bytes, for `<img src="/outpost/api/icons/<id>">` (not for `call`); 404 when there is none. */
  'GET icons/:productId': { response: Blob }
  /** Opens the 追问 chat in DSH; the panel then opens the session. */
  'POST followup': { body: { findingId: Id }; response: { sessionId: string } }
  /** The runs of the last `days` days (today counts as one), newest first. */
  'GET runs': { query?: { days?: number }; response: { runs: RunRow[] } }
  /**
   * The panel's search (M3.2): followed products, tracks, dossier cards, findings and topics holding every word of `q`
   * (at most `QUERY_MAX` characters; blank finds nothing), each with a snippet. 400 for a longer query.
   */
  'GET search': { query: { q: string }; response: SearchResults }
  /**
   * Runs a failed run's work again and answers with the new run: a failed check of a tracked product, or its update that
   * failed only because the check did not finish, as that check alone, for its day. 409 「已经重新跑过了」 when that work was done again since (a later run of the same work, a finished
   * update of the product that day, a newer batch of the track).
   */
  'POST runs/:id/retry': { response: { runId: Id } }
  /**
   * The providers of DSH with their models, asked anew each time (each within 5 seconds), and DSH's default model. A model
   * saved in the configuration that is missing here is not changed; 设置 marks it 「当前不可用」.
   */
  'GET models': { response: ModelsView }
}

type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
/** The `:name` params of a route, by name. */
export type RouteParams<K extends keyof Api> = Params<Path<K>>
/** What a caller passes for a route: its params, and its `query` and `body` if it has them. */
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']

/**
 * Claude Code as a group of 设置's model lists (M3.10): the user's own `claude`, on their Claude plan (¥0 to Outpost), with
 * the models Claude Code names; a note instead when `claude` is not there (it can still be chosen; its runs then fail).
 */
export function claudeCodeGroup(found: boolean): ModelsView['groups'][number] {
  return {
    provider: CLAUDE_CODE, name: 'Claude Code', billing: 'subscription',
    models: [{ id: 'sonnet', name: 'Sonnet' }, { id: 'opus', name: 'Opus' }, { id: 'haiku', name: 'Haiku' }],
    error: found ? null : say('claudeMissing'),
  }
}

// ---- limits ----

const MAX_NAME = 20
/** A product's name, as the agent may hand one in (`outpost_submit_candidate`). */
const MAX_PRODUCT_NAME = 30
const MAX_URL = 500
const MAX_BRIEF = 100
const MAX_REFINE = 60
const MAX_DIMENSION_LABEL = 20
/** Custom dimensions per track: with the six defaults, a track has at most 20 (as many as a finding may name). */
const MAX_EXTRA_DIMENSIONS = 14
/** Dimensions of a track in all: the six defaults and the custom ones. */
const MAX_DIMENSIONS = DEFAULT_DIMENSIONS.length + MAX_EXTRA_DIMENSIONS
/** Official sites of a product. */
const MAX_SITES = 5
const MAX_START = 100
const MAX_RUN_DAYS = 90

const text = (max: number) => z.string().trim().max(max)
const label = z.string().trim().min(1, '维度名不能为空').max(MAX_DIMENSION_LABEL)
const productName = text(MAX_PRODUCT_NAME).min(1).refine(hasNameKey, '请填产品名')
const NewTrack = z.object({ name: text(MAX_NAME).min(1), brief: text(MAX_BRIEF).default(''), extraDimensions: z.array(label).max(MAX_EXTRA_DIMENSIONS).default([]) })
const TrackPatch = z.object({
  // How many custom ones fit depends on the defaults the track still has (`MAX_DIMENSIONS` in all), checked by the route.
  name: text(MAX_NAME).min(1).optional(), brief: text(MAX_BRIEF).optional(), extraDimensions: z.array(label).max(MAX_DIMENSIONS).optional(),
  dimensions: z.array(z.object({ key: z.string().min(1).max(100).optional(), label })).max(MAX_DIMENSIONS).optional(),
})
const Recommend = z.object({ refine: text(MAX_REFINE).optional() })
const Start = z.object({ candidateIds: z.array(z.string().min(1)).min(1).max(MAX_START) })
const AddProduct = z.object({
  // A name of nothing but spaces and punctuation (「!!!」) is no name: the same complaint as an empty one, before a paid confirmation starts.
  name: productName,
  officialUrl: z.preprocess(value => value === null || (typeof value === 'string' && !value.trim()) ? undefined : value,
    z.string().trim().max(MAX_URL).url({ protocol: /^https?$/, error: 'officialUrl must be an http:// or https:// address' }).optional()),
})
const ProductPatch = z.object({
  status: z.enum(['tracking', 'paused']).optional(), dailyBudgetYuan: z.number().min(0).max(100_000).nullable().optional(),
  name: productName.optional(), company: text(MAX_PRODUCT_NAME).optional(), officialDomains: z.array(z.string().max(MAX_URL)).max(MAX_SITES).optional(),
})
const TrackRef = z.object({ trackId: z.string().min(1) })
const Move = z.object({ from: z.string().min(1), to: z.string().min(1) })
const axisEnd = text(AXIS_LABEL_MAX).min(1, '轴的两端都要写')
const Weekly = z.object({ on: z.boolean() })
const Language = z.object({ language: z.string().max(40) })
const ids = z.array(z.string().min(1)).max(500)
const TrackOrder = z.object({ trackIds: ids })
const ProductOrder = z.object({ productIds: ids })
const MAX_QUESTION = 60
const MAX_TOPIC_PRODUCTS = 8
const cadence = z.enum(['once', 'weekly'])
const NewTopic = z.object({ question: text(MAX_QUESTION).min(1, '请写要深挖的问题'), productIds: z.array(z.string().min(1)).min(1).max(MAX_TOPIC_PRODUCTS), cadence })
const TopicPatch = z.object({ cadence })
const MapRequest = z.object({ axes: z.object({ x: z.object({ low: axisEnd, high: axisEnd }), y: z.object({ low: axisEnd, high: axisEnd }) }).optional() })
const Followup = z.object({ findingId: z.string().min(1) })
const ReadAll = z.object({ date: z.string() })
const NoteBody = z.object({ text: z.string() })

/** `YYYY-MM-DD` naming a day that exists. */
function day(value: string | undefined, field: string): string {
  const m = value === undefined ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null
  if (!m || !d || d.toISOString().slice(0, 10) !== value) throw new ApiError(400, `${field} must be a date written YYYY-MM-DD`)
  return value!
}

/**
 * The host name of an official site as the user wrote it, a web address or a bare domain: lower case, without `www.`, as
 * a recommendation keeps it (`outpost_submit_candidate`). @throws 400 for one that is neither.
 */
function siteHost(raw: string): string {
  const text = raw.trim()
  let url: URL | null = null
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`) } catch { /* said below */ }
  const host = url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.hostname.toLowerCase().replace(/^www\./, '') : ''
  if (!/^[a-z\d-]+(\.[a-z\d-]+)+$/.test(host)) throw new ApiError(400, say('siteInvalid', { site: text }))
  return host
}

/** Why a product cannot be taken out of its only track. */
const ONLY_TRACK = say('onlyTrack')
const isShown = (f: Finding) => f.status === 'verified' || f.status === 'unconfirmed'
const isActive = (r: Run) => r.status === 'queued' || r.status === 'running'
/** Kinds of run that work on one product: what 「立即更新」 and a retry of them start, and wait for. */
const PRODUCT_WORK = new Set<Run['kind']>(['baseline', 'daily', 'verify'])
/**
 * Settings key, per track: the candidates of the latest batch that the user had in front of them when they started tracking
 * from it (`Reviewed`). The ones they passed over are not waiting to be looked at; those the batch's still-running round adds
 * afterwards are, so starting early loses nothing. (A candidate found in the instant between the panel's last read and the
 * click counts as seen: at most one polling interval of candidates.)
 */
const reviewedKey = (trackId: Id) => `reviewedCandidates:${trackId}`
interface Reviewed { batchId: Id; candidateIds: Id[] }

// ---- dimensions ----

const sameLabel = (label: string) => label.normalize('NFKC').trim().toLowerCase()
const DEFAULT_KEYS = new Set(DEFAULT_DIMENSIONS.map(d => d.key))

/**
 * The dimensions of a track: the six defaults, then each custom label once, in the order given. A label that equals one
 * already in the list (ignoring case and width) is that dimension, not another. Each custom one keeps the key the same
 * label has in this track or another track (one dimension, one card, for a product in both); a new one gets
 * `slugDimension` of its label, with `-2`, `-3`… appended while that key is a default's, another dimension's of any
 * track, or one some card was written under (a removed dimension's cards must not turn up under a new label).
 */
function trackDimensions(rt: Runtime, labels: string[], base: readonly Dimension[] = DEFAULT_DIMENSIONS, own: readonly Dimension[] = []): Dimension[] {
  const dimensions: Dimension[] = [...base]
  const labelsHere = new Set(dimensions.map(d => sameLabel(d.label)))
  // The track's own labels first: a label it has keeps its key, whatever another track (renamed since) has under it.
  const keyOfLabel = new Map<string, DimensionKey>(own.map(d => [sameLabel(d.label), d.key]))
  const taken = new Set<DimensionKey>([...DEFAULT_DIMENSIONS.map(d => d.key), ...rt.repo.cardDimensions()])
  for (const track of rt.repo.listTracks()) {
    for (const d of track.dimensions) {
      taken.add(d.key)
      if (!keyOfLabel.has(sameLabel(d.label))) keyOfLabel.set(sameLabel(d.label), d.key)
    }
  }
  const usedHere = new Set(dimensions.map(d => d.key))
  for (const raw of labels) {
    const label = raw.trim()
    if (labelsHere.has(sameLabel(label))) continue
    labelsHere.add(sameLabel(label))
    let key = keyOfLabel.get(sameLabel(label))
    if (key === undefined || usedHere.has(key)) {
      const base = slugDimension(label)
      key = base
      for (let n = 2; taken.has(key) || usedHere.has(key); n++) key = `${base}-${n}`
      taken.add(key)
    }
    usedHere.add(key)
    dimensions.push({ key, label })
  }
  return dimensions
}

/**
 * A track's dimensions as the user edited them (`PATCH tracks/:id` with `dimensions`): each entry with a key is one the
 * track has, under its label now; each without is new, and gets the key the same label has elsewhere (a default's, another
 * track's) unless this track uses it already, else `slugDimension` of its label with `-2`, `-3`… while that is taken (as in
 * `trackDimensions`). @throws 400 for none at all, a label twice (case and width aside), and a key the track does not have.
 */
function editedDimensions(rt: Runtime, current: Track, entries: { key?: DimensionKey; label: string }[]): Dimension[] {
  if (!entries.length) throw new ApiError(400, say('dimensionsNeeded'))
  const own = new Set(current.dimensions.map(d => d.key))
  const keyOfLabel = new Map<string, DimensionKey>(DEFAULT_DIMENSIONS.map(d => [sameLabel(d.label), d.key]))
  const taken = new Set<DimensionKey>([...DEFAULT_DIMENSIONS.map(d => d.key), ...rt.repo.cardDimensions()])
  for (const track of rt.repo.listTracks()) {
    for (const d of track.dimensions) {
      taken.add(d.key)
      if (!keyOfLabel.has(sameLabel(d.label))) keyOfLabel.set(sameLabel(d.label), d.key)
    }
  }
  const usedHere = new Set<DimensionKey>()
  for (const entry of entries) {
    if (entry.key === undefined) continue
    if (!own.has(entry.key)) throw new ApiError(400, say('dimensionUnknown', { key: entry.key }))
    if (usedHere.has(entry.key)) throw new ApiError(400, say('dimensionTwice', { label: entry.label.trim() }))
    usedHere.add(entry.key)
  }
  const labels = new Set<string>()
  return entries.map(entry => {
    const label = entry.label.trim()
    if (labels.has(sameLabel(label))) throw new ApiError(400, say('dimensionTwice', { label }))
    labels.add(sameLabel(label))
    if (entry.key !== undefined) return { key: entry.key, label }
    let key = keyOfLabel.get(sameLabel(label))
    if (key === undefined || usedHere.has(key)) {
      const base = slugDimension(label)
      key = base
      for (let n = 2; taken.has(key) || usedHere.has(key); n++) key = `${base}-${n}`
      taken.add(key)
    }
    usedHere.add(key)
    return { key, label }
  })
}

// ---- the routes ----

type Handler<K extends keyof Api> = (req: ApiRequestParts) => Promise<ApiResponse<K> | RawReply> | ApiResponse<K> | RawReply

/**
 * The handler of `registerRoutes` for the panel's API: finds the route of `<METHOD> <path>` (`matchRoute`) and answers it.
 * @param rt - the running Outpost.
 */
export function createApi(rt: Runtime): (route: string, req: ApiRequestParts) => Promise<unknown> {
  const { repo } = rt

  const track = (id: string) => repo.listTracks().find(t => t.id === id) ?? notFound(say('trackNotFound'))
  const product = (id: string) => repo.getProduct(id) ?? notFound(say('productNotFound'))
  const products = (ids: Iterable<Id>) => [...new Set(ids)].flatMap(id => repo.getProduct(id) ?? [])
  /** The newest baseline of the product that still runs: its progress is what 建档中 shows. */
  const progressOf = (productId: Id, active: Run[]) => active.find(r => r.productId === productId && r.kind === 'baseline')?.progress ?? null
  const recommending = (trackId: Id) => { const run = repo.latestRun('recommend', { trackId }); return run !== null && isActive(run) }
  /**
   * Tracked, or in 建档中: what a new dimension is filled in for at once (a baseline running for a product in 建档中 was
   * asked for the dimensions it knew when it started; `topUpNow` asks for the rest once it is over).
   */
  const isWorkedOn = (p: Product) => p.status === 'tracking' || p.status === 'baselining'
  /**
   * The names of the tracks among `others` that follow the product (`trackedIn`): it, or another row that reads alike,
   * tracked, paused or in 建档中, is one of their products. A candidate row of its own for a product tracked elsewhere
   * (「千问Go」 beside 「千问Go!」) is told as that product is. With them, the status of the row 开始跟踪 would link
   * (`trackedStatus`: the product itself, or for a candidate or archived row its twin, as `POST tracks/:id/start` picks it).
   */
  const trackedElsewhere = (p: Product, others: { name: string; products: Set<Id> }[]): { trackedIn: string[]; trackedStatus: FollowedStatus | null } => {
    const twin = repo.findSameProduct(p)
    const followed = [p, twin].flatMap(row => row && FOLLOWED.includes(row.status) ? [row.id] : [])
    const trackedIn = others.filter(other => followed.some(id => other.products.has(id))).map(other => other.name)
    const joining = p.status === 'candidate' || p.status === 'archived' ? twin : p
    const status = joining && FOLLOWED.includes(joining.status) ? joining.status as FollowedStatus : null
    return { trackedIn, trackedStatus: trackedIn.length ? status : null }
  }
  /** The tracks the product is in, in the order they are listed. */
  const tracksOf = (productId: Id) => repo.listTracks().filter(t => repo.productsOfTrack(t.id).some(p => p.id === productId))
  /**
   * The track that `p` may join (`link`, `move`).
   * @throws 409 when the product is not one Outpost follows, or the track is unknown or archived or has the product already.
   */
  const joinableTrack = (p: Product, trackId: Id): Track => {
    if (!FOLLOWED.includes(p.status)) throw new ApiError(409, say('notFollowed'))
    const target = repo.listTracks().find(t => t.id === trackId)
    if (!target) throw new ApiError(409, say('trackNotFound'))
    if (target.status === 'archived') throw new ApiError(409, say('trackArchived'))
    if (repo.productsOfTrack(target.id).some(here => here.id === p.id)) throw new ApiError(409, say('alreadyInTrack'))
    return target
  }
  /** How many cards a product that joined a track is asked for at once: those it lacks, if it is worked on (not paused). */
  const toppedUp = (joined: Joined | undefined) => joined?.work === 'top-up' ? joined.missing.length : 0
  /**
   * Whether the product has work in flight that deleting it must wait for: a run of it queued or running (a 追问 chat
   * aside: it is the user's, and over once opened); the scheduler's own work on it, waiting for its turn included; a
   * baseline between its profile session and its check; or a confirmation of a product added by name, for any track,
   * that handed it in and has not joined it to its track yet.
   */
  const hasWork = (productId: Id, active = repo.activeRuns()) =>
    active.some(r => r.productId === productId && r.kind !== 'followup')
    || repo.topicsOfProduct(productId).some(tp => rt.isResearching(tp.id)) // a 专题 round about it (M2.3)
    || rt.scheduler.isBusy(productId) || isBaselining(rt.jobs.runner, productId)
    || active.some(r => r.kind === 'identify' && r.trackId !== null && repo.listCandidates(r.trackId, r.id).some(c => c.productId === productId))
  /** Removes the icon files of products that were erased (`<icons>/<id>.<type>`); a missing one is no matter. */
  const removeIcons = (ids: Id[]) => rt.background(Promise.all(ids.filter(id => /^[\w-]+$/.test(id))
    .flatMap(id => Object.keys(ICON_TYPES).map(ext => rm(join(rt.iconsDir, `${id}.${ext}`), { force: true })))), 'removing the icons of deleted products')
  /** Whether the product has no card yet for one of `keys`. */
  const lacksCard = (productId: Id, keys: DimensionKey[]) => {
    const have = new Set(repo.latestCards(productId).map(c => c.dimension))
    return keys.some(key => !have.has(key))
  }

  /** Today's brief, and its main findings that are still shown, by id. */
  const today = () => {
    const brief = repo.getBrief(rt.today())
    const shown = new Map<Id, Finding>()
    for (const id of brief?.findingIds ?? []) {
      const f = repo.getFinding(id)
      if (f && isShown(f)) shown.set(id, f)
    }
    return { brief, shown }
  }

  /** A topic as its lists show it (M2.3). */
  const topicRow = (topic: Topic): TopicRow => {
    const rounds = repo.topicVersions(topic.id)
    const finals = rounds.filter(v => v.status === 'final')
    const newest = finals.at(-1)
    const lastRound = rounds.at(-1)
    const researching = rt.isResearching(topic.id)
    const schedule = topicSchedule(repo, topic, rt.today(), repo.getSetting<string>(LAST_COMPLETED) === rt.today())
    return {
      topic,
      productNames: topic.productIds.flatMap(id => repo.getProduct(id)?.name ?? []),
      versions: finals.length,
      first: finals[0]?.createdAt ?? null,
      last: newest?.createdAt ?? null,
      lastNote: newest?.changeNote ?? null,
      researching,
      problem: !researching && lastRound?.status === 'rejected' ? lastRound.changeNote : null,
      next: schedule.next,
      gaveUp: schedule.gaveUp,
    }
  }
  const topic = (id: string) => repo.getTopic(id) ?? notFound(say('topicNotFound'))

  /** The batch the 候选推荐 page shows: the latest recommendation's, even an empty one, else the latest with candidates. */
  const shownBatch = (t: Track): Id | null => repo.latestRun('recommend', { trackId: t.id })?.id ?? repo.latestBatchId(t.id)
  const candidatesToReview = (t: Track): number => {
    const batch = shownBatch(t)
    if (batch === null || t.status === 'archived') return 0
    const reviewed = t.status === 'active' ? repo.getSetting<Reviewed>(reviewedKey(t.id)) : undefined
    const seen = new Set(reviewed?.batchId === batch ? reviewed.candidateIds : [])
    const linked = new Set(repo.productsOfTrack(t.id).map(p => p.id))
    return repo.listCandidates(t.id, batch).filter(c => c.tier !== 'excluded' && !linked.has(c.productId) && !seen.has(c.id)).length
  }

  /**
   * Calls `start` and answers with the first run matching `match` that did not exist before, looking again on each of the
   * next few turns of the event loop (the jobs create their run before their first wait, but some only after a short
   * chain of steps); null if none turns up. Runs dated before `since` (default: yesterday) are not looked at, so work
   * counted toward an earlier day (a brief's summary is dated with the brief) must say so.
   */
  const startedRun = async (match: (r: Run) => boolean, start: () => void, since = shiftDate(rt.today(), -1)): Promise<Id | null> => {
    const before = new Set(repo.listRuns(since).filter(match).map(r => r.id))
    start()
    for (let turn = 0; turn < 50; turn++) {
      const fresh = repo.listRuns(since).filter(r => match(r) && !before.has(r.id))
      if (fresh.length) return fresh.at(-1)!.id // listed newest first: the first one it started
      await new Promise(resolve => setImmediate(resolve))
    }
    return null
  }

  /**
   * Starts work on the product unless some is in flight, and answers with the run in flight, else the first run `start`
   * made, else (a baseline with nothing left to do but settle, say) the product's latest run of that work. Runs dated
   * before `since` (default: yesterday) are not looked at, as in `startedRun`.
   */
  const productWork = async (p: Product, start: () => Promise<unknown>, label: string, since = shiftDate(rt.today(), -1)): Promise<Id> => {
    const ofProduct = (r: Run) => r.productId === p.id && PRODUCT_WORK.has(r.kind)
    const active = repo.activeRuns(p.id).find(ofProduct)
    if (active) return active.id
    const runId = await startedRun(ofProduct, () => { rt.background(start(), label) }, since)
    const latest = runId ?? repo.listRuns(since).find(ofProduct)?.id
    if (latest === undefined) throw new Error(`${label} started no run`)
    return latest
  }
  /** 「立即更新」 of a tracked (or 建档中) product, through the scheduler so that it never runs beside the day's work on it. */
  const updateNow = (p: Product) => productWork(p, () => rt.scheduler.runProductNow(p.id), `update of product ${p.id}`)
  /** The product's baseline again (what it lacks), through the scheduler likewise. */
  const baselineNow = (p: Product) => productWork(p, () => rt.scheduler.baseline([p.id]), `baseline of product ${p.id}`)
  /** The product's check alone, counted toward `date`, through the scheduler likewise (重试 of a failed check). */
  const checkNow = (p: Product, date: string) => {
    const yesterday = shiftDate(rt.today(), -1)
    return productWork(p, () => rt.scheduler.recheck(p.id, date), `check of product ${p.id}`, date < yesterday ? date : yesterday)
  }

  /**
   * Whether the work of a failed run was done again since, so that 重试 would pay for it twice: for a daily update or a
   * check, the product has a daily run of that day that is done, or a later run of the same kind that day (the scheduler
   * tries a failed product once more and resumes an interrupted one; that later run is the one to retry if it failed
   * too); for a recommendation, the track has a newer batch.
   */
  const redone = (run: Run): boolean => {
    if (run.kind === 'recommend' || run.kind === 'landscape' || run.kind === 'recap') return run.trackId !== null && repo.latestRun(run.kind, { trackId: run.trackId })?.id !== run.id
    if (run.kind !== 'daily' && run.kind !== 'verify') return false
    const day = repo.runsOfDate(run.date).filter(r => r.productId === run.productId)
    const later = day.slice(day.findIndex(r => r.id === run.id) + 1)
    return day.some(r => r.kind === 'daily' && r.status === 'done') || later.some(r => r.kind === run.kind)
  }

  /**
   * The dimensions each finding changed (「改了档案：…」, 看改动): those with a card version that rests on it. What the agent
   * says a finding affects (`Finding.dimensions`) is only a claim; an edit the check rejected changed nothing. The ones it
   * names come first, in its order, then the others in the product's order. Findings that changed nothing are left out.
   */
  const changedBy = (findings: Finding[]): Record<Id, DimensionKey[]> => {
    const wanted = new Set(findings.map(f => f.id))
    const found = new Map<Id, Set<DimensionKey>>()
    for (const productId of new Set(findings.map(f => f.productId))) {
      const keys = new Set([...repo.dimensionsOfProduct(productId).map(d => d.key), ...repo.latestCards(productId).map(c => c.dimension)])
      for (const key of keys) {
        for (const version of repo.cardHistory(productId, key)) {
          for (const id of version.findingIds) if (wanted.has(id)) found.set(id, (found.get(id) ?? new Set()).add(key))
        }
      }
    }
    const out: Record<Id, DimensionKey[]> = {}
    for (const f of findings) {
      const keys = found.get(f.id)
      if (!keys) continue
      out[f.id] = [...f.dimensions.filter(key => keys.has(key)), ...[...keys].filter(key => !f.dimensions.includes(key))]
    }
    return out
  }

  const table: { [K in keyof Api]: Handler<K> } = {
    'GET health': () => ({ ok: true }),

    'GET state': async () => {
      const { preset } = await rt.researchPreset()
      const active = repo.activeRuns()
      const { brief, shown } = today()
      const fresh = new Set([...shown.values()].filter(f => !f.read).map(f => f.productId))
      return {
        tracks: repo.listTracks().filter(t => t.status !== 'archived').map(t => ({
          track: t,
          products: repo.productsOfTrack(t.id).map(p => ({ product: p, hasNew: fresh.has(p.id), progress: progressOf(p.id, active) })),
          candidatesToReview: candidatesToReview(t),
          recommending: recommending(t.id),
        })),
        todayDate: rt.today(),
        todayUnread: brief ? unreadCount(brief, shown) : 0,
        todayCostYuan: repo.spentOn(rt.today()),
        runTime: rt.settings().runTime,
        browserAvailable: rt.browserAvailable(),
        browserMissing: preset === BASIC_AGENT_PRESET && !rt.browserTurnedOff(),
        browserOff: rt.browserTurnedOff(),
        lookupOff: rt.lookupTurnedOff(),
        quietRestOff: !restingOn(repo),
        autoPaused: repo.getSetting<boolean>(AUTO_PAUSED) === true,
        claudeCode: await rt.claudeCode(),
        updatingAll: rt.scheduler.updatingAll(),
        researchBroken: preset === null,
        dataDir: rt.dataDir,
      }
    },

    'GET brief': ({ query }) => {
      const date = query.date === undefined ? rt.today() : day(query.date, 'date')
      const brief = repo.getBrief(date)
      const prevDate = repo.previousBriefDate(date)
      const nextDate = repo.nextBriefDate(date)
      const recaps = repo.listRecaps().filter(r => localDate(new Date(r.createdAt)) === date).flatMap(r => {
        const t = repo.listTracks().find(each => each.id === r.trackId)
        return t && t.status !== 'archived' ? [{ trackId: t.id, track: t.name, week: r.week }] : []
      })
      if (!brief) return { brief: null, findings: [], products: [], sources: [], changed: {}, prevDate, nextDate, notes: {}, recaps }
      const findings = [...brief.findingIds, ...brief.minorIds].flatMap(id => repo.getFinding(id) ?? []).filter(isShown)
      return {
        // What the day cost as it stands now: a map drawn, or a topic looked into, after the brief was written counts too.
        brief: { ...brief, costYuan: repo.spentOn(date) },
        findings,
        products: products([...findings.map(f => f.productId), ...brief.quietProductIds, ...brief.skipped.map(s => s.productId)]),
        sources: repo.getSources(findings.flatMap(f => f.sourceIds)),
        changed: changedBy(findings),
        prevDate,
        nextDate,
        notes: Object.fromEntries(repo.notesOf('finding', findings.map(f => f.id))),
        recaps,
      }
    },

    'POST notes/:kind/:id': async req => {
      const kind = req.params.kind
      if (kind !== 'product' && kind !== 'finding') notFound(say('noteSubjectNotFound'))
      if (kind === 'product') product(req.params.id!)
      else if (!repo.getFinding(req.params.id!)) notFound(say('findingNotFound'))
      const { text } = NoteBody.parse(await req.body())
      if ([...text.trim()].length > NOTE_MAX[kind]) throw new ApiError(400, say('noteTooLong', { max: NOTE_MAX[kind] }))
      return { note: repo.setNote(kind, req.params.id!, text) }
    },

    'GET briefs': () => ({
      days: repo.listBriefs().map(brief => {
        const shown = new Map([...brief.findingIds, ...brief.minorIds].flatMap(id => { const f = repo.getFinding(id); return f && isShown(f) ? [[id, f] as const] : [] }))
        return {
          date: brief.date, gist: brief.gist,
          worth: brief.findingIds.filter(id => shown.has(id)).length,
          minor: brief.minorIds.filter(id => shown.has(id)).length,
          unread: unreadCount(brief, shown),
        }
      }),
    }),

    'POST findings/:id/read': ({ params }) => {
      if (!repo.getFinding(params.id!)) notFound(say('findingNotFound'))
      repo.updateFinding(params.id!, { read: true })
      return { ok: true }
    },

    'POST brief/read-all': async req => {
      const date = day(ReadAll.parse(await req.body()).date, 'date')
      const brief = repo.getBrief(date) ?? notFound(say('noBriefThatDay'))
      for (const id of [...brief.findingIds, ...brief.minorIds]) if (repo.getFinding(id)) repo.updateFinding(id, { read: true })
      return { ok: true }
    },

    'POST tracks': async req => {
      const body = NewTrack.parse(await req.body())
      const created = repo.createTrack({ name: body.name, brief: body.brief, dimensions: trackDimensions(rt, body.extraDimensions), status: 'picking' })
      return { trackId: created.id, batchId: await startRecommendation(rt.jobs, created.id) }
    },

    'PATCH tracks/:id': async req => {
      const current = track(req.params.id!)
      const body = TrackPatch.parse(await req.body())
      if (body.dimensions && body.extraDimensions) badRequest('dimensions and extraDimensions cannot both be given')
      // The track's own dimensions are among the keys in use, so a label it keeps keeps its key; its defaults stay as they are.
      const defaults = current.dimensions.filter(d => DEFAULT_KEYS.has(d.key))
      if (body.extraDimensions && defaults.length + body.extraDimensions.length > MAX_DIMENSIONS) badRequest(`at most ${MAX_DIMENSIONS - defaults.length} custom dimensions`)
      const dimensions = body.dimensions ? editedDimensions(rt, current, body.dimensions)
        : body.extraDimensions && trackDimensions(rt, body.extraDimensions, defaults, current.dimensions)
      const updated = repo.updateTrack(current.id, { name: body.name, brief: body.brief, dimensions })
      // The user asked for these: fill them in now (Ruling 25), not after the 7 days that pace automatic top-ups.
      const had = new Set(current.dimensions.map(d => d.key))
      const added = updated.dimensions.filter(d => !had.has(d.key)).map(d => d.key)
      const lacking = added.length ? repo.productsOfTrack(current.id).filter(p => isWorkedOn(p) && lacksCard(p.id, added)).map(p => p.id) : []
      if (lacking.length) rt.background(rt.scheduler.topUpNow(lacking), `top-up of the products of track ${current.id}`)
      return { ...updated, toppedUp: lacking.length }
    },

    'POST tracks/:id/delete': ({ params }) => {
      const t = track(params.id!)
      const active = repo.activeRuns()
      if (active.some(r => r.trackId === t.id && (r.kind === 'recommend' || r.kind === 'identify'))) throw new ApiError(409, say('trackBusy'))
      if (rt.isDrawing(t.id)) throw new ApiError(409, say('mapDrawing')) // the drawing would outlive its track
      if (repo.topicsOfTrack(t.id).some(tp => rt.isResearching(tp.id))) throw new ApiError(409, say('topicBusy'))
      // Those only this track has go with it: none of them may be in the middle of something.
      const busy = repo.productsOfTrack(t.id).find(p => tracksOf(p.id).length === 1 && hasWork(p.id, active))
      if (busy) throw new ApiError(409, say('productBusy', { name: busy.name }))
      const erased = repo.deleteTrack(t.id, [reviewedKey(t.id), weeklyOffKey(t.id)])
      removeIcons(erased.map(p => p.id))
      return { ok: true as const, deletedProducts: erased.filter(p => FOLLOWED.includes(p.status)).length }
    },

    'POST tracks/:id/recommend': async req => {
      const t = track(req.params.id!)
      const { refine } = Recommend.parse(await req.body() ?? {})
      if (recommending(t.id)) throw new ApiError(409, say('recommending'))
      return { batchId: await startRecommendation(rt.jobs, t.id, refine) }
    },

    'GET tracks/:id/recap': ({ params, query }) => {
      const t = track(params.id!)
      const today = rt.today()
      const thisWeek = weekStart(today)
      const lastWeek = shiftDate(thisWeek, -7)
      const asked = query.week === undefined ? (localDate(new Date(t.createdAt)) <= shiftDate(lastWeek, 6) ? lastWeek : thisWeek) : weekStart(day(query.week, 'week'))
      return composeRecap(repo, t, asked > thisWeek ? thisWeek : asked, today)
    },

    'GET tracks/:id/overview': ({ params }) => {
      const t = track(params.id!)
      const keys = new Set(t.dimensions.map(d => d.key))
      const drawings = repo.landscapesOfTrack(t.id)
      const landscape = drawings.at(-1) ?? null
      // The dashed circles: the first of the drawings since the axes last changed.
      let first = landscape
      for (let i = drawings.length - 2; landscape && i >= 0 && sameAxes(drawings[i]!.axes, landscape.axes); i--) first = drawings[i]!
      const last = repo.latestRun('landscape', { trackId: t.id })
      return {
        track: t,
        products: repo.productsOfTrack(t.id).map(product => ({ product, cards: repo.latestCards(product.id).filter(c => keys.has(c.dimension)) })),
        landscape,
        since: landscape && first && first.id !== landscape.id ? { date: first.date, positions: first.positions } : null,
        drawing: rt.isDrawing(t.id),
        mappable: mappable(repo, t).length,
        // A drawing that ended without a map (budget, failure, an answer that could not be used): the page says why.
        unmapped: last && !isActive(last) && last.id !== landscape?.runId && (last.status !== 'done' || last.error !== null)
          ? { status: last.status, error: last.error, at: last.endedAt ?? last.startedAt } : null,
        weekly: weeklyState(repo, t, rt.today(), repo.getSetting<string>(LAST_COMPLETED) === rt.today()),
        topics: repo.topicsOfTrack(t.id).map(topicRow),
      }
    },

    'POST tracks/:id/topics': async req => {
      const t = track(req.params.id!)
      const body = NewTopic.parse(await req.body())
      if (t.status === 'archived') throw new ApiError(409, say('trackArchived'))
      if (t.status !== 'active') throw new ApiError(409, say('dismissNotStarted'))
      const inTrack = new Set(repo.productsOfTrack(t.id).map(p => p.id))
      const productIds = [...new Set(body.productIds)]
      const stranger = productIds.find(id => !inTrack.has(id))
      if (stranger) badRequest(say('topicProductNotInTrack', { id: stranger }))
      const created = repo.createTopic({ trackId: t.id, question: body.question, productIds, cadence: body.cadence })
      rt.background(rt.researchTopic(created.id), `topic ${created.id}`)
      return { topicId: created.id }
    },

    'GET topics/:id': ({ params }) => {
      const tp = topic(params.id!)
      const t = track(tp.trackId)
      const version = repo.latestTopicVersion(tp.id)
      const history = repo.topicVersions(tp.id).filter(v => v.status === 'final').reverse()
        .map(v => ({ version: v.version!, changeNote: v.changeNote, createdAt: v.createdAt }))
      return {
        row: topicRow(tp), track: { id: t.id, name: t.name },
        products: tp.productIds.flatMap(id => repo.getProduct(id) ?? []),
        version, history,
        sources: version ? repo.getSources(version.cards.flatMap(c => c.sourceIds)) : [],
      }
    },

    'POST topics/:id/update': ({ params }) => {
      const tp = topic(params.id!)
      if (track(tp.trackId).status === 'archived') throw new ApiError(409, say('trackArchived'))
      if (rt.isResearching(tp.id)) throw new ApiError(409, say('topicBusy'))
      rt.background(rt.researchTopic(tp.id), `topic ${tp.id}`)
      return { ok: true as const }
    },

    'PATCH topics/:id': async req => {
      const tp = topic(req.params.id!)
      const { cadence: next } = TopicPatch.parse(await req.body())
      return repo.updateTopic(tp.id, { cadence: next })
    },

    'POST topics/:id/delete': ({ params }) => {
      const tp = topic(params.id!)
      if (rt.isResearching(tp.id)) throw new ApiError(409, say('topicBusy'))
      repo.deleteTopic(tp.id)
      return { ok: true as const }
    },

    'GET products/:id/topics': ({ params }) => {
      const p = product(params.id!)
      return { topics: repo.topicsOfProduct(p.id).map(topicRow) }
    },

    'POST tracks/:id/weekly': async req => {
      const t = track(req.params.id!)
      const { on } = Weekly.parse(await req.body())
      repo.setSetting(weeklyOffKey(t.id), on ? undefined : true)
      return weeklyState(repo, t, rt.today(), repo.getSetting<string>(LAST_COMPLETED) === rt.today())
    },

    'POST browser': async req => {
      const { on } = Weekly.parse(await req.body()) // { on: boolean }, as for the weekly suggestions
      await rt.setBrowserFallback(on)
      return { ok: true as const }
    },

    'POST quietRest': async req => {
      const { on } = Weekly.parse(await req.body()) // { on: boolean }
      repo.setSetting(QUIET_REST_OFF, on ? undefined : true)
      return { ok: true as const }
    },

    'POST autoPause': async req => {
      const { on } = Weekly.parse(await req.body()) // { on: boolean }
      repo.setSetting(AUTO_PAUSED, on ? true : undefined)
      return { ok: true as const }
    },

    'POST lookup': async req => {
      const { on } = Weekly.parse(await req.body()) // { on: boolean }
      rt.setLookup(on)
      return { ok: true as const }
    },

    'POST tracks/reorder': async req => {
      const { trackIds } = TrackOrder.parse(await req.body())
      repo.orderTracks(trackIds)
      return { ok: true as const }
    },

    'POST tracks/:id/reorder': async req => {
      const t = track(req.params.id!)
      const { productIds } = ProductOrder.parse(await req.body())
      repo.orderProducts(t.id, productIds)
      return { ok: true as const }
    },

    'POST language': async req => {
      const { language } = Language.parse(await req.body())
      repo.setSetting(UI_LANGUAGE, language.toLowerCase().startsWith('zh') ? 'zh' : 'en')
      return { ok: true as const }
    },

    'POST tracks/:id/dismiss': ({ params }) => {
      const t = track(params.id!)
      if (t.status !== 'active') throw new ApiError(409, say('dismissNotStarted'))
      const batch = shownBatch(t)
      if (batch !== null) {
        const reviewed: Reviewed = { batchId: batch, candidateIds: repo.listCandidates(t.id, batch).map(c => c.id) }
        repo.setSetting(reviewedKey(t.id), reviewed)
      }
      return { ok: true as const }
    },

    'POST tracks/:id/map': async req => {
      const t = track(req.params.id!)
      const { axes } = MapRequest.parse(await req.body() ?? {})
      if (t.status === 'archived') throw new ApiError(409, say('trackArchived'))
      if (rt.isDrawing(t.id)) throw new ApiError(409, say('mapDrawing'))
      if (mappable(repo, t).length < MAP_MIN_PRODUCTS) throw new ApiError(409, say('mapNeedsProducts'))
      rt.background(rt.drawMap(t.id, axes ?? null), `map of track ${t.id}`)
      return { ok: true as const }
    },

    'GET tracks/:id/candidates': ({ params }) => {
      const t = track(params.id!)
      const run = repo.latestRun('recommend', { trackId: t.id })
      const batchId = shownBatch(t)
      const started = run?.startedAt ? Date.parse(run.startedAt) : NaN
      const ended = run?.endedAt ? Date.parse(run.endedAt) : rt.clock.now().getTime()
      // The products of every other track that is still on (the scheduler skips an archived one), in the order they are listed.
      const elsewhere = repo.listTracks().filter(other => other.id !== t.id && other.status !== 'archived')
        .map(other => ({ name: other.name, products: new Set(repo.productsOfTrack(other.id).map(item => item.id)) }))
      return {
        batchId,
        running: run !== null && isActive(run),
        status: run?.status ?? null,
        error: run?.error ?? null,
        elapsedSec: Number.isNaN(started) ? 0 : Math.max(0, Math.floor((ended - started) / 1000)),
        candidates: batchId === null ? [] : repo.listCandidates(t.id, batchId).flatMap(c => {
          const p = repo.getProduct(c.productId)
          return p ? [{ ...c, product: p, ...trackedElsewhere(p, elsewhere) }] : []
        }),
      }
    },

    'POST tracks/:id/start': async req => {
      const t = track(req.params.id!)
      const { candidateIds } = Start.parse(await req.body())
      const ofTrack = new Map(repo.listCandidates(t.id).map(c => [c.id, c]))
      const chosen = [...new Set(candidateIds)].map(id => ofTrack.get(id) ?? badRequest(say('candidateNotOfTrack', { id })))
      const picked = new Set(chosen.map(c => c.id))
      for (const batch of new Set(chosen.map(c => c.batchId)))
        for (const c of repo.listCandidates(t.id, batch)) repo.setCandidateSelected(c.id, picked.has(c.id))
      repo.updateTrack(t.id, { status: 'active' })
      const latest = repo.latestBatchId(t.id)
      if (latest !== null && chosen.some(c => c.batchId === latest)) {
        const reviewed: Reviewed = { batchId: latest, candidateIds: repo.listCandidates(t.id, latest).map(c => c.id) }
        repo.setSetting(reviewedKey(t.id), reviewed)
      }
      // The products join as `joinTrack` says: a twin followed elsewhere instead of the candidate's own row, baselines for
      // the new ones, the missing cards at once for the followed ones.
      joinTrack(rt, t.id, chosen.map(c => c.productId))
      return { ok: true }
    },

    'POST tracks/:id/add-product': async req => {
      const t = track(req.params.id!)
      const { name, officialUrl } = AddProduct.parse(await req.body())
      if (t.status === 'archived') throw new ApiError(409, say('trackArchived'))
      const followed = repo.findFollowedByName(name)
      if (followed.length === 1) {
        const p = followed[0]!
        if (repo.productsOfTrack(t.id).some(here => here.id === p.id)) return { linked: p.id, status: p.status as FollowedStatus, already: true as const }
        const [joined] = joinTrack(rt, t.id, [p.id])
        return { linked: joined!.productId, status: joined!.status as FollowedStatus }
      }
      // Not followed, or the name alone cannot say which (the same name at two companies): confirm it first, unless that
      // is already being done (a second click).
      const key = nameKey(name)
      const confirming = repo.activeRuns().find(r => r.kind === 'identify' && r.trackId === t.id && r.subject !== null && nameKey(r.subject) === key)
      if (confirming) return { runId: confirming.id }
      return { runId: await startIdentify({ ...rt.jobs, scheduler: rt.scheduler }, t.id, { name, officialUrl: officialUrl ?? null }) }
    },

    'POST products/:id/link': async req => {
      const p = product(req.params.id!)
      const { trackId } = TrackRef.parse(await req.body())
      const target = joinableTrack(p, trackId)
      return { toppedUp: toppedUp(joinTrack(rt, target.id, [p.id])[0]) }
    },

    'POST products/:id/unlink': async req => {
      const p = product(req.params.id!)
      const { trackId } = TrackRef.parse(await req.body())
      const tracks = tracksOf(p.id)
      if (!tracks.some(t => t.id === trackId)) throw new ApiError(409, say('notInTrack'))
      // A track that is archived keeps nothing running: leaving the product there alone is leaving it in none.
      if (!tracks.some(t => t.id !== trackId && t.status !== 'archived')) throw new ApiError(409, ONLY_TRACK)
      repo.unlinkProduct(trackId, p.id)
      return { ok: true }
    },

    'POST products/:id/move': async req => {
      const p = product(req.params.id!)
      const { from, to } = Move.parse(await req.body())
      const target = joinableTrack(p, to)
      if (!tracksOf(p.id).some(t => t.id === from)) throw new ApiError(409, say('notInTrack'))
      return { toppedUp: toppedUp(joinTrack(rt, target.id, [p.id], from)[0]) }
    },

    'GET products/:id': ({ params }) => {
      const p = product(params.id!)
      const cards = repo.latestCards(p.id)
      const dimensions = repo.dimensionsOfProduct(p.id)
      const keys = new Set([...dimensions.map(d => d.key), ...cards.map(c => c.dimension)])
      return {
        product: p,
        facts: repo.latestFacts(p.id),
        cards,
        history: Object.fromEntries([...keys].map(key =>
          [key, repo.cardHistory(p.id, key).map(v => ({ version: v.version, changeNote: v.changeNote, createdAt: v.createdAt }))])),
        sources: repo.getSources(cards.flatMap(c => c.sourceIds)),
        dimensions,
        progress: progressOf(p.id, repo.activeRuns(p.id)),
        note: repo.getNote('product', p.id),
      }
    },

    'GET products/:id/findings': ({ params }) => {
      const p = product(params.id!)
      const findings = repo.findingsOfProduct(p.id).filter(f => f.status !== 'pending' && f.status !== 'withdrawn')
      return { findings, sources: repo.getSources(findings.flatMap(f => f.sourceIds)), changed: changedBy(findings), notes: Object.fromEntries(repo.notesOf('finding', findings.map(f => f.id))) }
    },

    'PATCH products/:id': async req => {
      const p = product(req.params.id!)
      const body = ProductPatch.parse(await req.body())
      // Everything that may be refused is looked at first, so a refused change leaves the product as it was.
      if (body.status !== undefined && body.status !== p.status && p.status !== 'tracking' && p.status !== 'paused') throw new ApiError(409, say('pauseAfterBaseline'))
      const name = body.name ?? p.name
      const company = body.company?.trim() ?? p.company
      const renamed = name !== p.name || company !== p.company
      // Another product Outpost follows that reads the same is a clash to refuse (deleting one of them is the merge); a
      // recommendation's row of exactly that name merges into this one (`renameProduct`).
      const twin = renamed ? repo.findSameProduct({ ...p, name, company }) : null
      if (twin) throw new ApiError(409, say('nameTaken', { name: twin.name }))
      const sites = body.officialDomains && [...new Set(body.officialDomains.filter(site => site.trim()).map(siteHost))]
      const merged = repo.atomic(() => {
        if (body.status !== undefined && body.status !== p.status) repo.setProductStatus(p.id, body.status)
        if (body.dailyBudgetYuan !== undefined) repo.setProductBudget(p.id, body.dailyBudgetYuan)
        if (sites) repo.setOfficialDomains(p.id, sites)
        return renamed ? repo.renameProduct(p.id, name, company) : []
      })
      removeIcons(merged.map(row => row.id))
      return repo.getProduct(p.id)!
    },

    'POST products/:id/delete': ({ params }) => {
      const p = product(params.id!)
      if (hasWork(p.id)) throw new ApiError(409, say('productBusy', { name: p.name }))
      repo.deleteProduct(p.id)
      removeIcons([p.id])
      return { ok: true as const }
    },

    'POST update-all': () => {
      rt.background(rt.scheduler.updateAll(), 'update of all products')
      return { total: rt.scheduler.updatingAll()?.total ?? 0 }
    },

    'POST products/:id/update-now': async ({ params }) => {
      const p = product(params.id!)
      if (p.status !== 'tracking' && p.status !== 'baselining') throw new ApiError(409, say('resumeFirst'))
      return { runId: await updateNow(p) }
    },

    'GET icons/:productId': async ({ params }) => {
      const p = product(params.productId!)
      // Only `<icons>/<id>.<kept type>`, whatever the stored path says: nothing outside the icons folder is ever read.
      const name = p.iconPath === null ? null : basename(p.iconPath)
      const ext = name?.startsWith(`${p.id}.`) ? name.slice(p.id.length + 1) : null
      const type = ext !== null && Object.hasOwn(ICON_TYPES, ext) ? ICON_TYPES[ext]! : null
      if (type === null || !/^[\w-]+$/.test(p.id)) notFound(say('noIcon'))
      let bytes: Buffer
      try { bytes = await readFile(join(rt.iconsDir, `${p.id}.${ext}`)) }
      catch { notFound(say('noIcon')) }
      return new RawReply(bytes, { 'content-type': type, 'cache-control': 'max-age=86400' })
    },

    'POST followup': async req => {
      const { findingId } = Followup.parse(await req.body())
      if (!repo.getFinding(findingId)) notFound(say('findingNotFound'))
      return startFollowup({ repo, driver: rt.driver, clock: rt.clock, icons: rt.icons, settings: () => rt.settings() }, findingId)
    },

    'GET models': async () => ({ groups: [...await listModelGroups(rt.ctx.llm), claudeCodeGroup(rt.claudeFound())], defaultModel: rt.defaultModel() }),

    'GET search': ({ query }) => {
      const q = String(query.q ?? '').trim()
      if (q.length > QUERY_MAX) throw new ApiError(400, `q must be at most ${QUERY_MAX} characters`)
      return search(repo, q)
    },

    'GET runs': ({ query }) => {
      const days = query.days === undefined ? 7 : Number(query.days)
      if (!Number.isInteger(days) || days < 1 || days > MAX_RUN_DAYS) throw new ApiError(400, `days must be a whole number from 1 to ${MAX_RUN_DAYS}`)
      const names = new Map<Id, string>()
      const nameOf = (id: Id | null) => {
        if (id === null) return null
        if (!names.has(id)) names.set(id, repo.getProduct(id)?.name ?? '')
        return names.get(id) || null
      }
      return { runs: repo.listRuns(shiftDate(rt.today(), 1 - days)).map(r => ({ ...r, productName: nameOf(r.productId) })) }
    },

    'POST runs/:id/retry': async ({ params }) => {
      const run = repo.getRun(params.id!) ?? notFound(say('runNotFound'))
      if (run.status !== 'failed') throw new ApiError(409, say('retryFailedOnly'))
      if (redone(run)) throw new ApiError(409, say('alreadyRetried'))
      switch (run.kind) {
        case 'recommend': {
          if (!run.trackId) throw new ApiError(409, say('recommendNoTrack'))
          const t = track(run.trackId)
          if (recommending(t.id)) throw new ApiError(409, say('recommending'))
          // A weekly round is asked again for what is new only (M2.2).
          return { runId: await (run.subject === WEEKLY_SUBJECT ? startRecommendation(rt.jobs, t.id, WEEKLY_REFINE, WEEKLY_SUBJECT) : startRecommendation(rt.jobs, t.id)) }
        }
        case 'baseline': case 'daily': case 'verify': {
          const p = product(run.productId ?? '')
          if (p.status !== 'tracking' && p.status !== 'baselining') throw new ApiError(409, say('resumeFirst'))
          // A failed baseline is retried as one (for a tracked product too: the 7-day limit on top-ups is for the daily
          // runs, not for the user asking); a failed update as 「立即更新」, which re-baselines a product in 建档中; a failed
          // check of a tracked product, or an update that failed only because its check did not finish (「核查没有完成：」),
          // as that check alone, for its day (the research it would check is already in).
          if (run.kind === 'baseline') return { runId: await baselineNow(p) }
          const checkOnly = run.kind === 'verify' || run.error?.startsWith(CHECK_NOT_DONE) === true
          return { runId: await (checkOnly && p.status === 'tracking' ? checkNow(p, run.date) : updateNow(p)) }
        }
        case 'synthesize': {
          // The model is asked only when the day has something to sum up; with nothing, the brief is rewritten all the same.
          const yesterday = shiftDate(rt.today(), -1)
          const runId = await startedRun(r => r.kind === 'synthesize' && r.date === run.date,
            () => { rt.background(rt.scheduler.rewriteBrief(run.date), `brief of ${run.date}`) },
            run.date < yesterday ? run.date : yesterday) // its new run is dated with the brief, days ago perhaps
          return { runId: runId ?? run.id }
        }
        case 'landscape': {
          // Drawn again on the map's own axes (the axes of a failed 换轴 are not kept: they are asked for again).
          const t = track(run.trackId ?? '')
          if (t.status === 'archived') throw new ApiError(409, say('trackArchived'))
          if (rt.isDrawing(t.id)) throw new ApiError(409, say('mapDrawing'))
          if (mappable(repo, t).length < MAP_MIN_PRODUCTS) throw new ApiError(409, say('mapNeedsProducts'))
          const runId = await startedRun(r => r.kind === 'landscape' && r.trackId === t.id, () => { rt.background(rt.drawMap(t.id), `map of track ${t.id}`) })
          return { runId: runId ?? run.id }
        }
        case 'recap': {
          // The week before the one the run was in: the paragraph it was writing; once one is kept, nothing is left to do.
          const t = track(run.trackId ?? '')
          if (t.status === 'archived') throw new ApiError(409, say('trackArchived'))
          // The week the run was writing (kept in `subject`); an older run without it: the week before its day.
          const week = run.subject && /^\d{4}-\d{2}-\d{2}$/.test(run.subject) ? run.subject : shiftDate(weekStart(run.date), -7)
          if (repo.getRecap(t.id, week)) throw new ApiError(409, say('alreadyRetried'))
          const runId = await startedRun(r => r.kind === 'recap' && r.trackId === t.id, () => { rt.background(writeRecap(rt.briefs, t.id, week, rt.today()), `weekly recap of track ${t.id}`) })
          return { runId: runId ?? run.id }
        }
        case 'followup':
          throw new ApiError(409, say('followupNoRetry'))
        default:
          throw new ApiError(409, say('noRetry'))
      }
    },
  }

  const routes = Object.entries(table).map(([key, handler]) => {
    const [method, pattern] = key.split(' ') as [string, string]
    return { method, pattern, handler: handler as (req: ApiRequestParts) => unknown }
  })
  return async (route, req) => {
    const space = route.indexOf(' ')
    const method = route.slice(0, space)
    const path = route.slice(space + 1)
    for (const r of routes) {
      if (r.method !== method) continue
      const params = matchRoute(r.pattern, path)
      if (params) return r.handler({ ...req, params })
    }
    throw new ApiError(404, 'Unknown operation')
  }
}

function notFound(message: string): never { throw new ApiError(404, message) }
function badRequest(message: string): never { throw new ApiError(400, message) }
