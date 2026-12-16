import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import {
  canRevokeMcpTool,
  classifyMcpServerTools,
  clearMcpCatalogCache,
  fetchMcpSlashCatalog as load,
  invalidateMcpCatalogCache,
  peekMcpCatalog,
  revokeMcpSessionTool,
} from '../src/client/mcp-slash-source.js'
import * as realSource from '../src/client/mcp-slash-source.js'

const response = (sessionId, name = 'one') => Response.json({ ok: true, sessionId, servers: [{ name }] })
test.beforeEach(clearMcpCatalogCache)

test('one request survives tab cancellation; warm reopen reads synchronously', async t => {
  const gate = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', () => gate.promise)
  const controller = new AbortController()
  const first = load('a', { signal: controller.signal })
  controller.abort()
  const next = load('a')
  assert.equal((await first).aborted, true)
  gate.resolve(response('a'))
  const result = await next
  assert.equal(peekMcpCatalog('a'), result)
  assert.equal(await load('a'), result)
  assert.equal(fetch.mock.callCount(), 1)
})

test('invalidation prevents stale in-flight data overwriting new grants', async t => {
  const gate = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', async () => response('a', 'new'))
  fetch.mock.mockImplementationOnce(() => gate.promise)
  const stale = load('a')
  invalidateMcpCatalogCache('a')
  await load('a')
  gate.resolve(response('a', 'old'))
  assert.equal((await stale).ok, false)
  assert.equal(peekMcpCatalog('a').servers[0].name, 'new')
  assert.equal(fetch.mock.callCount(), 2)
})

test('missing, mismatched and failed responses never populate another session', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => response('a'))
  assert.equal((await load(' ')).ok, false)
  assert.equal((await load('b')).ok, false)
  assert.equal(peekMcpCatalog('b'), null)
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
  assert.equal((await load('a')).status, 503)
  assert.equal((await load('a')).ok, true)
  assert.equal(fetch.mock.callCount(), 3)
})

test('expiry and explicit refresh bypass cached responses', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const fetch = t.mock.method(globalThis, 'fetch', async () => response('a'))
  await load('a')
  t.mock.timers.tick(4001)
  assert.equal(peekMcpCatalog('a'), null)
  await load('a')
  await load('a', { force: true })
  assert.equal(fetch.mock.callCount(), 3)
})

test('session-held tool statuses are available and revocable, including session_ttl', () => {
  for (const status of ['session_granted', 'session_active', 'session_ttl']) {
    assert.equal(canRevokeMcpTool(status), true, status)
  }
  for (const status of ['available', 'enableable', 'always_tool', '', undefined]) {
    assert.equal(canRevokeMcpTool(status), false, String(status))
  }
  const { availableTools, enableableTools } = classifyMcpServerTools({
    tools: [{ publicName: 'mcp__demo__credits', toolName: 'credits', status: 'session_ttl' }],
  })
  assert.deepEqual(availableTools.map(tool => tool.publicName), ['mcp__demo__credits'])
  assert.equal(availableTools[0].status, 'session_ttl')
  assert.deepEqual(enableableTools, [])
})

test('revoking a session_ttl tool invalidates the cached catalog and refetches', async t => {
  let catalogCalls = 0
  const ttl = {
    ok: true, sessionId: 'a',
    servers: [{ connectionKey: 'conn', serverName: 'demo', tools: [{ publicName: 'mcp__demo__credits', toolName: 'credits', status: 'session_ttl' }] }],
  }
  const removed = {
    ok: true, sessionId: 'a',
    servers: [{ connectionKey: 'conn', serverName: 'demo', tools: [{ publicName: 'mcp__demo__credits', toolName: 'credits', status: 'enableable' }] }],
  }
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).startsWith('/mcp-connector/session-tool-revoke')) return Response.json({ ok: true })
    catalogCalls += 1
    return Response.json(catalogCalls === 1 ? ttl : removed)
  })
  const first = await load('a')
  assert.equal(classifyMcpServerTools(first.servers[0]).availableTools[0].status, 'session_ttl')
  const result = await revokeMcpSessionTool({ sessionId: 'a', connectionKey: 'conn', publicName: 'mcp__demo__credits' })
  assert.equal(result.ok, true)
  assert.equal(peekMcpCatalog('a'), null)
  const fresh = await load('a')
  assert.equal(classifyMcpServerTools(fresh.servers[0]).availableTools.length, 0)
  assert.equal(classifyMcpServerTools(fresh.servers[0]).enableableTools[0].status, 'enableable')
  assert.equal(fetch.mock.callCount(), 3)
})

