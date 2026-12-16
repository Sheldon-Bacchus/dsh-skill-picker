/**
 * Panel loading policy for the ⚡ workbench.
 *
 * Pure, React-free helpers so the tab-switching rules stay unit-testable:
 *
 * - Only the tab that is actually showing may fetch its own data. `resourcesForTab`
 *   maps a tab to the resources it owns; `runTabResources` invokes just those.
 * - Workflows are cached across tab switches and panel opens with a short TTL
 *   (stale-while-revalidate): a fresh entry answers without a request, a stale
 *   entry returns the old list immediately and refreshes in the background, so
 *   the list never flashes empty while switching or refreshing. A changed
 *   response replaces the cached list.
 * - Concurrent requests share one in-flight fetch; a forced refresh supersedes
 *   an older one and the older response is discarded by sequence number.
 * - Performance marks record click / request / response / render so a tab switch
 *   can be timed end to end in the browser's Performance panel.
 */

export const PANEL_PERF_PREFIX = 'dsh-skill-picker'

/** How long a cached workflow list is served without revalidating. */
export const WORKFLOW_TTL_MS = 10_000

/** Resources each tab is allowed to load. This is the single source of truth. */
export const TAB_RESOURCES = Object.freeze({
  // Skills tab: list, disabled list, catalog cards/ratings, session recommendations.
  skills: Object.freeze(['skills', 'disabled', 'catalog', 'recommendations']),
  // The MCP tab only consumes composer recommendations from this module; its own
  // catalog/refresh policy lives inside McpTab / mcp-slash-source and must not be
  // force-refreshed by tab switches.
  mcp: Object.freeze(['recommendations']),
  workflow: Object.freeze(['workflows']),
})

export function resourcesForTab(tab) {
  return TAB_RESOURCES[tab] ?? []
}

/**
 * Invoke the handlers for the resources owned by `tab`, returning their names.
 * A tab's resources are deliberately disjoint from every other tab's data, so a
 * caller can use this on open / tab switch / session change and never pull the
 * data of a tab that is not showing.
 */
export function runTabResources(tab, handlers, context = {}) {
  const ran = []
  for (const resource of resourcesForTab(tab)) {
    const handler = handlers?.[resource]
    if (typeof handler !== 'function') continue
    ran.push(resource)
    handler(context)
  }
  return ran
}

/**
 * Whether the Workflow tab may show its "没有匹配的工作流入口" empty state.
 * While the first list load is still in flight the tab must show its loading
 * line (and the static handoff entries) instead of flashing an empty result.
 */
export function shouldShowWorkflowEmptyState(itemCount, loading) {
  return itemCount === 0 && loading !== true
}

/** Mark via the Performance API; never throws, no-ops without support. */
export function performanceMark(name, detail, perf = globalThis.performance) {
  try {
    if (!perf || typeof perf.mark !== 'function') return false
    perf.mark(`${PANEL_PERF_PREFIX}:${name}`, detail === undefined ? undefined : { detail })
    return true
  } catch {
    return false
  }
}

export function markPanelClick(target, detail, perf = globalThis.performance) {
  return performanceMark(`click:${target}`, detail, perf)
}

export function markPanelRender(tab, detail, perf = globalThis.performance) {
  return performanceMark(`render:${tab}`, detail, perf)
}

/**
 * Run `work` once the browser is idle, never blocking the first paint of the
 * panel. Returns a cancel function. Uses `requestIdleCallback` where available
 * (with a bounded timeout so the work still happens on a busy page) and falls
 * back to a zero-delay timer elsewhere. The callback runs at most once.
 */
export function scheduleIdleWork(work, { timeoutMs = 400, target = globalThis } = {}) {
  if (typeof work !== 'function') throw new TypeError('scheduleIdleWork requires a function')
  const idle = target && typeof target.requestIdleCallback === 'function' ? target : null
  if (idle !== null) {
    let ran = false
    const id = idle.requestIdleCallback(() => {
      if (ran) return
      ran = true
      work()
    }, { timeout: timeoutMs })
    return () => {
      if (ran) return
      ran = true
      try { idle.cancelIdleCallback?.(id) } catch {}
    }
  }
  const id = (target?.setTimeout ?? setTimeout)(() => work(), 0)
  const cancel = target?.clearTimeout ?? clearTimeout
  return () => cancel(id)
}

/**
 * Reuse policy for `/composer-candidates` (session + draft recommendations).
 *
 * The Skills and MCP tabs both consume recommendations, so every switch between
 * them used to POST `/composer-candidates` again even though nothing changed.
 * The owner keeps one cache for the whole panel-open lifetime:
 *
 * - same session + same draft (trimmed, matching the request body) → reuse the
 *   completed value, or the single in-flight promise;
 * - a different key → start one new request and supersede the old one by
 *   record identity, so a late response can never write stale recommendations;
 * - `reset()` (panel closes / reopens) drops the record; late promises report
 *   `current: false`.
 */
