/**
 * Runtime takeover of the official `/` skill source (issue #14).
 *
 * The picker upgrades the official `/` completion from prefix matching to
 * fuzzy + pinyin matching. Until 0.5.14 that was done by rewriting the official
 * `@deepseek-ai/dsh-client-ui-skill/lib/client.js` **file** on disk — which
 * silently stops working whenever that file is not an ordinary writable file:
 * a packaged desktop build keeps it inside `resources/app.asar`, pnpm
 * hardlinks it into a shared store, or a profile's copy is a dangling symlink
 * after the app moves. Every one of those cases produced the same invisible
 * failure: the patch "succeeded" on a copy nothing was serving.
 *
 * This module takes the other road. `@deepseek-ai/dsh-client-ui-input-trigger`
 * publishes its trigger-source registry through the public `inputTriggers`
 * service:
 *
 *   sources: (trigger) => live.sources.filter(s => s.trigger === trigger)...
 *   all:     () => live.sources
 *
 * Those hand back the **live source objects**, and the slash menu reads
 * `source.candidates` at invocation time rather than capturing it at
 * registration. So the picker can wrap that one method and own the matching
 * behaviour without touching a single file, on every install shape at once.
 *
 * What this module deliberately does NOT do: register a second source for
 * `/skill`. The registry rejects duplicate `(trigger, name)` pairs outright
 * (`slash source "/skill" is already registered`), which is why an earlier
 * version of this plugin tried — and abandoned — the parallel-source approach.
 * Wrapping the existing source is the supported way in.
 *
 * @module dsh-skill-picker/client/slash-source
 */

/** Marker recorded on a wrapped source, so re-installing is a no-op. */
const WRAPPED = '__dshSkillPickerWrappedCandidates'

/** Identity of the official skill source inside the trigger registry. */
export const SKILL_SOURCE = { trigger: '/', name: 'skill' }

/** Whether this source already carries the picker's wrapper. */
export function isSkillSourceWrapped(source) {
  return source !== null && typeof source === 'object' && source[WRAPPED] === true
}

/** Set once the runtime takeover is live; read by the ⚡ panel footer. */
let enhancementMode

/** The source the takeover wrapped, so the catalogue can be primed ahead of time. */
let takenOverSource

/** The Session the picker last asked us to prime; consumed when the takeover lands. */
let pendingSessionId

/** Background prime hook for the active wrapper's cross-project borrow cache. */
let activeBorrowPrime

const BORROW_SECTION_LABEL = '跨项目借用（仅本轮生效）'
const MAX_BORROW_CANDIDATES = 20
const BORROW_BASE_TTL_MS = 30000
const BORROW_QUERY_TTL_MS = 10000
const BORROW_DEBOUNCE_MS = 180
const MAX_SLASH_DESCRIPTION_CHARS = 160

/**
 * Format the secondary line shown for a `/` skill candidate.
 *
 * Prefers the Chinese one-liner but keeps a leading rating tier and an optional
 * scope prefix (`跨项目 · `). Falls back to the original description when no
 * Chinese summary exists, never repeats identical text, and clamps the result
 * so a single candidate cannot blow up the `/` popup.
 *
 * Pure: used both for cross-project borrow candidates and for enriching local
 * candidates with catalogue metadata.
 */
export function formatSlashSkillDescription({
  ratingTier,
  ratingScore,
  oneLiner,
  description,
  prefix,
  maxLength,
} = {}) {
  void ratingScore
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const tier = clean(ratingTier).replace(/^\[|\]$/g, '').toUpperCase()
  const summary = clean(oneLiner)
  const fallback = clean(description)
  const rawPrefix = clean(prefix)
  const lead = rawPrefix === '' ? '' : `${rawPrefix} `
  const tierTag = tier === '' ? '' : `[${tier}] `
  // Prefer the Chinese summary; identical text would otherwise be shown twice.
  const body = summary !== '' ? summary : fallback
  if (body === '' && tierTag === '') return rawPrefix
  const joined = `${lead}${tierTag}${body}`.trim()
  const limit = Number.isFinite(maxLength) && maxLength > 0
    ? Math.floor(maxLength)
    : MAX_SLASH_DESCRIPTION_CHARS
  if (joined.length <= limit) return joined
  return `${joined.slice(0, Math.max(0, limit - 1))}…`
}

/**
 * Enrich local slash candidates with catalogue display metadata.
 *
 * Always returns fresh copies for enriched entries so the host's original
 * candidate objects are never mutated. A missing or throwing callback leaves
 * the list untouched; name/text/onPick are preserved verbatim.
 */