test('a rejected shared request settles signal waiters with a failure and does not poison the cache', async t => {
  const hostile = new Proxy({}, { get() { throw new Error('hostile error') } })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) throw hostile
    return response('a')
  })
  const settled = await Promise.race([
    load('a', { signal: new AbortController().signal }),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 100)),
  ])
  assert.notEqual(settled, 'timeout')
  assert.equal(settled.ok, false)
  assert.equal(typeof settled.error, 'string')
  assert.ok(settled.error.length > 0)
  assert.equal(peekMcpCatalog('a'), null)
  const retried = await load('a')
  assert.equal(retried.ok, true)
  assert.equal(peekMcpCatalog('a').servers[0].name, 'one')
  assert.equal(calls, 2)
})

const toolStatus = 'session_ttl'
const renderCatalog = {
  ok: true,
  sessionId: 'sess_ttl',
  workspaceId: null,
  supportsToolAlways: false,
  groups: [],
  visibleGroups: null,
  servers: [{
    connectionKey: 'conn_ttl',
    serverName: 'demo',
    name: 'Demo',
    enabled: true,
    injectionMode: 'session',
    activeToolCount: 1,
    totalToolCount: 1,
    scope: { global: true, label: '全局' },
    supportsToolAlways: false,
    tools: [{ publicName: 'mcp__demo__credits', toolName: 'credits', description: 'credits tool', status: toolStatus }],
  }],
}

function createFakeReact() {
  const Fragment = Symbol('Fragment')
  const effects = []
  const createElement = (type, props, ...children) => ({
    type,
    props: {
      ...(props ?? {}),
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    },
  })
  const useState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}]
  const useRef = (initial) => ({ current: initial })
  const useCallback = (fn) => fn
  const useEffect = (fn) => { effects.push(fn) }
  const React = { Fragment, createElement, useState, useRef, useCallback, useEffect }
  return { reactModule: { ...React, default: React }, effects }
}

async function loadMcpTabComponent(catalog) {
  const source = await readFile(new URL('../src/client/mcp-tab.jsx', import.meta.url), 'utf8')
  const { code, warnings } = await transform(source, {
    loader: 'jsx',
    jsx: 'transform',
    format: 'cjs',
    target: 'node20',
    sourcefile: 'mcp-tab.jsx',
  })
  assert.deepEqual(warnings, [])
  const { reactModule, effects } = createFakeReact()
  const perfMarks = []
  const fakeSource = {
    ...realSource,
    peekMcpCatalog: () => catalog,
    fetchMcpSlashCatalog: () => new Promise(() => {}),
    createMcpStatusSubscription: () => ({ dispose() {} }),
  }
  const module = { exports: {} }
  const requireShim = (id) => {
    if (id === 'react') return reactModule
    if (id === './mcp-slash-source.js') return fakeSource
    if (id === './panel-loading.js') return { performanceMark: (name, detail) => { perfMarks.push({ name, detail }) } }
    throw new Error(`unexpected require: ${id}`)
  }
  new Function('require', 'module', 'exports', code)(requireShim, module, module.exports)
  return { McpTab: module.exports.McpTab, effects, perfMarks }
}

