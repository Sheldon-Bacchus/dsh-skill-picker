import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PANEL_PERF_PREFIX,
  TAB_RESOURCES,
  WORKFLOW_TTL_MS,
  createRecommendationCache,
  createWorkflowCache,
  markPanelClick,
  markPanelRender,
  performanceMark,
  resourcesForTab,
  runTabResources,
  scheduleIdleWork,
  shouldShowWorkflowEmptyState,
} from '../src/client/panel-loading.js'

function createPerf() {
  const marks = []
  return {
    marks,
    mark(name, options) {
      marks.push({ name, detail: options && options.detail })
    },
    names() {
      return marks.map((entry) => entry.name)
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function workflow(name, extra = {}) {
  return { name, mtimeMs: 1, isTest: false, description: '', ...extra }
}

test('TAB_RESOURCES maps each tab to only its own data', () => {
  assert.deepEqual([...TAB_RESOURCES.skills], ['skills', 'disabled', 'catalog', 'recommendations'])
  assert.deepEqual([...TAB_RESOURCES.mcp], ['recommendations'])
  assert.deepEqual([...TAB_RESOURCES.workflow], ['workflows'])
  assert.deepEqual(resourcesForTab('mcp'), ['recommendations'])
  assert.deepEqual(resourcesForTab('workflow'), ['workflows'])
  assert.deepEqual(resourcesForTab('nope'), [])
})

test('runTabResources invokes only the showing tab and forwards context', () => {
  const calls = []
  const handlers = {
    skills: (ctx) => calls.push(['skills', ctx]),
    disabled: () => calls.push(['disabled']),
    catalog: () => calls.push(['catalog']),
    recommendations: () => calls.push(['recommendations']),
    workflows: (ctx) => calls.push(['workflows', ctx]),
    mcp: () => calls.push(['mcp']),
  }

  assert.deepEqual(runTabResources('mcp', handlers, { reason: 'tab' }), ['recommendations'])
  assert.deepEqual(calls, [['recommendations']])

  calls.length = 0
  assert.deepEqual(runTabResources('workflow', handlers, { reason: 'session', force: true }), ['workflows'])
  assert.deepEqual(calls, [['workflows', { reason: 'session', force: true }]])

  calls.length = 0
  assert.deepEqual(runTabResources('skills', handlers, { reason: 'tab' }), ['skills', 'disabled', 'catalog', 'recommendations'])
  assert.equal(calls.length, 4)
  assert.equal(calls[0][0], 'skills')
})

test('runTabResources skips handlers that are missing or not functions', () => {
  const calls = []
  const ran = runTabResources('skills', { skills: () => calls.push('skills'), catalog: 'nope' }, {})
  assert.deepEqual(ran, ['skills'])
  assert.deepEqual(calls, ['skills'])
  assert.deepEqual(runTabResources('workflow', undefined), [])
})

test('performanceMark is safe without Performance and never throws', () => {
  assert.equal(performanceMark('x', { a: 1 }, null), false)
  assert.equal(performanceMark('x', { a: 1 }, {}), false)
  assert.equal(performanceMark('x', {}, { mark() { throw new Error('boom') } }), false)
  const perf = createPerf()
  assert.equal(performanceMark('x', { a: 1 }, perf), true)
  assert.deepEqual(perf.marks[0], { name: `${PANEL_PERF_PREFIX}:x`, detail: { a: 1 } })
})

test('click and render marks use the tab in their names', () => {
  const perf = createPerf()
  markPanelClick('tab:workflow', { from: 'skills', to: 'workflow' }, perf)
  markPanelClick('open', { tab: 'skills' }, perf)
  markPanelRender('workflow', { loading: true }, perf)
  assert.deepEqual(perf.names(), [
    'dsh-skill-picker:click:tab:workflow',
    'dsh-skill-picker:click:open',
    'dsh-skill-picker:render:workflow',
  ])
  assert.deepEqual(perf.marks[0].detail, { from: 'skills', to: 'workflow' })
})

test('real Performance API records panel marks', () => {
  assert.equal(typeof globalThis.performance?.mark, 'function')
  const token = `test-${Date.now()}-${Math.random()}`
  const label = `${PANEL_PERF_PREFIX}:${token}`
  assert.equal(performanceMark(token, { ok: true }), true)
  const entries = globalThis.performance.getEntriesByName(label)
  assert.equal(entries.length, 1)
})

test('workflow cache: first request misses, loads, marks request/response and populates cache', async () => {
  const perf = createPerf()
  let now = 1_000
  let fetches = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      perf.marks.push({ name: 'fetch' })
      return [workflow('wf-a')]
    },
    ttlMs: 10_000,
    now: () => now,
    perf,
  })

  assert.equal(cache.peek(), null)
  const first = cache.request({ reason: 'tab' })
  assert.equal(first.status, 'miss')
  assert.equal(first.loading, true)
  assert.equal(first.refreshing, true)
  assert.deepEqual(first.workflows, [])
  assert.ok(first.promise)

  const outcome = await first.promise
  assert.deepEqual(outcome, { ok: true, workflows: [workflow('wf-a')], changed: true, status: 'updated' })
  assert.equal(fetches, 1)
  const names = perf.names()
  assert.deepEqual(names.slice(0, 1), ['dsh-skill-picker:request:workflows'])
  assert.deepEqual(names.slice(-1), ['dsh-skill-picker:response:workflows'])
  assert.ok(names.indexOf('dsh-skill-picker:request:workflows') < names.indexOf('fetch'))
  assert.ok(names.indexOf('fetch') < names.indexOf('dsh-skill-picker:response:workflows'))
  const response = perf.marks.find((entry) => entry.name === 'dsh-skill-picker:response:workflows')
  assert.deepEqual(response.detail, { ok: true, count: 1, changed: true })
  assert.deepEqual(cache.peek(), { workflows: [workflow('wf-a')], fetchedAt: 1_000, stale: false })
})