function enrichLocalSlashCandidates(items, getCatalogMeta) {
  if (!Array.isArray(items) || typeof getCatalogMeta !== 'function') return items
  try {
    return items.map((item) => {
      if (item === null || typeof item !== 'object') return item
      const name = typeof item.name === 'string' ? item.name : ''
      if (name === '') return item
      let meta
      try {
        meta = getCatalogMeta(name)
      } catch {
        return item
      }
      if (meta === null || typeof meta !== 'object') return item
      try {
        const current = typeof item.description === 'string' ? item.description : ''
        const formatted = formatSlashSkillDescription({
          ratingTier: meta.ratingTier,
          ratingScore: meta.ratingScore,
          oneLiner: meta.oneLiner,
          description: current,
        })
        if (formatted === current) return item
        return { ...item, description: formatted }
      } catch {
        return item
      }
    })
  } catch {
    return items
  }
}

/**
 * Our own copy of the full display list, per Session.
 *
 * Why it exists: the menu highlights **the first group whose `candidates()`
 * promise settles**, and our wrapper used to add an `await` hop of its own on
 * top of the official one — two hops against the command source's chain. A
 * settled-promise `await` is a microtask, so hop count decides, and the menu
 * scrolled down to the command group. Serving the cached list returns without
 * awaiting anything, so this group wins the settle race by construction.
 *
 * Kept fresh by the priming call and by a background refresh on every serve, so
 * the worst case is one menu open behind a very recent skill install.
 */
const itemCache = new Map()
const borrowCache = new Map()
const borrowInFlight = new Map()
const borrowDebounceTimers = new Map()
const cacheEpochs = new Map()
/**
 * Background refresh bookkeeping. Without it every keystroke that re-served the
 * cached list started another full catalogue RPC; with thousands of skills that
 * is a visible CPU/IO spike and a flood of host calls.
 */
const refreshInFlight = new Set()
const refreshLastAt = new Map()
const REFRESH_MIN_INTERVAL_MS = 1500
let globalCacheEpoch = 0

function currentEpoch(cacheKey) {
  return globalCacheEpoch + (cacheEpochs.get(cacheKey) ?? 0)
}

function clearBorrowDebounceTimer(sessionId) {
  const timer = borrowDebounceTimers.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    borrowDebounceTimers.delete(sessionId)
  }
}

function clearAllBorrowDebounceTimers() {
  for (const timer of borrowDebounceTimers.values()) {
    clearTimeout(timer)
  }
  borrowDebounceTimers.clear()
}

/**
 * Explicitly invalidate cached `/` skill entries for one session (or all
 * sessions when `sessionId` is omitted). Also bumps the session's epoch so
 * any in-flight background refresh cannot write stale results back.
 */
export function invalidateSlashSkillCache(sessionId) {
  if (typeof sessionId === 'string' && sessionId.trim() !== '') {
    const sid = sessionId.trim()
    itemCache.delete(sid)
    borrowCache.delete(sid)
    clearBorrowDebounceTimer(sid)
    refreshInFlight.delete(sid)
    refreshLastAt.delete(sid)
    cacheEpochs.set(sid, (cacheEpochs.get(sid) ?? 0) + 1)
    if (pendingSessionId === sid) pendingSessionId = undefined
    return true
  }
  itemCache.clear()
  borrowCache.clear()
  clearAllBorrowDebounceTimers()
  refreshInFlight.clear()
  refreshLastAt.clear()
  cacheEpochs.clear()
  globalCacheEpoch += 1
  pendingSessionId = undefined
  return true
}

/** Write a small diagnostic record the maintainer can read off disk. */
function noteDiag(patch) {
  try {
    const key = 'dsh-skill-picker:diag'
    const previous = JSON.parse(localStorage.getItem(key) ?? '{}')
    localStorage.setItem(key, JSON.stringify({ ...previous, ...patch, at: new Date().toISOString() }))
  } catch {
    /* diagnostics must never break anything */
  }
}

/**
 * Refresh our cached display list in the background for the next open.
 *
 * Never awaited and never throws; uses its own abort signal so the menu's own
 * controller cannot cancel the refresh when it closes.
 *
 * Deduped + throttled per Session: an in-flight refresh is never started twice,
 * and a second request inside REFRESH_MIN_INTERVAL_MS is dropped. Serving a
 * cache hit happens on every keystroke, so without this each keypress fired a
 * full catalogue RPC. `invalidateSlashSkillCache` clears both guards, so an
 * explicit invalidation still refreshes immediately.
 *
 * @returns true when a refresh was actually started.
 */