function collectNodes(node, out = []) {
  if (node == null || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  if (node.props && 'children' in node.props) collectNodes(node.props.children, out)
  return out
}

async function renderMcpTab(catalog, { query = 'credits', sessionId = 'sess_ttl' } = {}) {
  const { McpTab, effects, perfMarks } = await loadMcpTabComponent(catalog)
  const inserted = []
  const tree = McpTab({ sessionId, query, recommended: [], onInsert: (text) => { inserted.push(text) }, listStyle: {} })
  for (const effect of effects) effect()
  return { nodes: collectNodes(tree), perfMarks, inserted }
}

test('MCP tab renders catalog markers and a removable session_ttl tool', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('render test must not fetch') })
  const { nodes, perfMarks } = await renderMcpTab(renderCatalog)
  const roots = nodes.filter(node => node.props && node.props['data-dsh-mcp-state'] !== undefined)
  assert.equal(roots.length, 1)
  const root = roots[0]
  assert.equal(root.props['data-dsh-mcp-state'], 'ready')
  assert.equal(root.props['data-dsh-mcp-session'], 'sess_ttl')
  assert.equal(root.props['data-dsh-mcp-groups'], 0)
  assert.equal(root.props['data-dsh-mcp-servers'], 1)
  assert.equal(root.props['data-dsh-mcp-tools'], 1)
  assert.ok(nodes.some(node => node.props && node.props['data-dsh-mcp-server'] === 'demo'))
  const toolNode = nodes.find(node => node.props && node.props['data-dsh-mcp-tool'] === 'mcp__demo__credits')
  assert.ok(toolNode, 'tool row should render')
  assert.equal(toolNode.props['data-dsh-mcp-tool-status'], 'session_ttl')
  const revoke = nodes.find(node => node.type === 'button' && node.props && node.props['data-dsh-mcp-action'] === 'revoke')
  assert.ok(revoke, 'session_ttl tool should offer 移除')
  assert.equal(revoke.props.children, '移除')
  assert.equal(nodes.some(node => node.type === 'button' && node.props && node.props['data-dsh-mcp-action'] === 'grant'), false)
  assert.deepEqual(perfMarks, [{
    name: 'render:mcp-data',
    detail: { sessionId: 'sess_ttl', groups: 0, servers: 1, tools: 1, loading: false },
  }])
})

test('MCP tab exposes a loading marker instead of a ready marker before data arrives', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('render test must not fetch') })
  const { nodes, perfMarks } = await renderMcpTab(null)
  const roots = nodes.filter(node => node.props && node.props['data-dsh-mcp-state'] !== undefined)
  assert.equal(roots.length, 1)
  assert.equal(roots[0].props['data-dsh-mcp-state'], 'loading')
  assert.equal(roots[0].props['data-dsh-mcp-session'], 'sess_ttl')
  assert.equal(roots[0].props.children, '加载 MCP 目录中…')
  assert.deepEqual(perfMarks, [])
})

test('catalog fetch normalizes disabled servers, unavailable members, connection state and injection issue', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true,
    sessionId: 'sess_contract',
    workspaceId: 'ws_1',
    supportsToolAlways: true,
    disabledServers: [{ serverName: ' off ', name: ' Off Studio ' }, { serverName: '', name: 'drop' }],
    groups: [{
      alias: '@影视',
      label: '影视',
      servers: ['tmdb', 'film-studio'],
      unavailableMembers: [
        { serverName: ' film-studio ', reason: 'disabled' },
        { serverName: '', reason: 'missing' },
        { serverName: 'ghost' },
      ],
    }],
    servers: [{
      serverName: 'tmdb',
      name: 'TMDB',
      enabled: true,
      connectionState: ' degraded ',
      sessionInjectionIssue: ' 会话注入不可用：请先重新授权 ',
      tools: [{ publicName: 'mcp__tmdb__search', toolName: 'search', status: 'unavailable' }],
    }],
  }))
  const result = await load('sess_contract', { force: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.disabledServers, [{ serverName: 'off', name: 'Off Studio' }])
  assert.deepEqual(result.groups[0].servers, ['tmdb', 'film-studio'])
  assert.deepEqual(result.groups[0].unavailableMembers, [
    { serverName: 'film-studio', reason: 'disabled' },
    { serverName: 'ghost', reason: 'unavailable' },
  ])
  assert.equal(result.servers[0].connectionState, 'degraded')
  assert.equal(result.servers[0].sessionInjectionIssue, '会话注入不可用：请先重新授权')

  const missingSession = await load(' ')
  assert.equal(missingSession.ok, false)
  assert.deepEqual(missingSession.disabledServers, [])
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
  const failed = await load('sess_contract', { force: true })
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.disabledServers, [])
})