test('workflow cache: within TTL returns the cached list without any request', async () => {
  const perf = createPerf()
  let now = 5_000
  let fetches = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => { fetches += 1; return [workflow('wf-a')] },
    ttlMs: WORKFLOW_TTL_MS,
    now: () => now,
    perf,
  })
  await cache.request({ reason: 'tab' }).promise
  assert.equal(fetches, 1)
  const marksAfterLoad = perf.marks.length

  now += WORKFLOW_TTL_MS - 1
  const again = cache.request({ reason: 'tab' })
  assert.equal(again.status, 'fresh')
  assert.equal(again.loading, false)
  assert.equal(again.refreshing, false)
  assert.equal(again.promise, null)
  assert.deepEqual(again.workflows, [workflow('wf-a')])
  assert.equal(fetches, 1)
  assert.equal(perf.marks.length, marksAfterLoad)
})

test('workflow cache: stale entry keeps old list synchronously and refreshes in background', async () => {
  const perf = createPerf()
  let now = 1_000
  let fetches = 0
  const gate = deferred()
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      if (fetches === 1) return [workflow('wf-a')]
      return gate.promise
    },
    ttlMs: 10_000,
    now: () => now,
    perf,
  })
  await cache.request({ reason: 'tab' }).promise

  now += 10_001
  const stale = cache.request({ reason: 'tab' })
  assert.equal(stale.status, 'stale')
  assert.equal(stale.loading, false, 'stale list must not show a cold loading state')
  assert.equal(stale.refreshing, true)
  assert.deepEqual(stale.workflows, [workflow('wf-a')], 'old list returned immediately')
  assert.ok(stale.promise)
  // While the background refresh is pending the old list is still served.
  assert.deepEqual(cache.peek().workflows, [workflow('wf-a')])
  assert.equal(cache.peek().stale, true)
  assert.equal(fetches, 2)

  gate.resolve([workflow('wf-a')])
  const outcome = await stale.promise
  assert.equal(outcome.ok, true)
  assert.equal(outcome.changed, false)
  assert.equal(outcome.status, 'unchanged')
  assert.equal(cache.peek().stale, false)
  assert.equal(cache.peek().fetchedAt, 11_001)
})

test('workflow cache: changed workflow files replace the cached list', async () => {
  let now = 1_000
  let response = [workflow('wf-a')]
  const cache = createWorkflowCache({
    fetchWorkflows: async () => response,
    ttlMs: 10_000,
    now: () => now,
  })
  await cache.request().promise
  now += 10_001
  response = [workflow('wf-a', { mtimeMs: 2 }), workflow('wf-b')]
  const stale = cache.request()
  assert.deepEqual(stale.workflows, [workflow('wf-a')])
  const outcome = await stale.promise
  assert.equal(outcome.ok, true)
  assert.equal(outcome.changed, true)
  assert.equal(outcome.status, 'updated')
  assert.deepEqual(outcome.workflows, response)
  assert.deepEqual(cache.peek().workflows, response)
})