function refreshCache(cacheKey, originalCandidates, self, projection, options) {
  if (typeof cacheKey !== 'string' || cacheKey === '') return false
  if (refreshInFlight.has(cacheKey)) return false
  const now = Date.now()
  if (now - (refreshLastAt.get(cacheKey) ?? 0) < REFRESH_MIN_INTERVAL_MS) return false

  const epoch = currentEpoch(cacheKey)
  refreshInFlight.add(cacheKey)
  refreshLastAt.set(cacheKey, now)
  try {
    const signal = typeof AbortController === 'function' ? new AbortController().signal : undefined
    Promise.resolve()
      .then(() => originalCandidates.call(self, projection, { ...options, query: '', signal }))
      .then((items) => {
        if (epoch !== currentEpoch(cacheKey)) return
        if (Array.isArray(items)) itemCache.set(cacheKey, items.slice())
      })
      .catch(() => {})
      .finally(() => {
        refreshInFlight.delete(cacheKey)
      })
    return true
  } catch {
    /* a refresh that cannot start is not worth reporting */
    refreshInFlight.delete(cacheKey)
    return false
  }
}

/** Which mechanism upgrades the official `/` menu: 'runtime' once installed. */
export function slashEnhancementMode() {
  return enhancementMode
}

/**
 * Test seam: drop every piece of module-level state.
 *
 * This module deliberately keeps state across calls (the wrapped source, the
 * priming request, the per-Session cache), which makes tests order-dependent
 * unless they start from a clean slate. Not used by the runtime.
 * @internal
 */
export function __resetSlashStateForTests() {
  itemCache.clear()
  borrowCache.clear()
  borrowInFlight.clear()
  clearAllBorrowDebounceTimers()
  refreshInFlight.clear()
  refreshLastAt.clear()
  cacheEpochs.clear()
  globalCacheEpoch = 0
  pendingSessionId = undefined
  activeBorrowPrime = undefined
  takenOverSource = undefined
  enhancementMode = undefined
}

/**
 * Prime the official skill catalogue for a Session, and fill our own cache.
 *
 * The slash menu highlights **the first group that settles** and then scrolls it
 * into view (`scrollIntoView({ block: "nearest" })`), and the highlight sticks
 * once set. The picker keeps the skill group first (`order: -1`), so if the
 * command group settles first the menu opens scrolled down to it — the "menu
 * opens at the bottom" report.
 *
 * Nothing warms the skill catalogue on a normal boot: `input-trigger` calls
 * `source.warm?.()` only from `sourceAdded`, which fires just for a source
 * registered *after* a session controller already exists.
 *
 * Called as soon as the picker knows its Session — which can happen BEFORE the
 * takeover installs, since that retries while the official source registers. The
 * Session id is therefore remembered and the warming is retried from
 * `wrapSkillSource()`, otherwise a mount-time call would be silently lost.
 *
 * Best-effort by design: a failed warm changes nothing.
 *
 * @param sessionId - the active Session's id.
 */
export function warmSlashSkill(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  // Ready now: prime directly and keep nothing pending. Not ready (the takeover
  // has not installed yet): remember it, and wrapSkillSource() will consume it.
  if (primeNow(sessionId)) pendingSessionId = undefined
  else pendingSessionId = sessionId
}

/**
 * Do the priming work once the takeover can actually serve it.
 * @returns true when the source exists and was asked (or the cache already had it).
 */
function primeNow(sessionId) {
  const source = takenOverSource
  if (source === null || source === undefined) return false
  if (!itemCache.has(sessionId)) {
    try {
      // Go through the WRAPPER's own path, never the official `warm()` alone:
      // `warm()` primes only the official module's cache, leaving OUR cache empty,
      // so the menu's own call still misses and still awaits — which is exactly
      // how v0.5.16/v0.5.17 kept losing the settle race. The wrapper stores a
      // snapshot on a miss, so this single call fills both layers.
      const signal = typeof AbortController === 'function' ? new AbortController().signal : undefined
      Promise.resolve(source.candidates({ sessionId }, { query: '', signal })).catch(() => {})
    } catch {
      /* priming is best-effort */
    }
  } else if (typeof activeBorrowPrime === 'function' && !borrowCache.has(sessionId)) {
    activeBorrowPrime(sessionId)
  }
  return true
}

/**
 * Build non-ambiguous cross-project borrowable slash candidates synchronously
 * from `borrowCache`, excluding any item already visible, already granted,
 * duplicateId, ambiguous, or colliding with a local visible skill name.
 */