test('unavailable and unobserved tools never become enableable; new labels are localized', () => {
  const partitioned = classifyMcpServerTools({
    tools: [
      { publicName: 'a', toolName: 'a', status: 'enableable' },
      { publicName: 'b', toolName: 'b', status: 'unavailable' },
      { publicName: 'c', toolName: 'c' },
      { publicName: 'd', toolName: 'd', status: 'session_ttl' },
      { publicName: 'e', toolName: 'e', status: 'weird' },
    ],
  })
  assert.deepEqual(partitioned.availableTools.map((t) => t.publicName), ['d'])
  assert.deepEqual(partitioned.enableableTools.map((t) => t.publicName), ['a'])
  assert.deepEqual(partitioned.unavailableTools.map((t) => t.publicName), ['b', 'c', 'e'])
  assert.equal(classifyMcpServerTools(null).unavailableTools.length, 0)
  assert.equal(realSource.isMcpToolEnableable({}), false)
  assert.equal(realSource.isMcpToolEnableable({ status: 'unavailable' }), false)
  assert.equal(realSource.isMcpToolEnableable({ status: 'weird' }), false)
  assert.equal(realSource.isMcpToolEnableable({ status: 'enableable' }), true)
  assert.equal(realSource.formatMcpToolStatusLabel('unavailable'), '仅缓存 · 未观测')
  assert.equal(realSource.formatMcpUnavailableReason('disabled'), '已停用')
  assert.equal(realSource.formatMcpUnavailableReason('missing'), '未安装')
  assert.equal(realSource.formatMcpUnavailableReason('unavailable'), '不可用')
  assert.equal(realSource.formatMcpUnavailableReason(''), '不可用')
  assert.equal(realSource.formatMcpUnavailableReason('removed'), 'removed')
  assert.equal(realSource.formatMcpConnectionState('healthy'), '已连接')
  assert.equal(realSource.formatMcpConnectionState('degraded'), '部分异常')
  assert.equal(realSource.formatMcpConnectionState('recovering'), '自动重试中')
  assert.equal(realSource.formatMcpConnectionState('reauth'), '需重新授权')
  assert.equal(realSource.formatMcpConnectionState('unavailable'), '连接异常')
  assert.equal(realSource.formatMcpConnectionState('unknown'), '状态未知')
  assert.equal(realSource.formatMcpConnectionState(''), '')
  assert.equal(realSource.formatMcpConnectionState('custom-state'), 'custom-state')
})