test('workflow cache: a failed refresh keeps the old list and retries next time', async () => {
  const perf = createPerf()
  let now = 1_000
  let fetches = 0
  let fail = false
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      if (fail) throw new Error('network down')
      return [workflow('wf-a')]
    },
    ttlMs: 10_000,
    now: () => now,
    perf,
  })
  await cache.request().promise

  fail = true
  now += 10_001
  const failed = await cache.request().promise
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'network down')
  assert.equal(failed.keptStale, true)
  assert.deepEqual(failed.workflows, [workflow('wf-a')])
  assert.deepEqual(cache.peek().workflows, [workflow('wf-a')], 'old list survives a failed refresh')
  assert.equal(cache.peek().stale, true, 'failed refresh does not renew the TTL')
  const errorMark = perf.marks.find((entry) => entry.name.endsWith(':response:workflows') && entry.detail.ok === false)
  assert.deepEqual(errorMark.detail, { ok: false, error: 'network down' })

  fail = false
  const retried = cache.request()
  assert.equal(retried.status, 'stale')
  assert.equal(retried.loading, false)
  assert.equal(retried.refreshing, true)
  assert.deepEqual(retried.workflows, [workflow('wf-a')])
  const recovered = await retried.promise
  assert.equal(recovered.ok, true)
  assert.equal(recovered.changed, false)
  assert.equal(fetches, 3)
  assert.equal(cache.peek().stale, false)
})

test('workflow cache: a cold miss failure reports an error with no kept list', async () => {
  const cache = createWorkflowCache({
    fetchWorkflows: async () => { throw new Error('HTTP 500') },
    ttlMs: 10_000,
    now: () => 0,
    perf: createPerf(),
  })
  const first = cache.request()
  assert.equal(first.status, 'miss')
  assert.equal(first.loading, true)
  const outcome = await first.promise
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, 'HTTP 500')
  assert.equal(outcome.keptStale, false)
  assert.deepEqual(outcome.workflows, [])
  assert.equal(cache.peek(), null)
  // A later attempt must issue a fresh request.
  const second = cache.request()
  assert.equal(second.status, 'miss')
  await second.promise
})

test('workflow cache: non-array responses are rejected', async () => {
  const cache = createWorkflowCache({
    fetchWorkflows: async () => ({ nope: true }),
    perf: createPerf(),
  })
  const outcome = await cache.request().promise
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, '工作流响应格式错误')
  assert.equal(cache.peek(), null)
})

test('workflow cache requires fetchWorkflows', () => {
  assert.throws(() => createWorkflowCache(), TypeError)
  assert.throws(() => createWorkflowCache({ fetchWorkflows: 'nope' }), TypeError)
})

test('workflow cache: concurrent requests share one in-flight fetch', async () => {
  const gate = deferred()
  let fetches = 0
  let now = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => { fetches += 1; return gate.promise },
    ttlMs: 10_000,
    now: () => now,
    perf: createPerf(),
  })
  const first = cache.request({ reason: 'tab' })
  const second = cache.request({ reason: 'session' })
  assert.equal(fetches, 1)
  assert.equal(first.promise, second.promise)
  assert.equal(second.status, 'miss')
  assert.equal(second.loading, true)
  assert.equal(second.refreshing, true)
  gate.resolve([workflow('wf-a')])
  const [a, b] = await Promise.all([first.promise, second.promise])
  assert.deepEqual(a, b)
  assert.deepEqual(cache.peek().workflows, [workflow('wf-a')])
})