function buildBorrowCandidates(cacheKey, localItems, query) {
  if (typeof cacheKey !== 'string' || cacheKey === '') return []
  const entry = borrowCache.get(cacheKey)
  if (!entry) return []

  const pool = entry.byId.size > 0 ? Array.from(entry.byId.values()) : entry.baseItems
  if (!Array.isArray(pool) || pool.length === 0) return []

  const localNames = new Set()
  if (Array.isArray(localItems)) {
    for (const item of localItems) {
      const n = String(item?.name ?? '').trim().toLowerCase()
      if (n !== '') localNames.add(n)
    }
  }

  const q = String(query ?? '').trim().toLowerCase()
  const matched = []
  for (const item of pool) {
    if (!item || typeof item !== 'object') continue
    const stableSkillId = String(item.stableSkillId ?? item.id ?? '').trim()
    const name = String(item.name ?? item.skillName ?? '').trim()
    if (stableSkillId === '' || name === '') continue
    if (item.alreadyVisible === true) continue
    if (item.alreadyGranted === true || item.granted === true) continue
    if (item.duplicateId === true || item.ambiguous === true) continue
    if (localNames.has(name.toLowerCase())) continue

    const projectName = String(item.projectName ?? item.project ?? item.workspaceName ?? item.scopeLabel ?? '').trim()
    const rawDesc = String(item.description ?? '').trim()
    const oneLiner = String(
      item.oneLiner ?? item.corePurpose ?? item.summaryZh?.oneLiner ?? item.summaryZh?.corePurpose ?? '',
    ).trim()
    const displayLabel = String(item.displayLabel ?? (projectName ? `${projectName}/${name}` : name)).trim()

    let rankScore = 0
    if (q !== '') {
      const nameLower = name.toLowerCase()
      const projLower = projectName.toLowerCase()
      const descLower = rawDesc.toLowerCase()
      const labelLower = displayLabel.toLowerCase()
      if (nameLower.startsWith(q)) rankScore = 0
      else if (nameLower.includes(q)) rankScore = 1
      else if (labelLower.includes(q) || projLower.includes(q)) rankScore = 2
      else if (descLower.includes(q)) rankScore = 3
      else continue
    }

    matched.push({
      rankScore,
      name,
      projectName,
      description: rawDesc,
      ratingTier: item.ratingTier,
      ratingScore: item.ratingScore,
      oneLiner,
      stableSkillId,
    })
  }

  matched.sort((a, b) => a.rankScore - b.rankScore || a.name.localeCompare(b.name) || a.projectName.localeCompare(b.projectName))

  return matched.slice(0, MAX_BORROW_CANDIDATES).map((item) => {
    const prefix = item.projectName ? `[跨项目·${item.projectName}] ` : '[跨项目] '
    return {
      name: item.name,
      description: formatSlashSkillDescription({
        ratingTier: item.ratingTier,
        ratingScore: item.ratingScore,
        oneLiner: item.oneLiner,
        description: item.description,
        prefix,
      }),
      section: BORROW_SECTION_LABEL,
      borrowCandidate: true,
      stableSkillId: item.stableSkillId,
      projectName: item.projectName,
      insertText: `/${item.name} `,
    }
  })
}


/** Whether an object is the official skill source. */
function isSkillSource(source) {
  return source !== null && typeof source === 'object'
    && source.trigger === SKILL_SOURCE.trigger
    && source.name === SKILL_SOURCE.name
}

/**
 * Every place the live source registry has actually been observed, most precise
 * first. **The service itself does NOT expose `sources()` / `all()`** — those
 * belong to the per-session controller's `roster`, built as
 * `{ sources: (trigger) => live.sources.filter(...), all: () => live.sources }`.
 * The service (`ctx.inputTriggers`, an `InputTriggerService extends Service`) is
 * exactly: `inject, live, constructor, registerSource, sessionOf, sessions` —
 * so `live.sources` is the real registry and the one that matters. The other
 * shapes are kept because reaching for a helper that does not exist is what
 * made the first release of this module silently do nothing.
 *
 * @param service - the injected inputTriggers service.
 * @returns arrays to search, in order.
 */
function registryCandidates(service) {
  const lists = []
  const push = (value) => {
    if (Array.isArray(value) && value.length > 0) lists.push(value)
  }
  try { push(service.live?.sources) } catch { /* getter threw */ }
  try { if (typeof service.sources === 'function') push(service.sources(SKILL_SOURCE.trigger)) } catch { /* ignore */ }
  try { if (typeof service.all === 'function') push(service.all()) } catch { /* ignore */ }
  try { push(service.sources) } catch { /* ignore */ }
  try { if (typeof service.roster?.sources === 'function') push(service.roster.sources(SKILL_SOURCE.trigger)) } catch { /* ignore */ }
  try { if (typeof service.roster?.all === 'function') push(service.roster.all()) } catch { /* ignore */ }
  return lists
}