export function createRecommendationCache() {
  const keyOf = (sessionId, draftText) => `${sessionId}\u0000${String(draftText ?? '').trim()}`
  let current = null
  return {
    request(sessionId, draftText, fetcher) {
      if (sessionId === undefined || sessionId === null || String(sessionId).trim() === '') return { action: 'skipped' }
      if (typeof fetcher !== 'function') throw new TypeError('recommendation request requires a fetcher')
      const key = keyOf(sessionId, draftText)
      if (current !== null && current.key === key) {
        if (current.pending !== null) return { action: 'pending', promise: current.pending }
        if (current.value !== null) return { action: 'cached', value: current.value }
      }
      const record = { key, value: null, pending: null }
      // Start the request synchronously (it begins as soon as the handler runs,
      // not a microtask later) while still turning a sync throw into a rejection.
      let raw
      try {
        raw = fetcher(sessionId, String(draftText ?? '').trim())
      } catch (error) {
        raw = Promise.reject(error)
      }
      const promise = Promise.resolve(raw).then(
          (value) => {
            if (current === record) {
              record.pending = null
              record.value = value
            }
            return { ok: true, value, current: current === record }
          },
          (error) => {
            if (current === record) {
              record.pending = null
              record.value = null
            }
            return { ok: false, error: String(error?.message ?? error), current: current === record }
          },
        )
      record.pending = promise
      current = record
      return { action: 'fetch', promise, key }
    },
    /** Drop the record (panel closed): no completed value, no pending reuse. */
    reset() {
      current = null
    },
    peek() {
      if (current === null) return null
      return { key: current.key, value: current.value, pending: current.pending !== null }
    },
  }
}

function signatureOf(workflows) {
  try {
    return JSON.stringify(workflows)
  } catch {
    return String(workflows)
  }
}

/**
 * Create a stale-while-revalidate cache for the workflow list.
 *
 * @param options.fetchWorkflows - ({ signal }) => Promise<Workflow[]>; throws on failure
 * @param options.ttlMs - fresh window; defaults to WORKFLOW_TTL_MS
 * @param options.now - clock injection (tests)
 * @param options.perf - Performance-like object injection (tests)
 */
export function createWorkflowCache({
  fetchWorkflows,
  ttlMs = WORKFLOW_TTL_MS,
  now = () => Date.now(),
  perf = globalThis.performance,
} = {}) {
  if (typeof fetchWorkflows !== 'function') throw new TypeError('createWorkflowCache requires fetchWorkflows')
  let cache = null
  let inFlight = null
  let seq = 0

  const isFresh = () => cache !== null && (now() - cache.fetchedAt) < ttlMs

  function startFetch(reason) {
    const mySeq = ++seq
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    performanceMark('request:workflows', { reason, seq: mySeq }, perf)
    const promise = (async () => {
      try {
        const workflows = await fetchWorkflows({ signal: controller?.signal ?? undefined })
        // A newer request (or invalidate) superseded this one: discard it.
        if (mySeq !== seq) return { ok: false, aborted: true, superseded: true, workflows: cache?.workflows ?? [] }
        if (!Array.isArray(workflows)) throw new Error('工作流响应格式错误')
        const signature = signatureOf(workflows)
        const changed = cache === null || cache.signature !== signature
        cache = { workflows, signature, fetchedAt: now() }
        performanceMark('response:workflows', { ok: true, count: workflows.length, changed }, perf)
        return { ok: true, workflows, changed, status: changed ? 'updated' : 'unchanged' }
      } catch (error) {
        if (mySeq !== seq) return { ok: false, aborted: true, superseded: true, workflows: cache?.workflows ?? [] }
        const message = String(error?.message ?? error)
        performanceMark('response:workflows', { ok: false, error: message }, perf)
        // Keep the previous list: a failed refresh must not blank the panel.
        return { ok: false, error: message, workflows: cache?.workflows ?? [], keptStale: cache !== null }
      } finally {
        if (inFlight !== null && inFlight.seq === mySeq) inFlight = null
      }
    })()
    inFlight = { seq: mySeq, controller, promise }
    return promise
  }

  function request({ reason = 'tab', force = false } = {}) {
    if (inFlight !== null && !force) {
      return {
        status: cache === null ? 'miss' : (isFresh() ? 'fresh' : 'stale'),
        workflows: cache?.workflows ?? [],
        loading: cache === null,
        refreshing: true,
        promise: inFlight.promise,
      }
    }
    if (!force && isFresh()) {
      return { status: 'fresh', workflows: cache.workflows, loading: false, refreshing: false, promise: null }
    }
    if (inFlight !== null) {
      const previous = inFlight
      inFlight = null
      previous.controller?.abort?.()
    }
    const promise = startFetch(reason)
    const cached = cache !== null
    return {
      status: cached ? 'stale' : 'miss',
      workflows: cache?.workflows ?? [],
      loading: !cached,
      refreshing: true,
      promise,
    }
  }

  /** Abort and discard any in-flight response; the cached list is left as is. */
  function invalidate() {
    seq += 1
    const active = inFlight
    inFlight = null
    active?.controller?.abort?.()
  }

  function clear() {
    invalidate()
    cache = null
  }

  function peek() {
    if (cache === null) return null
    return { workflows: cache.workflows, fetchedAt: cache.fetchedAt, stale: (now() - cache.fetchedAt) >= ttlMs }
  }

  return { request, invalidate, clear, peek }
}