test('workflow cache: a forced refresh supersedes and discards an older response', async () => {
  const firstGate = deferred()
  const secondGate = deferred()
  let fetches = 0
  const signals = []
  const cache = createWorkflowCache({
    fetchWorkflows: ({ signal }) => {
      fetches += 1
      signals.push(signal)
      return fetches === 1 ? firstGate.promise : secondGate.promise
    },
    ttlMs: 10_000,
    now: () => 1_000,
    perf: createPerf(),
  })
  const first = cache.request({ reason: 'tab' })
  assert.equal(first.status, 'miss')
  assert.ok(signals[0], 'fetch receives an abort signal')

  const forced = cache.request({ reason: 'session', force: true })
  assert.equal(fetches, 2)
  assert.equal(signals[0].aborted, true, 'superseded request is aborted')
  assert.equal(forced.status, 'miss')
  assert.notEqual(first.promise, forced.promise)

  // The newer response lands first; the stale one resolves later and must lose.
  secondGate.resolve([workflow('new')])
  const forcedOutcome = await forced.promise
  assert.deepEqual(forcedOutcome.workflows, [workflow('new')])
  firstGate.resolve([workflow('old')])
  const staleOutcome = await first.promise
  assert.equal(staleOutcome.ok, false)
  assert.equal(staleOutcome.superseded, true)
  assert.equal(staleOutcome.aborted, true)
  assert.deepEqual(cache.peek().workflows, [workflow('new')], 'old response never overwrites the newer list')
})

test('workflow cache: a forced refresh with a stale list keeps the old list while loading', async () => {
  let now = 0
  let fetches = 0
  const gate = deferred()
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      return fetches === 1 ? [workflow('old')] : gate.promise
    },
    ttlMs: 10_000,
    now: () => now,
    perf: createPerf(),
  })
  await cache.request().promise
  const forced = cache.request({ force: true })
  assert.equal(forced.status, 'stale')
  assert.equal(forced.loading, false)
  assert.equal(forced.refreshing, true)
  assert.deepEqual(forced.workflows, [workflow('old')])
  assert.ok(forced.promise)
  gate.resolve([workflow('new')])
  const outcome = await forced.promise
  assert.deepEqual(outcome.workflows, [workflow('new')])
})

test('workflow cache: invalidate discards the in-flight response and keeps the cache', async () => {
  const gate = deferred()
  const cache = createWorkflowCache({
    fetchWorkflows: async () => gate.promise,
    ttlMs: 10_000,
    now: () => 0,
    perf: createPerf(),
  })
  const pending = cache.request()
  cache.invalidate()
  gate.resolve([workflow('late')])
  const outcome = await pending.promise
  assert.equal(outcome.ok, false)
  assert.equal(outcome.superseded, true)
  assert.equal(cache.peek(), null, 'discarded response must not populate the cache')
})

test('workflow cache: clear drops cache and invalidates in-flight work', async () => {
  const gate = deferred()
  let fetches = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      return fetches === 1 ? [workflow('a')] : gate.promise
    },
    ttlMs: 10_000,
    now: () => 0,
    perf: createPerf(),
  })
  await cache.request().promise
  const pending = cache.request({ force: true })
  cache.clear()
  assert.equal(cache.peek(), null)
  gate.resolve([workflow('b')])
  const outcome = await pending.promise
  assert.equal(outcome.superseded, true)
  assert.equal(cache.peek(), null)
})