test('slash candidates keep unavailable groups visible but unselectable and list disabled servers display-only', () => {
  const catalog = {
    ok: true,
    groups: [
      {
        alias: '@影视',
        label: '影视',
        servers: ['tmdb', 'ghost'],
        unavailableMembers: [
          { serverName: 'film-studio', reason: 'disabled' },
          { serverName: 'old', reason: 'missing' },
        ],
      },
      {
        alias: '@空',
        label: '空组',
        servers: ['ghost'],
        unavailableMembers: [{ serverName: 'down', reason: 'unavailable' }],
      },
    ],
    disabledServers: [{ serverName: 'off', name: 'Off Studio' }, { serverName: 'tmdb', name: 'duplicate' }],
    servers: [{
      serverName: 'tmdb',
      name: 'TMDB',
      enabled: true,
      connectionState: 'recovering',
      sessionInjectionIssue: '注入受限',
      injectionMode: 'always',
      tools: [{ toolName: 'search', status: 'available' }],
    }],
  }
  const items = realSource.buildMcpSlashCandidates(catalog)
  const film = items.find((item) => item.kind === 'group' && item.target === '@影视')
  assert.ok(film, 'group with actionable and unavailable members should stay listed')
  assert.equal(film.insertText, '/mcp @影视 ')
  assert.equal(film.disabled, undefined)
  assert.ok(film.description.includes('tmdb'))
  assert.equal(film.description.includes('ghost'), false)
  assert.ok(film.description.includes('不可用：film-studio（已停用）、old（未安装）'))
  assert.deepEqual(film.unavailableMembers, [
    { serverName: 'film-studio', reason: 'disabled' },
    { serverName: 'old', reason: 'missing' },
  ])

  const emptyGroup = items.find((item) => item.kind === 'group' && item.target === '@空')
  assert.ok(emptyGroup, 'group with only unavailable members must still be displayed')
  assert.equal(emptyGroup.insertText, '')
  assert.equal(emptyGroup.disabled, true)
  assert.equal(emptyGroup.selectable, false)
  assert.ok(emptyGroup.description.includes('down（不可用）'))

  const serverItem = items.find((item) => item.kind === 'server')
  assert.ok(serverItem.description.includes('连接：自动重试中'))
  assert.ok(serverItem.description.includes('注入受限'))

  const disabledItems = items.filter((item) => item.kind === 'disabled-server')
  assert.equal(disabledItems.length, 1, 'enabled duplicate must not appear as disabled')
  const off = disabledItems[0]
  assert.equal(off.target, 'off')
  assert.equal(off.disabled, true)
  assert.equal(off.selectable, false)
  assert.equal(off.insertText, '')
  assert.ok(off.description.includes('已停用 · 不可启用'))
  assert.ok(off.description.includes('Off Studio'))

  assert.ok(realSource.filterMcpCandidates(items, 'off').some((item) => item.target === 'off'))
  assert.ok(realSource.filterMcpCandidates(items, '未安装').some((item) => item.target === '@影视'))
  assert.ok(realSource.filterMcpCandidates(items, '注入受限').some((item) => item.kind === 'server'))

  let source = null
  realSource.installMcpSlashSource({ registerSource(registered) { source = registered; return () => {} } })
  assert.deepEqual(source.onPick({ candidate: off }), { text: '' })
  assert.deepEqual(source.onPick({ candidate: { disabled: true } }), { text: '' })
  assert.deepEqual(source.onPick({ candidate: { selectable: false } }), { text: '' })
  assert.deepEqual(source.onPick({ candidate: emptyGroup }), { text: '' })
  assert.deepEqual(source.onPick({ candidate: film }), { text: '/mcp @影视 ' })
  assert.deepEqual(source.onPick({ candidate: {} }), { text: '/mcp ' })
})

const richCatalog = {
  ok: true,
  sessionId: 'sess_rich',
  workspaceId: 'ws_1',
  supportsToolAlways: true,
  visibleGroups: null,
  groups: [
    {
      alias: '@影视',
      label: '影视',
      servers: ['tmdb'],
      unavailableMembers: [
        { serverName: 'film-studio', reason: 'disabled' },
        { serverName: 'old', reason: 'missing' },
      ],
    },
    {
      alias: '@空',
      label: '空组',
      servers: [],
      unavailableMembers: [{ serverName: 'gone', reason: 'unavailable' }],
    },
  ],
  disabledServers: [{ serverName: 'off', name: '停用服务' }],
  servers: [{
    connectionKey: 'conn_tmdb',
    serverName: 'tmdb',
    name: 'TMDB',
    enabled: true,
    injectionMode: 'session',
    activeToolCount: 1,
    totalToolCount: 3,
    scope: { global: true, label: '全局' },
    supportsToolAlways: true,
    connectionState: 'degraded',
    sessionInjectionIssue: '会话注入不可用：请先重新授权',
    tools: [
      { publicName: 'mcp__tmdb__search', toolName: 'search', description: 'search tool', status: 'available' },
      { publicName: 'mcp__tmdb__details', toolName: 'details', description: 'details tool', status: 'enableable' },
      { publicName: 'mcp__tmdb__cached', toolName: 'cached', description: 'cached tool', status: 'unavailable' },
    ],
  }],
}