/**
 * Locate the official skill source through the injected `inputTriggers` service.
 * Returns the **live object**, so the caller can take it over in place.
 *
 * @param service - the injected service, if the host provided one.
 * @returns the source object, or undefined while it is not registered yet.
 */
export function findSkillSource(service) {
  if (service === null || service === undefined) return undefined
  for (const list of registryCandidates(service)) {
    const found = list.find(isSkillSource)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Take the official source over at runtime: matching, group order and pick
 * tracking — the same three upgrades the file patch used to apply, without
 * writing a single byte to disk. Returns a disposer restoring every field it
 * touched, or undefined when nothing could be taken over.
 *
 * 1. `candidates` → the picker's fuzzy + pinyin ranking. The official
 *    implementation is handed the live query and returns the **already mapped
 *    display items**, having filtered out everything its own matcher did not
 *    match — so a fuzzy query can never see the skills it needs. Asking it for
 *    an empty query returns the whole visible catalogue instead
 *    (`rankByName(items, "")` returns `items` verbatim), which is exactly the
 *    input the picker's ranking wants. The official visibility rules
 *    (userInvocable filtering, subagent-session exclusion, the "user only"
 *    label) are all applied before the list reaches us.
 * 2. `order` → the skill group sorts above the command group (the file patch
 *    used to rewrite `order: 2` to `-1`).
 * 3. `onPick` → records the pick, so a slash pick ranks as "recently used" in
 *    the ⚡ panel too.
 *
 * @param source - a live source object from the trigger registry.
 * @param hooks - { rank(items, query), order(number), onPick(name) }.
 * @returns a disposer, or undefined when nothing was taken over.
 */
export function wrapSkillSource(source, hooks = {}) {
  const { rank, order, onPick, borrowSource, onBorrowPick, getCatalogMeta } = hooks
  if (source === null || typeof source !== 'object') return undefined
  if (isSkillSourceWrapped(source)) return undefined
  // A frozen or sealed source cannot take the wrapper, and a failed assignment
  // would throw out of `apply` and take the whole plugin (and the web shell)
  // down with it. Decline quietly instead; the file patch remains as fallback.
  if (Object.isFrozen(source)) return undefined

  const fetchBorrow = typeof borrowSource === 'function'
    ? borrowSource
    : (borrowSource !== null && typeof borrowSource === 'object' && typeof borrowSource.fetch === 'function')
      ? (args) => borrowSource.fetch(args)
      : undefined
  const borrowPickHandler = typeof onBorrowPick === 'function'
    ? onBorrowPick
    : (borrowSource !== null && typeof borrowSource === 'object' && typeof borrowSource.onPick === 'function')
      ? borrowSource.onPick
      : undefined

  const original = {
    candidates: source.candidates,
    order: source.order,
    hadOrder: Object.hasOwn(source, 'order'),
    onPick: source.onPick,
    hadOnPick: Object.hasOwn(source, 'onPick'),
  }
  const taken = []

  let lastSessionId

  const runBorrowFetch = (cacheKey, query = '') => {
    if (typeof fetchBorrow !== 'function' || typeof cacheKey !== 'string' || cacheKey === '') return
    const q = String(query ?? '').trim()
    const inFlightKey = `${cacheKey}\0${q}`
    if (borrowInFlight.has(inFlightKey)) return
    const epoch = currentEpoch(cacheKey)
    const signal = typeof AbortController === 'function' ? new AbortController().signal : undefined
    const task = Promise.resolve()
      .then(() => fetchBorrow({ sessionId: cacheKey, query: q, signal }))
      .then((res) => {
        if (epoch !== currentEpoch(cacheKey)) return
        const items = Array.isArray(res)
          ? res
          : (res?.ok === true && Array.isArray(res.items) ? res.items : null)
        if (items === null) return
        let entry = borrowCache.get(cacheKey)
        if (!entry) {
          entry = { baseItems: [], byId: new Map(), fetchedAt: 0, queryFetchedAt: new Map() }
          borrowCache.set(cacheKey, entry)
        }
        const now = Date.now()
        if (q === '') {
          entry.baseItems = items.slice()
          entry.fetchedAt = now
          if (res?.truncated !== true) {
            entry.byId.clear()
          }
        } else {
          entry.queryFetchedAt.set(q.toLowerCase(), now)
        }
        for (const item of items) {
          const id = String(item?.stableSkillId ?? item?.id ?? '').trim()
          if (id !== '') {
            if (!entry.byId.has(id) && entry.byId.size >= 500) {
              const firstKey = entry.byId.keys().next().value
              if (firstKey !== undefined) entry.byId.delete(firstKey)
            }
            entry.byId.set(id, item)
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (borrowInFlight.get(inFlightKey) === task) {
          borrowInFlight.delete(inFlightKey)
        }
      })
    borrowInFlight.set(inFlightKey, task)
  }

  const scheduleBorrowRefresh = (cacheKey, query = '') => {
    if (typeof fetchBorrow !== 'function' || typeof cacheKey !== 'string' || cacheKey === '') return
    const q = String(query ?? '').trim()
    const entry = borrowCache.get(cacheKey)
    const now = Date.now()
    if (q === '') {
      if (!entry || now - entry.fetchedAt >= BORROW_BASE_TTL_MS) {
        runBorrowFetch(cacheKey, '')
      }
      return
    }
    if (!entry) {
      runBorrowFetch(cacheKey, '')
    }
    const qKey = q.toLowerCase()
    const lastQAt = entry?.queryFetchedAt?.get(qKey) ?? 0
    if (now - lastQAt < BORROW_QUERY_TTL_MS) return
    clearBorrowDebounceTimer(cacheKey)
    const timer = setTimeout(() => {
      borrowDebounceTimers.delete(cacheKey)
      runBorrowFetch(cacheKey, q)
    }, BORROW_DEBOUNCE_MS)
    borrowDebounceTimers.set(cacheKey, timer)
  }

  const applyRank = typeof rank === 'function' ? rank : (items) => items
  const enrichLocal = (items) => enrichLocalSlashCandidates(items, getCatalogMeta)

  const wrappedCandidates = (typeof rank === 'function' || typeof fetchBorrow === 'function') && typeof original.candidates === 'function'
    ? async function candidates(projection, args) {
        const options = args ?? {}
        const query = String(options.query ?? '').trim()
        const sessionId = projection?.sessionId
        const cacheKey = typeof sessionId === 'string' ? sessionId : undefined
        if (cacheKey !== undefined && cacheKey !== '') lastSessionId = cacheKey
        const cached = cacheKey === undefined ? undefined : itemCache.get(cacheKey)

        // Cache hit: return WITHOUT awaiting anything. The returned promise is
        // already resolved, so this group settles on the first microtask — ahead
        // of any group whose candidates awaits even a settled promise.
        if (cached !== undefined) {
          noteDiag({ mode: 'runtime', servedFromCache: true, sessionId: cacheKey, query })
          refreshCache(cacheKey, original.candidates, this, projection, options)
          scheduleBorrowRefresh(cacheKey, query)
          let localRanked
          try {
            // Rank even for an empty query: that is what puts the pinned skills
            // on top, exactly like the ⚡ panel. Returning the official list
            // untouched here made the two lists disagree — the menu looked
            // alphabetical while the panel led with 置顶.
            localRanked = applyRank(cached, query, cacheKey)
          } catch {
            localRanked = cached
          }
          localRanked = enrichLocal(localRanked)
          try {
            const borrowCandidates = buildBorrowCandidates(cacheKey, cached, query)
            return borrowCandidates.length > 0 ? [...localRanked, ...borrowCandidates] : localRanked
          } catch {
            return localRanked
          }
        }

        scheduleBorrowRefresh(cacheKey, query)
        const fetchEpoch = cacheKey === undefined ? undefined : currentEpoch(cacheKey)
        const everything = await original.candidates.call(this, projection, { ...options, query: '' })
        if (cacheKey !== undefined && Array.isArray(everything) && fetchEpoch === currentEpoch(cacheKey)) {
          // Store a SNAPSHOT, never the caller's array: the official source hands
          // back a container it may keep and grow, and aliasing it would make the
          // cache mutate underneath us.
          itemCache.set(cacheKey, everything.slice())
          noteDiag({ mode: 'runtime', servedFromCache: false, sessionId: cacheKey, primed: true, count: everything.length })
        }
        if (!Array.isArray(everything)) return everything
        let localRanked
        try {
          localRanked = applyRank(everything, query, cacheKey)
        } catch {
          // Ranking is an enhancement: a picker bug must never break the menu.
          localRanked = everything
        }
        localRanked = enrichLocal(localRanked)
        try {
          const borrowCandidates = buildBorrowCandidates(cacheKey, everything, query)
          return borrowCandidates.length > 0 ? [...localRanked, ...borrowCandidates] : localRanked
        } catch {
          return localRanked
        }
      }
    : undefined

  const hasBorrowPick = typeof borrowPickHandler === 'function'
  const shouldWrapPick = (typeof onPick === 'function' || hasBorrowPick)
    && (typeof original.onPick === 'function' || hasBorrowPick)
  const wrappedPick = shouldWrapPick
    ? function onPickWrapped(args) {
        const candidate = args?.candidate
        const name = candidate?.name
        const pickSessionId = args?.projection?.sessionId ?? args?.sessionId ?? lastSessionId
        if (candidate?.borrowCandidate === true && typeof candidate?.stableSkillId === 'string' && candidate.stableSkillId !== '') {
          if (hasBorrowPick) {
            try {
              Promise.resolve(borrowPickHandler(candidate, pickSessionId)).catch(() => {})
            } catch {
              /* borrow grant is best-effort */
            }
          }
          if (typeof onPick === 'function' && typeof name === 'string') {
            try {
              onPick(name, pickSessionId)
            } catch {
              /* usage bookkeeping is best-effort */
            }
          }
          if (typeof original.onPick === 'function') {
            const origResult = original.onPick.call(this, args)
            if (origResult && typeof origResult.text === 'string' && origResult.text !== '') {
              return origResult
            }
          }
          return { text: typeof name === 'string' && name !== '' ? `/${name} ` : '' }
        }
        try {
          if (typeof onPick === 'function' && typeof name === 'string') onPick(name, pickSessionId)
        } catch {
          /* usage bookkeeping is best-effort */
        }
        return typeof original.onPick === 'function'
          ? original.onPick.call(this, args)
          : { text: typeof name === 'string' && name !== '' ? `/${name} ` : '' }
      }
    : undefined

  try {
    Object.defineProperty(source, WRAPPED, { value: true, enumerable: false, configurable: true })
    if (wrappedCandidates !== undefined) {
      source.candidates = wrappedCandidates
      taken.push('candidates')
    }
    if (typeof order === 'number' && source.order !== order) {
      source.order = order
      taken.push('order')
    }
    if (wrappedPick !== undefined) {
      source.onPick = wrappedPick
      taken.push('onPick')
    }
  } catch {
    try {
      delete source[WRAPPED]
    } catch {
      /* nothing left to undo */
    }
    return undefined
  }

  if (taken.length === 0) {
    try {
      delete source[WRAPPED]
    } catch {
      /* nothing left to undo */
    }
    return undefined
  }

  enhancementMode = 'runtime'
  takenOverSource = source
  activeBorrowPrime = typeof fetchBorrow === 'function'
    ? (sessionId) => scheduleBorrowRefresh(sessionId, '')
    : undefined
  noteDiag({ mode: 'runtime', installed: true, took: taken.join('+') })
  // A Session may have asked to be primed before the takeover landed (the
  // picker mounts first, the takeover retries until the official source
  // registers); consume that request exactly once.
  if (pendingSessionId !== undefined) {
    const sessionId = pendingSessionId
    pendingSessionId = undefined
    primeNow(sessionId)
  }

  return () => {
    try {
      if (taken.includes('candidates')) source.candidates = original.candidates
      if (taken.includes('order')) {
        if (original.hadOrder) source.order = original.order
        else delete source.order
      }
      if (taken.includes('onPick')) {
        if (original.hadOnPick) source.onPick = original.onPick
        else delete source.onPick
      }
      delete source[WRAPPED]
      enhancementMode = undefined
      if (takenOverSource === source) {
        takenOverSource = undefined
        activeBorrowPrime = undefined
      }
      clearAllBorrowDebounceTimers()
      // The cache deliberately SURVIVES a re-install: after a hot reload the
      // first menu open should still be served instantly instead of losing the
      // settle race once more.
      // A disposed takeover must not keep a priming request for a Session that
      // may be gone by the time it is installed again.
      pendingSessionId = undefined
    } catch {
      /* a source that became read-only keeps the wrapper; not fatal */
    }
  }
}

/**
 * Build the source the picker registers itself when the official `ui-skill`
 * plugin is not loaded at all (DSH 0.2.3+ ships it as an optional row, so a
 * plain upgrade drops the `/` skill group entirely).
 *
 * Only the members the menu actually reads are implemented; matching goes
 * through the picker's own ranker (with `sid` forwarded for workspace-scoped
 * pins/usage), so the fallback matches the ⚡ panel's list.
 *
 * @param hooks - { rank, order, onPick, list }.
 * @returns a source object for `inputTriggers.registerSource`.
 */
export function fallbackSource(hooks = {}) {
  const { rank, order, onPick, list, getCatalogMeta } = hooks
  let lastSessionId
  return {
    trigger: SKILL_SOURCE.trigger,
    name: SKILL_SOURCE.name,
    order: typeof order === 'number' ? order : -1,
    async candidates(session, args) {
      const options = args ?? {}
      const query = String(options.query ?? '').trim()
      const sid = session?.sessionId ?? options.projection?.sessionId ?? options.sessionId
      if (typeof sid === 'string' && sid !== '') lastSessionId = sid
      const listSession = (session !== null && typeof session === 'object' && session.sessionId !== undefined)
        ? session
        : (typeof sid === 'string' && sid !== '' ? { sessionId: sid } : session)
      let items
      try {
        items = await list(listSession)
      } catch {
        items = []
      }
      if (!Array.isArray(items)) return []
      if (typeof rank !== 'function') return enrichLocalSlashCandidates(items, getCatalogMeta)
      try {
        return enrichLocalSlashCandidates(rank(items, query, sid), getCatalogMeta)
      } catch {
        return items
      }
    },
    onPick(args) {
      const candidate = args?.candidate
      const name = candidate?.name
      const sid = args?.projection?.sessionId ?? args?.sessionId ?? lastSessionId
      if (typeof name === 'string' && typeof onPick === 'function') {
        try {
          onPick(name, sid)
        } catch {
          /* usage bookkeeping is best-effort */
        }
      }
      return { text: typeof name === 'string' && name !== '' ? `/${name} ` : '' }
    },
  }
}

/**
 * Install the takeover, retrying while the official plugin has not registered
 * its source yet (both halves load during the same client boot, in an order the
 * picker does not control).
 *
 * When the official source never appears — the kernel ships `ui-skill` as an
 * optional row this profile never loaded — the picker registers its own source
 * instead of leaving the `/` menu without a skill group.
 *
 * @param inputTriggers - the injected service.
 * @param hooks - { rank, order, onPick, list } passed through to wrapSkillSource / fallbackSource.
 * @param options - attempts (default 40) / intervalMs (default 250).
 * @returns a disposer that stops retrying and unwraps.
 */
export function installSlashFuzzy(inputTriggers, hooks = {}, options = {}) {
  const maxAttempts = options.attempts ?? 40
  const intervalMs = options.intervalMs ?? 250
  const getCatalogMeta = typeof hooks.getCatalogMeta === 'function'
    ? hooks.getCatalogMeta
    : (typeof options.getCatalogMeta === 'function' ? options.getCatalogMeta : undefined)
  const effectiveHooks = getCatalogMeta === undefined ? hooks : { ...hooks, getCatalogMeta }
  let restore
  let timer
  let attempts = 0
  let stopped = false

  const attempt = () => {
    if (stopped || restore !== undefined) return
    try {
      const source = findSkillSource(inputTriggers)
      if (source === undefined) {
        if (attempts++ < maxAttempts) {
          timer = setTimeout(attempt, intervalMs)
        } else {
          // The official source never registered. Register our own so the menu
          // keeps its skill group; only fall back to the loud give-up when the
          // service exposes no registerSource or no catalogue reader.
          const register = inputTriggers?.registerSource
          if (typeof register === 'function' && typeof hooks.list === 'function') {
            try {
              const unregister = register.call(inputTriggers, fallbackSource(effectiveHooks))
              restore = () => {
                try { if (typeof unregister === 'function') unregister() } catch { /* already gone */ }
                if (enhancementMode === 'fallback') enhancementMode = undefined
              }
              enhancementMode = 'fallback'
              noteDiag({ mode: 'fallback', installed: true })
              console.warn('[dsh-skill-picker] the official "skill" trigger source is absent;'
                + ' registered a fallback source so the / menu keeps its skill group.')
              return
            } catch (error) {
              noteDiag({ mode: 'none', gaveUp: true, fallbackError: String(error?.message ?? error) })
            }
          }
          // Loud on the give-up case. The first release of this module reached
          // for a helper the service does not have and then quietly did nothing
          // for ten seconds; nobody could tell it had never run.
          noteDiag({ mode: 'none', gaveUp: true, attempts: maxAttempts })
          console.warn('[dsh-skill-picker] / takeover: the official "skill" trigger source was not found'
            + ` after ${maxAttempts} attempts — the / menu keeps the official matcher.`
            + ' See https://github.com/a735624258/dsh-skill-picker/issues/14')
        }
        return
      }
      // Already wrapped (a previous install, or an HMR re-apply): stop retrying
      // and leave the existing wrapper in place.
      restore = wrapSkillSource(source, effectiveHooks) ?? (() => {})
    } catch {
      // Never let the takeover attempt escape into the client boot.
      restore = () => {}
    }
  }

  attempt()

  return () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    restore?.()
    restore = undefined
  }
}