test('switch simulation: skills → workflow → mcp only loads the showing tab and marks click/request/response/render', async () => {
  const perf = createPerf()
  let now = 0
  let fetchCount = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetchCount += 1
      perf.marks.push({ name: 'fetch:workflows' })
      return [workflow('wf-a')]
    },
    ttlMs: 10_000,
    now: () => now,
    perf,
  })
  const loaded = []
  const handlers = {
    skills: (ctx) => loaded.push(`skills:${ctx.reason}`),
    disabled: () => loaded.push('disabled'),
    catalog: () => loaded.push('catalog'),
    recommendations: (ctx) => loaded.push(`recommendations:${ctx.reason}`),
    workflows: (ctx) => {
      loaded.push(`workflows:${ctx.reason}`)
      void cache.request({ reason: ctx.reason }).promise
    },
  }

  // Panel opens on Skills: only the Skills tab's four resources run.
  runTabResources('skills', handlers, { reason: 'tab' })
  assert.deepEqual(loaded, ['skills:tab', 'disabled', 'catalog', 'recommendations:tab'])

  // Switch to Workflow: click mark, request mark, then response mark.
  loaded.length = 0
  markPanelClick('tab:workflow', { from: 'skills', to: 'workflow' }, perf)
  runTabResources('workflow', handlers, { reason: 'tab' })
  await cache.request({ reason: 'tab' }).promise
  markPanelRender('workflow', { tab: 'workflow', loading: false }, perf)
  assert.deepEqual(loaded, ['workflows:tab'])
  assert.equal(fetchCount, 1)
  const names = perf.names()
  const clickAt = names.indexOf('dsh-skill-picker:click:tab:workflow')
  const requestAt = names.indexOf('dsh-skill-picker:request:workflows')
  const responseAt = names.indexOf('dsh-skill-picker:response:workflows')
  const renderAt = names.indexOf('dsh-skill-picker:render:workflow')
  assert.ok(clickAt >= 0 && requestAt > clickAt && responseAt > requestAt && renderAt > responseAt, names.join(' | '))

  // Switch to MCP: only recommendations run. No workflow/skills/catalog refresh.
  loaded.length = 0
  const marksBeforeMcp = perf.marks.length
  markPanelClick('tab:mcp', { from: 'workflow', to: 'mcp' }, perf)
  runTabResources('mcp', handlers, { reason: 'tab' })
  markPanelRender('mcp', { tab: 'mcp', loading: false }, perf)
  assert.deepEqual(loaded, ['recommendations:tab'])
  assert.equal(fetchCount, 1, 'MCP switch must not refresh workflows')
  assert.deepEqual(perf.names().slice(marksBeforeMcp), [
    'dsh-skill-picker:click:tab:mcp',
    'dsh-skill-picker:render:mcp',
  ])

  // Switch back to Workflow inside the TTL: cache serves the list, no request.
  loaded.length = 0
  const marksBeforeBack = perf.marks.length
  markPanelClick('tab:workflow', { from: 'mcp', to: 'workflow' }, perf)
  runTabResources('workflow', handlers, { reason: 'tab' })
  const served = cache.request({ reason: 'tab' })
  assert.equal(served.status, 'fresh')
  assert.equal(served.loading, false)
  markPanelRender('workflow', { tab: 'workflow', loading: false }, perf)
  assert.deepEqual(loaded, ['workflows:tab'])
  assert.equal(fetchCount, 1, 'fresh cache serves the old list without a request')
  assert.deepEqual(perf.names().slice(marksBeforeBack), [
    'dsh-skill-picker:click:tab:workflow',
    'dsh-skill-picker:render:workflow',
  ])
})

test('session change: forces skills reload on the Skills tab, workflow stays cache-driven', async () => {
  let fetchCount = 0
  let now = 0
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetchCount += 1
      return [workflow('wf-a')]
    },
    ttlMs: 10_000,
    now: () => now,
    perf: createPerf(),
  })
  await cache.request({ reason: 'tab' }).promise
  assert.equal(fetchCount, 1)

  const contexts = []
  const handlers = {
    skills: (ctx) => contexts.push(['skills', ctx]),
    disabled: () => contexts.push(['disabled']),
    catalog: () => contexts.push(['catalog']),
    recommendations: (ctx) => contexts.push(['recommendations', ctx]),
    workflows: (ctx) => {
      contexts.push(['workflows', ctx])
      void cache.request({ reason: ctx.reason }).promise
    },
  }
  runTabResources('workflow', handlers, { reason: 'session', force: true })
  assert.deepEqual(contexts, [['workflows', { reason: 'session', force: true }]])
  assert.equal(fetchCount, 1, 'session change on Workflow uses the fresh cache')

  contexts.length = 0
  runTabResources('skills', handlers, { reason: 'session', force: true })
  assert.deepEqual(contexts.map((entry) => entry[0]), ['skills', 'disabled', 'catalog', 'recommendations'])
  assert.equal(contexts[0][1].force, true, 'Skills force reloads on session change')
})

test('workflow empty state is suppressed while the first list load is pending', () => {
  assert.equal(shouldShowWorkflowEmptyState(0, true), false)
  assert.equal(shouldShowWorkflowEmptyState(0, false), true)
  assert.equal(shouldShowWorkflowEmptyState(2, true), false)
  assert.equal(shouldShowWorkflowEmptyState(2, false), false)
})