test('MCP tab displays unavailable groups, disabled servers, connection health and non-enableable tools safely', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('render test must not fetch') })

  const overview = await renderMcpTab(richCatalog, { query: '', sessionId: 'sess_rich' })
  const overviewRoot = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-state'] === 'ready')
  assert.ok(overviewRoot)
  assert.equal(overviewRoot.props['data-dsh-mcp-disabled-servers'], 1)
  assert.equal(overviewRoot.props['data-dsh-mcp-tools'], 3)

  const actionableGroup = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-group'] === '@影视')
  assert.ok(actionableGroup)
  assert.equal(actionableGroup.props['data-dsh-mcp-group-actionable'], 1)
  assert.equal(actionableGroup.props['data-dsh-mcp-group-unavailable'], 2)
  assert.equal(actionableGroup.props.disabled, false)
  actionableGroup.props.onClick()
  assert.deepEqual(overview.inserted, ['/mcp @影视 '])
  const unavailableList = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-group-unavailable-list'])
  assert.equal(unavailableList.props.children, '不可用：film-studio（已停用）、old（未安装）')

  const emptyGroup = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-group'] === '@空')
  assert.ok(emptyGroup)
  assert.equal(emptyGroup.props['data-dsh-mcp-group-actionable'], 0)
  assert.equal(emptyGroup.props.disabled, true)
  assert.equal(emptyGroup.props.title, '该组没有当前可用的服务，无法一键启用')
  emptyGroup.props.onClick()
  assert.deepEqual(overview.inserted, ['/mcp @影视 '], 'disabled group must not insert')
  assert.ok(overview.nodes.some((node) => typeof node.props?.children === 'string' && node.props.children.includes('gone（不可用）')))

  const serverRow = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-server'] === 'tmdb')
  assert.ok(serverRow)
  assert.equal(serverRow.props['data-dsh-mcp-connection-state'], 'degraded')
  assert.equal(serverRow.props['data-dsh-mcp-injection-issue'], '会话注入不可用：请先重新授权')
  const stateBadge = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-connection-state-badge'] === 'degraded')
  assert.ok(stateBadge)
  assert.equal(stateBadge.props.children, '连接：部分异常')
  const issueBanner = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-injection-issue-banner'])
  assert.ok(issueBanner)
  assert.equal(issueBanner.props.children, '会话注入不可用：请先重新授权')

  const disabledServer = overview.nodes.find((node) => node.props && node.props['data-dsh-mcp-disabled-server'] === 'off')
  assert.ok(disabledServer)
  assert.equal(typeof disabledServer.props.onClick, 'undefined')
  assert.equal(disabledServer.props.role, undefined)
  assert.equal(collectNodes(disabledServer).some((node) => node.type === 'button'), false, 'disabled server row must not be clickable')
  assert.ok(collectNodes(disabledServer).some((node) => typeof node.props?.children === 'string' && node.props.children.includes('停用服务 · 已停用 · 不可启用')))
  assert.ok(collectNodes(disabledServer).some((node) => node.props?.children === '已停用'))

  const expanded = await renderMcpTab(richCatalog, { query: 'tmdb', sessionId: 'sess_rich' })
  const tools = expanded.nodes.filter((node) => node.props && node.props['data-dsh-mcp-tool'])
  assert.deepEqual(tools.map((node) => node.props['data-dsh-mcp-tool']).sort(), [
    'mcp__tmdb__cached', 'mcp__tmdb__details', 'mcp__tmdb__search',
  ])
  const cachedTool = tools.find((node) => node.props['data-dsh-mcp-tool'] === 'mcp__tmdb__cached')
  assert.equal(cachedTool.props['data-dsh-mcp-tool-status'], 'unavailable')
  assert.equal(cachedTool.props['data-dsh-mcp-tool-unavailable'], 'true')
  assert.equal(collectNodes(cachedTool).some((node) => node.type === 'button'), false, 'unavailable tool row must have no actions')
  assert.ok(collectNodes(cachedTool).some((node) => node.props?.children === '仅缓存 · 未观测'))
  const grantButtons = expanded.nodes.filter((node) => node.type === 'button' && node.props?.['data-dsh-mcp-action'] === 'grant')
  assert.equal(grantButtons.length, 1, 'only the enableable tool may be granted')
  const grantRow = tools.find((node) => collectNodes(node).some((child) => child.props?.['data-dsh-mcp-action'] === 'grant'))
  assert.equal(grantRow.props['data-dsh-mcp-tool'], 'mcp__tmdb__details')
  assert.equal(expanded.nodes.some((node) => node.props?.['data-dsh-mcp-action'] === 'revoke'), false)
})