test('latency simulation: click-start and tab-effect share one request; a remounted picker hot-opens from the shared cache', async () => {
  let fetches = 0
  let now = 1_000
  const gate = deferred()
  const cache = createWorkflowCache({
    fetchWorkflows: async () => {
      fetches += 1
      return gate.promise
    },
    ttlMs: 10_000,
    now: () => now,
    perf: createPerf(),
  })

  // Clicking the Workflow tab starts the request in the handler; the tab
  // effect runs after commit and must join the same in-flight fetch.
  const fromClick = cache.request({ reason: 'tab' })
  const fromEffect = cache.request({ reason: 'tab' })
  assert.equal(fetches, 1)
  assert.equal(fromClick.status, 'miss')
  assert.equal(fromClick.loading, true)
  assert.deepEqual(fromClick.workflows, [], 'cold open has no list before the response arrives')
  assert.equal(fromEffect.status, 'miss')
  assert.equal(fromEffect.promise, fromClick.promise)
  assert.equal(fromEffect.loading, true)

  gate.resolve([workflow('wf-a')])
  const outcome = await fromClick.promise
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.workflows.map((item) => item.name), ['wf-a'])

  // The host remounts the picker (session switch / slot re-render). The cache
  // is module-level in index.jsx, so the hot open gets the list synchronously
  // and issues no request. Simulated here by a fresh consumer of the same cache.
  const hot = cache.request({ reason: 'tab' })
  assert.equal(hot.status, 'fresh')
  assert.equal(hot.loading, false)
  assert.equal(hot.refreshing, false)
  assert.equal(hot.promise, null)
  assert.deepEqual(hot.workflows.map((item) => item.name), ['wf-a'])
  assert.equal(fetches, 1)

  // After TTL the old list still appears synchronously while a refresh runs;
  // the list does not blank while the host is slow.
  now = 11_001
  const stale = cache.request({ reason: 'tab' })
  assert.equal(stale.status, 'stale')
  assert.equal(stale.loading, false)
  assert.equal(stale.refreshing, true)
  assert.deepEqual(stale.workflows.map((item) => item.name), ['wf-a'])
  assert.equal(fetches, 2)
  gate.resolve([workflow('wf-a')])
  await stale.promise
})

test('recommendations: same session + draft reuses one request (trimmed draft)', async () => {
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = async (sessionId, query) => {
    fetches += 1
    return { skills: [{ name: `${query || 'none'}-${sessionId}` }], mcp: [] }
  }
  const first = cache.request('s1', 'draft', fetcher)
  assert.equal(first.action, 'fetch')
  const outcome = await first.promise
  assert.equal(outcome.ok, true)
  assert.equal(outcome.current, true)
  assert.equal(fetches, 1)

  for (const draft of ['draft', '  draft  ']) {
    const reused = cache.request('s1', draft, fetcher)
    assert.equal(reused.action, 'cached')
    assert.deepEqual(reused.value, { skills: [{ name: 'draft-s1' }], mcp: [] })
  }
  assert.equal(fetches, 1, 'tab switches with same session and draft never re-POST')
  assert.deepEqual(cache.peek(), {
    key: 's1\u0000draft',
    value: { skills: [{ name: 'draft-s1' }], mcp: [] },
    pending: false,
  })
})

test('recommendations: shared in-flight request, different draft supersedes the old one', async () => {
  const gates = [deferred(), deferred()]
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = () => gates[fetches++].promise

  const a = cache.request('s1', 'first', fetcher)
  const b = cache.request('s1', 'first', fetcher)
  assert.equal(a.action, 'fetch')
  assert.equal(b.action, 'pending')
  assert.equal(a.promise, b.promise)
  assert.equal(fetches, 1)

  const c = cache.request('s1', 'second', fetcher)
  assert.equal(c.action, 'fetch')
  assert.equal(fetches, 2)

  gates[1].resolve({ skills: [{ name: 'second' }], mcp: [{ target: 'm2' }] })
  const secondOutcome = await c.promise
  assert.equal(secondOutcome.current, true)
  assert.equal(cache.request('s1', 'second', fetcher).action, 'cached')

  gates[0].resolve({ skills: [{ name: 'first' }], mcp: [] })
  const firstOutcome = await a.promise
  assert.equal(firstOutcome.ok, true)
  assert.equal(firstOutcome.current, false, 'superseded response is marked non-current')
  const peek = cache.peek()
  assert.equal(peek.key, 's1\u0000second')
  assert.deepEqual(peek.value, { skills: [{ name: 'second' }], mcp: [{ target: 'm2' }] })
  assert.equal(fetches, 2)
})

test('recommendations: different session never reuses the previous session cache', async () => {
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = async (sessionId) => {
    fetches += 1
    return { skills: [{ name: sessionId }], mcp: [] }
  }
  await cache.request('s1', 'draft', fetcher).promise
  const other = cache.request('s2', 'draft', fetcher)
  assert.equal(other.action, 'fetch')
  await other.promise
  assert.equal(fetches, 2)
  assert.deepEqual(cache.peek().value, { skills: [{ name: 's2' }], mcp: [] })
})

test('recommendations: reset drops cached and in-flight contributions', async () => {
  const gate = deferred()
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = async () => {
    fetches += 1
    return fetches === 1 ? gate.promise : { skills: [{ name: 'fresh' }], mcp: [] }
  }
  const pending = cache.request('s1', 'draft', fetcher)
  cache.reset()
  assert.equal(cache.peek(), null)
  gate.resolve({ skills: [{ name: 'late' }], mcp: [] })
  const late = await pending.promise
  assert.equal(late.current, false)
  assert.equal(cache.peek(), null, 'late response never repopulates a reset cache')

  const reopened = cache.request('s1', 'draft', fetcher)
  assert.equal(reopened.action, 'fetch')
  const outcome = await reopened.promise
  assert.equal(outcome.current, true)
  assert.deepEqual(cache.peek().value, { skills: [{ name: 'fresh' }], mcp: [] })
  assert.equal(fetches, 2)
})

test('recommendations: a failed fetch is not cached and can be retried', async () => {
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = async () => {
    fetches += 1
    if (fetches === 1) throw new Error('boom')
    return { skills: [], mcp: [{ target: 'ok' }] }
  }
  const failed = await cache.request('s1', 'draft', fetcher).promise
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'boom')
  assert.equal(failed.current, true)
  const retried = cache.request('s1', 'draft', fetcher)
  assert.equal(retried.action, 'fetch')
  const recovered = await retried.promise
  assert.equal(recovered.ok, true)
  assert.equal(fetches, 2)
})

test('recommendations: missing session and fetcher are handled', () => {
  const cache = createRecommendationCache()
  assert.deepEqual(cache.request(undefined, 'draft', async () => ({ skills: [], mcp: [] })), { action: 'skipped' })
  assert.deepEqual(cache.request('', 'draft', async () => ({ skills: [], mcp: [] })), { action: 'skipped' })
  assert.throws(() => cache.request('s1', 'draft', null), TypeError)
  assert.equal(cache.peek(), null)
})

test('recommendations switch simulation: Skills ↔ Workflow ↔ MCP keeps one composer-candidates request', async () => {
  let fetches = 0
  const cache = createRecommendationCache()
  const fetcher = async (sessionId, query) => {
    fetches += 1
    return { skills: [{ name: `${sessionId}:${query}` }], mcp: [] }
  }
  const waiting = []
  const handlers = {
    workflows: () => waiting.push('workflows:tab'),
    skills: () => waiting.push('skills:tab'),
    disabled: () => waiting.push('disabled'),
    catalog: () => waiting.push('catalog'),
    recommendations: (ctx) => {
      waiting.push(`recommendations:${ctx.reason}`)
      const result = cache.request('s1', 'draft', fetcher)
      assert.notEqual(result.action, 'fetch')
    },
  }
  // Panel opens on Skills after the opener already kicked off recommendations:
  // model the first request explicitly, then every tab switch must reuse it.
  const opening = cache.request('s1', 'draft', fetcher)
  assert.equal(opening.action, 'fetch')
  await opening.promise
  assert.equal(fetches, 1)

  for (const tab of ['skills', 'workflow', 'mcp', 'workflow', 'mcp', 'skills']) {
    runTabResources(tab, handlers, { reason: 'tab' })
  }
  assert.equal(fetches, 1, 'repeated MCP/WF switches never repeat composer-candidates')
  assert.deepEqual(waiting.filter((entry) => entry.startsWith('recommendations:')), [
    'recommendations:tab', 'recommendations:tab', 'recommendations:tab', 'recommendations:tab',
  ])
  // Closing and reopening (reset) starts one fresh request, then reuse resumes.
  cache.reset()
  const reopened = cache.request('s1', 'draft', fetcher)
  assert.equal(reopened.action, 'fetch')
  await reopened.promise
  assert.equal(fetches, 2)
})