test('explicit unresolved workspaceId catalog is not locked into cache and refetches with scope', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) {
      return Response.json({ ok: true, sessionId: 'sess_ws', workspaceId: null, servers: [{ name: 'global-only' }] })
    }
    return Response.json({ ok: true, sessionId: 'sess_ws', workspaceId: 'ws-resolved', servers: [{ name: 'scoped' }] })
  })
  const warm = await load('sess_ws')
  assert.equal(warm.ok, true)
  assert.equal(warm.workspaceId, null)
  assert.equal(peekMcpCatalog('sess_ws'), null, 'explicit null workspace result must not be cached')
  const opened = await load('sess_ws')
  assert.equal(opened.workspaceId, 'ws-resolved')
  assert.equal(peekMcpCatalog('sess_ws').servers[0].name, 'scoped')
  assert.equal(calls, 2)
})

test('explicit unresolved workspaceId prewarm is shared while in flight then refetched on tab open', async t => {
  const gate = Promise.withResolvers()
  let calls = 0
  t.mock.method(globalThis, 'fetch', () => {
    calls += 1
    return calls === 1
      ? gate.promise
      : Promise.resolve(Response.json({ ok: true, sessionId: 'sess_sw', workspaceId: 'ws-after-resolve', servers: [{ name: 'scoped' }] }))
  })
  const prewarm = load('sess_sw')
  const openedImmediately = load('sess_sw')
  assert.equal(calls, 1, 'in-flight prewarm must be shared with the first open')
  gate.resolve(Response.json({ ok: true, sessionId: 'sess_sw', workspaceId: null, servers: [{ name: 'global-only' }] }))
  assert.equal((await prewarm).workspaceId, null)
  assert.equal(peekMcpCatalog('sess_sw'), null)
  assert.equal((await openedImmediately).workspaceId, null)
  const opened = await load('sess_sw')
  assert.equal(opened.workspaceId, 'ws-after-resolve')
  assert.equal(peekMcpCatalog('sess_sw').servers[0].name, 'scoped')
  assert.equal(calls, 2)
})

test('legacy host omitting workspaceId still caches catalog (no forced refetch)', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => response('sess_legacy'))
  const first = await load('sess_legacy')
  assert.equal(first.ok, true)
  assert.equal(first.workspaceId, null)
  assert.equal(peekMcpCatalog('sess_legacy'), first)
  const second = await load('sess_legacy')
  assert.equal(second, first)
  assert.equal(fetch.mock.callCount(), 1)
})