test('scheduleIdleWork defers work to an idle callback and can be cancelled', () => {
  const calls = []
  let pending = null
  let cancelled = null
  const target = {
    requestIdleCallback(fn, options) {
      pending = fn
      calls.push(options)
      return 7
    },
    cancelIdleCallback(id) { cancelled = id },
  }
  let ran = 0
  const cancel = scheduleIdleWork(() => { ran += 1 }, { target, timeoutMs: 400 })
  assert.equal(ran, 0, 'nothing runs synchronously')
  assert.equal(pending !== null, true, 'work is queued for idle time')
  assert.deepEqual(calls, [{ timeout: 400 }])
  cancel()
  assert.equal(cancelled, 7)
  pending()
  assert.equal(ran, 0, 'a cancelled idle callback never runs its work')
  assert.throws(() => scheduleIdleWork(null), TypeError)
})

test('scheduleIdleWork falls back to a zero-delay timer without requestIdleCallback', async () => {
  let timer = null
  let cleared = null
  const target = {
    setTimeout(fn, ms) { timer = { fn, ms }; return 11 },
    clearTimeout(id) { cleared = id },
  }
  let ran = 0
  scheduleIdleWork(() => { ran += 1 }, { target })
  assert.equal(timer.ms, 0)
  timer.fn()
  assert.equal(ran, 1, 'fallback timer runs the work')
  const cancel = scheduleIdleWork(() => { ran += 1 }, { target })
  cancel()
  assert.equal(cleared, 11)
  assert.equal(ran, 1)
})

test('prewarm before first click: idle fetch completes, click within TTL hits cache, late open refreshes in background', async () => {
  let clock = 0
  let fetches = 0
  const first = deferred()
  const listA = [workflow('wf-01')]
  const listB = [workflow('wf-01'), workflow('wf-02')]
  const cache = createWorkflowCache({
    fetchWorkflows: () => {
      fetches += 1
      return fetches === 1 ? first.promise : Promise.resolve(listB)
    },
    now: () => clock,
    perf: createPerf(),
  })
  // Mount: idle prewarm starts the one request before any click.
  const prewarm = cache.request({ reason: 'prewarm' })
  assert.equal(prewarm.status, 'miss')
  assert.equal(fetches, 1)
  first.resolve(listA)
  await prewarm.promise
  // First click on the Workflow tab inside the TTL: cached, no new request.
  clock = 2000
  const click = cache.request({ reason: 'tab' })
  assert.equal(click.status, 'fresh')
  assert.deepEqual(click.workflows.map((entry) => entry.name), ['wf-01'])
  assert.equal(click.promise, null)
  assert.equal(click.loading, false)
  assert.equal(fetches, 1)
  // Opening the panel much later (after TTL): the stale list is shown at once
  // and exactly one background refresh replaces it.
  clock = 30000
  const lateOpen = cache.request({ reason: 'open' })
  assert.equal(lateOpen.status, 'stale')
  assert.deepEqual(lateOpen.workflows.map((entry) => entry.name), ['wf-01'])
  assert.equal(lateOpen.loading, false)
  assert.equal(fetches, 2)
  const outcome = await lateOpen.promise
  assert.equal(outcome.ok, true)
  assert.deepEqual(cache.peek().workflows.map((entry) => entry.name), ['wf-01', 'wf-02'])
})

test('prewarm still in flight shares one request with an immediate Workflow click', async () => {
  const pending = deferred()
  let fetches = 0
  const cache = createWorkflowCache({
    fetchWorkflows: () => { fetches += 1; return pending.promise },
    now: () => 0,
    perf: createPerf(),
  })
  const warm = cache.request({ reason: 'prewarm' })
  const click = cache.request({ reason: 'tab' })
  assert.equal(fetches, 1)
  assert.equal(click.promise, warm.promise, 'the click subscribes to the in-flight prewarm request')
  assert.equal(click.loading, true)
  pending.resolve([workflow('wf-01')])
  const outcome = await click.promise
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.workflows.map((entry) => entry.name), ['wf-01'])
  assert.equal(fetches, 1)
})
