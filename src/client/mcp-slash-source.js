/**
 * `/mcp` slash completion source & shared catalog helpers for `skill-workbench`.
 *
 * Registers `{ trigger: '/', name: 'mcp', order: 1 }` on `ctx.inputTriggers`
 * (strictly isolated with `try/catch` so conflicts or kernel differences never
 * break the composer). Pulls sanitized catalog data from
 * `GET /mcp-connector/slash-catalog?sessionId=<id>` and supports Chinese,
 * English, and pinyin matching across `@领域` groups, servers, and `drop`.
 *
 * Fail-closed & session-scoped:
 * - Never sends an un-scoped catalog request when `sessionId` is missing/empty.
 * - Rejects mismatched `sessionId` responses from stale requests.
 * - Supports per-tool session grant/revoke via `/mcp-connector/session-tool-grant`
 *   and `/mcp-connector/session-tool-revoke`.
 *
 * @module dsh-skill-picker/client/mcp-slash-source
 */

import { pinyin } from 'pinyin-pro'

const CATALOG_TTL_MS = 4000
const catalogCache = new Map()
// Successful catalogs that explicitly report an unresolved workspace (workspaceId
// present but null/blank) may only contain global items because the host has not
// resolved the workspace yet. They are safe to share with in-flight waiters but
// must not be locked into the cache; a later tab open should refetch. Legacy hosts
// that omit the workspaceId field entirely keep the previous caching behavior.
const uncacheableCatalogResults = new WeakSet()
const pinyinCache = new Map()

/** Clear cached MCP slash catalogs (for tests and reconnects). */
export function clearMcpCatalogCache() {
  catalogCache.clear()
}

/** Invalidate cached MCP slash catalog for a single session (or all when omitted). */
export function invalidateMcpCatalogCache(sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (sid !== '') {
    catalogCache.delete(sid)
    return true
  }
  catalogCache.clear()
  return true
}

/** Build cached spaced/joined/initials pinyin search string for Chinese/English text. */
export function mcpPinyinText(text) {
  const input = String(text ?? '')
  if (input === '') return ''
  const cached = pinyinCache.get(input)
  if (cached !== undefined) return cached
  let out = ''
  try {
    const base = { toneType: 'none', nonZh: 'consecutive' }
    const spaced = pinyin(input, base)
    const joined = pinyin(input, { ...base, separator: '' })
    const firstSpaced = pinyin(input, { ...base, pattern: 'first' })
    const firstJoined = pinyin(input, { ...base, pattern: 'first', separator: '' })
    out = `${spaced} ${joined} ${firstSpaced} ${firstJoined}`.toLowerCase()
  } catch {
    out = ''
  }
  pinyinCache.set(input, out)
  return out
}

/**
 * Fetch sanitized MCP slash catalog for a session from `dsh-mcp-connector`.
 * Fail-closed when `sessionId` is empty: never sends a request without `sessionId`
 * and never falls back to a shared default cache.
 * Never throws; returns `{ ok, sessionId, groups, servers, error? }`.
 */
export async function fetchMcpSlashCatalog(sessionId, { force = false, timeoutMs = 1500, signal } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (sid === '') {
    return {
      ok: false,
      sessionId: '',
      groups: [],
      servers: [],
      disabledServers: [],
      error: '无法取得当前会话 MCP 列表（缺少会话 ID）',
    }
  }

  const cancelled = { ok: false, sessionId: sid, groups: [], servers: [], disabledServers: [], timedOut: false, aborted: true }
  if (signal?.aborted) return cancelled
  const cached = peekMcpCatalog(sid)
  if (!force && cached) return cached

  // The request belongs to the session, not to a transient tab or slash query.
  let entry = catalogCache.get(sid)
  if (!entry?.pending || entry.timeoutMs !== timeoutMs) {
    entry = { timeoutMs }
    catalogCache.set(sid, entry)
    entry.pending = requestCatalog(sid, timeoutMs)
      .then(result => {
        // A mutation may have invalidated this request while it was in flight.
        if (catalogCache.get(sid) !== entry) return { ...cancelled, aborted: false, error: '目录已变更，请重新打开' }
        if (result.ok && !uncacheableCatalogResults.has(result)) catalogCache.set(sid, { at: Date.now(), value: result })
        else catalogCache.delete(sid)
        return result
      })
      .catch(error => {
        // A broken shared request must settle every waiter (never hang a tab
        // or slash query) and must not leave a poisoned entry in the cache.
        if (catalogCache.get(sid) === entry) catalogCache.delete(sid)
        return {
          ok: false,
          sessionId: sid,
          groups: [],
          servers: [],
          disabledServers: [],
          error: String(error?.message ?? error ?? 'MCP 目录请求失败'),
        }
      })
  }
  if (!signal) return entry.pending
  const pending = entry.pending
  return new Promise(resolve => {
    const abort = () => resolve(cancelled)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(
      result => {
        signal.removeEventListener('abort', abort)
        resolve(result)
      },
      error => {
        signal.removeEventListener('abort', abort)
        resolve({ ...cancelled, aborted: false, error: String(error?.message ?? error ?? 'MCP 目录请求失败') })
      },
    )
  })
}

export function peekMcpCatalog(sid) {
  const cached = catalogCache.get(sid)
  return cached?.value && Date.now() - cached.at < CATALOG_TTL_MS ? cached.value : null
}

function normalizeCatalogUnavailableMember(raw) {
  const serverName = String(raw?.serverName ?? '').trim()
  if (!serverName) return null
  const reason = String(raw?.reason ?? '').trim()
  return { serverName, reason: reason || 'unavailable' }
}

function normalizeCatalogGroup(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    ...raw,
    servers: Array.isArray(raw.servers) ? raw.servers : [],
    unavailableMembers: Array.isArray(raw.unavailableMembers)
      ? raw.unavailableMembers.map(normalizeCatalogUnavailableMember).filter(Boolean)
      : [],
  }
}

function normalizeCatalogServer(raw) {
  if (!raw || typeof raw !== 'object') return null
  const server = { ...raw }
  if (typeof raw.connectionState === 'string') server.connectionState = raw.connectionState.trim()
  if (typeof raw.sessionInjectionIssue === 'string') server.sessionInjectionIssue = raw.sessionInjectionIssue.trim()
  return server
}

function normalizeDisabledServer(raw) {
  const serverName = String(raw?.serverName ?? '').trim()
  if (!serverName) return null
  return { serverName, name: String(raw?.name ?? '').trim() }
}

async function requestCatalog(sid, timeoutMs) {
  const perf = globalThis.performance
  const start = perf?.now()
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  let timer
  let timedOut = false
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  }

  try {
    const qs = `?sessionId=${encodeURIComponent(sid)}`
    const res = await fetch(`/mcp-connector/slash-catalog${qs}`, {
      headers: { accept: 'application/json' },
      signal: controller?.signal,
    })
    if (!res.ok) {
      return { ok: false, status: res.status, sessionId: sid, groups: [], servers: [], disabledServers: [], error: `HTTP ${res.status}` }
    }
    const data = await res.json().catch(() => null)
    if (!data || data.ok !== true) {
      return { ok: false, sessionId: sid, groups: [], servers: [], disabledServers: [], error: data?.error || 'invalid catalog response' }
    }
    const returnedSid = typeof data.sessionId === 'string' ? data.sessionId.trim() : ''
    if (returnedSid !== '' && returnedSid !== sid) {
      return { ok: false, sessionId: sid, groups: [], servers: [], disabledServers: [], error: '会话标识不匹配，已丢弃过期响应' }
    }
    const normalized = {
      ok: true,
      sessionId: returnedSid || sid,
      workspaceId: typeof data.workspaceId === 'string' && data.workspaceId.trim() !== ''
        ? data.workspaceId.trim()
        : null,
      supportsToolAlways: data.supportsToolAlways === true,
      groups: Array.isArray(data.groups) ? data.groups.map(normalizeCatalogGroup).filter(Boolean) : [],
      visibleGroups: Array.isArray(data.visibleGroups) ? data.visibleGroups : null,
      servers: Array.isArray(data.servers) ? data.servers.map(normalizeCatalogServer).filter(Boolean) : [],
      disabledServers: Array.isArray(data.disabledServers) ? data.disabledServers.map(normalizeDisabledServer).filter(Boolean) : [],
    }
    const hasWorkspaceIdField = Object.prototype.hasOwnProperty.call(data, 'workspaceId')
    if (hasWorkspaceIdField && normalized.workspaceId === null) {
      uncacheableCatalogResults.add(normalized)
    }
    return normalized
  } catch (error) {
    const abortError = error?.name === 'AbortError'
    return {
      ok: false,
      sessionId: sid,
      groups: [],
      servers: [],
      disabledServers: [],
      timedOut,
      // External cancellation only: a timeout is reported via timedOut so the
      // UI can retry instead of treating the result as "session switched".
      aborted: abortError && !timedOut,
      error: timedOut
        ? `MCP 目录请求超时（${timeoutMs}ms）`
        : String(error?.message ?? error),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    perf?.clearMeasures?.('skill-picker:mcp:request-response')
    perf?.measure?.('skill-picker:mcp:request-response', { start })
  }
}

/** Whether a server tool is currently usable in this session (`available` / `session_granted` / `session_active` / `session_ttl` / `always_tool`). */
export function isMcpToolAvailable(tool) {
  const status = String(tool?.status ?? '')
  return (
    status === 'available'
    || status === 'session_granted'
    || status === 'session_active'
    || status === 'session_ttl'
    || status === 'always_tool'
  )
}

/** Whether a server tool can be explicitly granted for this session (`enableable`). */
export function isMcpToolEnableable(tool) {
  return String(tool?.status ?? '') === 'enableable'
}

const REVOCABLE_MCP_TOOL_STATUSES = new Set(['session_granted', 'session_active', 'session_ttl'])

/**
 * Whether the per-tool「移除」action applies. Session-held grants — including
 * temporary `session_ttl` grants — can be explicitly revoked; globally
 * available tools and auto-injected/always tools cannot.
 */
export function canRevokeMcpTool(status) {
  return REVOCABLE_MCP_TOOL_STATUSES.has(String(status ?? ''))
}

/** Human-readable label for a tool's session status. */
export function formatMcpToolStatusLabel(status) {
  switch (String(status ?? '')) {
    case 'available':
      return '可用'
    case 'session_granted':
      return '本会话已授权'
    case 'session_active':
      return '本会话已激活'
    case 'session_ttl':
      return '本会话临时可用'
    case 'always_tool':
      return '单工具自动注入'
    case 'enableable':
      return '可为本会话启用'
    case 'unavailable':
      return '仅缓存 · 未观测'
    default:
      return String(status ?? '')
  }
}

/**
 * Partition `server.tools` (C1 contract) into `availableTools`, `enableableTools`
 * and `unavailableTools`. Only explicit `enableable` tools may be granted:
 * cached-but-unobserved tools (`unavailable`) and unknown statuses are never
 * presented as grantable.
 */
export function classifyMcpServerTools(server) {
  const rawTools = Array.isArray(server?.tools) ? server.tools : []
  const availableTools = []
  const enableableTools = []
  const unavailableTools = []
  for (const raw of rawTools) {
    const publicName = String(raw?.publicName ?? '').trim()
    const toolName = String(raw?.toolName ?? publicName).trim()
    if (!publicName && !toolName) continue
    const status = String(raw?.status ?? 'unavailable').trim() || 'unavailable'
    const item = {
      publicName: publicName || toolName,
      toolName: toolName || publicName,
      description: String(raw?.description ?? ''),
      status,
      ...(typeof raw?.alwaysOverride === 'boolean' ? { alwaysOverride: raw.alwaysOverride } : {}),
    }
    if (isMcpToolAvailable(item)) availableTools.push(item)
    else if (isMcpToolEnableable(item)) enableableTools.push(item)
    else unavailableTools.push(item)
  }
  return { availableTools, enableableTools, unavailableTools }
}

/**
 * Grant a single MCP tool for the active session.
 * Calls `POST /mcp-connector/session-tool-grant` with `{ sessionId, connectionKey, publicName }`.
 * Never calls `/mcp <server>` batch activation.
 */
export async function grantMcpSessionTool({ sessionId, connectionKey, publicName, signal } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const key = typeof connectionKey === 'string' ? connectionKey.trim() : ''
  const tool = typeof publicName === 'string' ? publicName.trim() : ''
  if (sid === '') return { ok: false, error: '无法取得当前会话 MCP 列表（缺少会话 ID）' }
  if (key === '' || tool === '') return { ok: false, error: '缺少连接标识或工具标识，无法启用' }

  try {
    const res = await fetch('/mcp-connector/session-tool-grant', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        connectionKey: key,
        publicName: tool,
      }),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        error: String(data?.error ?? data?.message ?? `启用失败（HTTP ${res.status}）`),
      }
    }
    invalidateMcpCatalogCache(sid)
    return {
      ok: true,
      sessionId: sid,
      connectionKey: key,
      publicName: tool,
      nextRequestEffective: true,
      data,
    }
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message ?? error ?? '启用请求失败'),
    }
  }
}

/**
 * Revoke a single session-granted MCP tool for the active session.
 * Calls `POST /mcp-connector/session-tool-revoke` with `{ sessionId, connectionKey, publicName }`.
 */
export async function revokeMcpSessionTool({ sessionId, connectionKey, publicName, signal } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const key = typeof connectionKey === 'string' ? connectionKey.trim() : ''
  const tool = typeof publicName === 'string' ? publicName.trim() : ''
  if (sid === '') return { ok: false, error: '无法取得当前会话 MCP 列表（缺少会话 ID）' }
  if (key === '' || tool === '') return { ok: false, error: '缺少连接标识或工具标识，无法移除' }

  try {
    const res = await fetch('/mcp-connector/session-tool-revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        connectionKey: key,
        publicName: tool,
      }),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        error: String(data?.error ?? data?.message ?? `移除失败（HTTP ${res.status}）`),
      }
    }
    invalidateMcpCatalogCache(sid)
    return {
      ok: true,
      sessionId: sid,
      connectionKey: key,
      publicName: tool,
      data,
    }
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message ?? error ?? '移除请求失败'),
    }
  }
}

/** Format human-readable status tag for one sanitized connector item. */
export function formatMcpStatusText(server) {
  if (!server) return ''
  if (server.injectionMode === 'always') return '自动注入'
  const active = Number(server.activeToolCount) || 0
  const total = Number(server.totalToolCount) || 0
  if (active > 0) return `已开 ${active}/${total}`
  return `未开 · ${total}工具`
}

/** Human-readable label for a group's unavailable member reason. */
export function formatMcpUnavailableReason(reason) {
  const value = String(reason ?? '').trim()
  switch (value) {
    case 'disabled':
      return '已停用'
    case 'missing':
      return '未安装'
    case 'unavailable':
      return '不可用'
    default:
      return value || '不可用'
  }
}

const MCP_CONNECTION_STATE_LABELS = Object.freeze({
  healthy: '已连接',
  connected: '已连接',
  degraded: '部分异常',
  recovering: '自动重试中',
  reauth: '需重新授权',
  'authorization-required': '需授权',
  unavailable: '连接异常',
  disconnected: '未连接',
  disabled: '已停用',
  configured: '已配置',
  'not-checked': '未检查',
  unknown: '状态未知',
})

/** Human-readable label for a server's observed connection health state. */
export function formatMcpConnectionState(state) {
  const value = String(state ?? '').trim()
  if (value === '') return ''
  return MCP_CONNECTION_STATE_LABELS[value] ?? value
}

/**
 * Build unified `/mcp` candidate items covering:
 * - 5 `@领域` domain groups
 * - `drop` deactivation command
 * - enabled MCP servers
 * - visible disabled MCP servers (display-only, never selectable)
 */
export function buildMcpSlashCandidates(catalog) {
  const servers = Array.isArray(catalog?.servers) ? catalog.servers : []
  const disabledServers = Array.isArray(catalog?.disabledServers) ? catalog.disabledServers : []
  const rawGroups = Array.isArray(catalog?.visibleGroups)
    ? catalog.visibleGroups
    : (Array.isArray(catalog?.groups) ? catalog.groups : [])
  const visibleEnabledServers = new Set(
    servers
      .filter((s) => s?.enabled !== false && String(s?.serverName ?? '').trim() !== '')
      .map((s) => String(s.serverName).trim()),
  )
  const filterGroups = Array.isArray(catalog?.visibleGroups)
    || Array.isArray(catalog?.disabledServers)
    || servers.length > 0
    || catalog?.ok === true
  const membersOf = (group) => {
    const raw = Array.isArray(group?.servers) ? group.servers : []
    return filterGroups
      ? raw.filter((srv) => visibleEnabledServers.has(String(srv ?? '').trim()))
      : raw
  }
  const unavailableOf = (group) => (Array.isArray(group?.unavailableMembers) ? group.unavailableMembers : [])
    .map(normalizeCatalogUnavailableMember)
    .filter(Boolean)
  const groups = filterGroups
    ? rawGroups.filter((group) => membersOf(group).length > 0 || unavailableOf(group).length > 0)
    : rawGroups
  const items = []

  for (const group of groups) {
    const alias = String(group?.alias ?? '').trim()
    if (!alias) continue
    const label = String(group?.label ?? '').trim()
    const serverList = membersOf(group).map((srv) => String(srv ?? '').trim()).filter(Boolean)
    const unavailableList = unavailableOf(group)
    const unavailableText = unavailableList
      .map((member) => `${member.serverName}（${formatMcpUnavailableReason(member.reason)}）`)
      .join('、')
    const actionable = serverList.length > 0
    const desc = [
      label,
      serverList.join(', '),
      unavailableText ? `不可用：${unavailableText}` : '',
    ].filter(Boolean).join(' · ')
    items.push({
      kind: 'group',
      target: alias,
      name: `mcp ${alias}`,
      label: label ? `/mcp ${alias} · ${label}` : `/mcp ${alias}`,
      section: 'MCP 工具',
      description: desc,
      ...(actionable
        ? { insertText: `/mcp ${alias} ` }
        : { insertText: '', disabled: true, selectable: false }),
      ...(unavailableList.length > 0 ? { unavailableMembers: unavailableList } : {}),
      searchText: [
        alias,
        label,
        serverList.join(' '),
        unavailableList.map((member) => `${member.serverName} ${formatMcpUnavailableReason(member.reason)}`).join(' '),
      ].join(' '),
    })
  }

  items.push({
    kind: 'drop',
    target: 'drop',
    name: 'mcp drop',
    label: '/mcp drop · 撤销激活',
    section: 'MCP 工具',
    description: '清空当前会话全部 MCP 激活（可接服务名）',
    insertText: '/mcp drop ',
    searchText: 'drop 撤销 清空 关闭 停用',
  })

  for (const server of servers) {
    if (server?.enabled === false) continue
    const serverName = String(server?.serverName ?? '').trim()
    if (!serverName) continue
    const displayName = String(server?.name ?? '').trim()
    const statusText = formatMcpStatusText(server)
    const connectionState = String(server?.connectionState ?? '').trim()
    const stateLabel = connectionState ? formatMcpConnectionState(connectionState) : ''
    const injectionIssue = String(server?.sessionInjectionIssue ?? '').trim()
    const toolNames = Array.isArray(server?.tools)
      ? server.tools.map((t) => `${t?.toolName ?? ''} ${t?.publicName ?? ''}`).join(' ')
      : ''
    const descParts = [statusText]
    if (stateLabel) descParts.push(`连接：${stateLabel}`)
    if (injectionIssue) descParts.push(injectionIssue)
    if (displayName && displayName.toLowerCase() !== serverName.toLowerCase()) {
      descParts.push(displayName)
    }
    items.push({
      kind: 'server',
      target: serverName,
      server,
      name: `mcp ${serverName}`,
      label: `/mcp ${serverName}`,
      section: 'MCP 工具',
      description: descParts.join(' · '),
      insertText: `/mcp ${serverName} `,
      searchText: `${serverName} ${displayName} ${statusText} ${stateLabel} ${injectionIssue} ${toolNames}`,
    })
  }

  for (const raw of disabledServers) {
    const entry = normalizeDisabledServer(raw)
    if (!entry || visibleEnabledServers.has(entry.serverName)) continue
    const { serverName, name } = entry
    items.push({
      kind: 'disabled-server',
      target: serverName,
      serverName,
      server: { serverName, name, enabled: false, disabled: true },
      name: `mcp ${serverName}`,
      label: `/mcp ${serverName}`,
      section: 'MCP 工具',
      description: name && name.toLowerCase() !== serverName.toLowerCase()
        ? `已停用 · 不可启用 · ${name}`
        : '已停用 · 不可启用',
      insertText: '',
      disabled: true,
      selectable: false,
      searchText: `${serverName} ${name} 已停用 停用 disabled`,
    })
  }

  return items
}

/**
 * Filter MCP slash candidates by Chinese, English, or pinyin query.
 * Understands `/mcp`, `/mcp:tmdb`, `/mcp@影视`, `/ys`, `/影视`, `/tmdb`, `/drop`.
 */
export function filterMcpCandidates(candidates, rawQuery = '') {
  const list = Array.isArray(candidates) ? candidates : []
  const raw = String(rawQuery ?? '').trim().toLowerCase()
  if (raw === '') return list

  // Typing `/m`, `/mc`, `/mcp` matches the whole MCP group.
  if ('mcp'.startsWith(raw)) return list

  const q = raw.startsWith('mcp') ? raw.replace(/^mcp[\s:/-]*/u, '').trim() : raw
  if (q === '') return list

  const scored = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    const targetLower = String(item.target ?? '').toLowerCase()
    const searchLower = String(item.searchText ?? '').toLowerCase()
    const py = mcpPinyinText(item.searchText ?? item.target ?? '')

    let rank = 4
    if (targetLower.startsWith(q) || targetLower.replace(/^@/, '').startsWith(q)) rank = 0
    else if (targetLower.includes(q)) rank = 1
    else if (searchLower.includes(q)) rank = 2
    else if (py.includes(q)) rank = 3

    if (rank < 4) scored.push({ item, rank, index: i })
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return scored.map((entry) => entry.item)
}

/**
 * Register the `/mcp` slash source into `ctx.inputTriggers`.
 * Strictly isolated via `try/catch` so duplicate registrations or unsupported
 * kernel shapes never break plugin boot.
 *
 * @returns disposer function
 */
export function installMcpSlashSource(inputTriggers) {
  if (inputTriggers === null || inputTriggers === undefined || typeof inputTriggers.registerSource !== 'function') {
    return () => {}
  }

  const source = {
    trigger: '/',
    name: 'mcp',
    order: 1,
    async candidates(projection, options = {}) {
      try {
        const sessionId = projection?.sessionId
        const catalog = await fetchMcpSlashCatalog(sessionId, { signal: options?.signal })
        if (!catalog.ok) return []
        const all = buildMcpSlashCandidates(catalog)
        return filterMcpCandidates(all, options?.query ?? '')
      } catch {
        return []
      }
    },
    onPick({ candidate } = {}) {
      if (candidate?.disabled === true || candidate?.selectable === false) {
        return { text: '' }
      }
      const text = typeof candidate?.insertText === 'string' && candidate.insertText !== ''
        ? candidate.insertText
        : '/mcp '
      return { text }
    },
  }

  try {
    const dispose = inputTriggers.registerSource(source)
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    console.warn('[dsh-skill-picker] /mcp slash source registration skipped:', error)
    return () => {}
  }
}

const SSE_RELOAD_EVENT_TYPES = new Set(['connections', 'catalog', 'scope', 'tools', 'status', 'governance'])

/**
 * Call `POST /mcp-connector/api` using the plugin's `{ method, params }` contract.
 */
export async function callMcpConnectorApi(method, params = {}, { signal } = {}) {
  const m = String(method ?? '').trim()
  if (m === '') return { ok: false, error: '缺少 MCP API method' }
  try {
    const res = await fetch('/mcp-connector/api', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-dsh-skill-picker': '1',
      },
      body: JSON.stringify({ method: m, params: params ?? {} }),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        status: res.status,
        error: String(data?.message ?? data?.error ?? `MCP 操作失败（HTTP ${res.status}）`),
        data,
      }
    }
    return {
      ...data,
      ok: true,
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { ok: false, aborted: true, error: '已取消' }
    }
    return { ok: false, error: String(error?.message ?? error ?? 'MCP API 请求失败') }
  }
}

/**
 * Switch a server's injection mode (`always` | `session`) via `POST /mcp-connector/api`.
 */
export async function setMcpInjectionMode({ connectionKey, mode, signal } = {}) {
  const key = String(connectionKey ?? '').trim()
  if (key === '') return { ok: false, error: '缺少连接标识 connectionKey' }
  if (mode !== 'always' && mode !== 'session') {
    return { ok: false, error: `不支持的注入模式：${String(mode)}` }
  }
  const res = await callMcpConnectorApi('setInjectionMode', { key, mode }, { signal })
  if (res.ok) invalidateMcpCatalogCache()
  return res
}

/**
 * Compute a multi-project-safe scope transition (`copy` vs `move`) for `McpTab`.
 * Never silently wipes other project bindings when `server.scope.projects`
 * contains other workspaces: preserves them via `mode: 'copy'` unless the
 * user explicitly confirmed overwriting via `confirmOverwrite`.
 */
export async function planMcpScopeChange({
  currentScope,
  targetAction,
  workspaceId,
  confirmOverwrite,
} = {}) {
  const projects = Array.isArray(currentScope?.projects)
    ? [...new Set(currentScope.projects.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()))]
    : []
  const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : ''

  if (targetAction === 'project') {
    if (wsId === '') {
      return {
        ok: false,
        disabled: true,
        error: '当前会话无权威工作区 ID，不能绑定到当前项目',
      }
    }
    const otherProjects = projects.filter((p) => p !== wsId)
    let mode = 'move'
    if (otherProjects.length > 0) {
      if (projects.includes(wsId) && typeof confirmOverwrite === 'function') {
        const overwrite = await confirmOverwrite(otherProjects)
        mode = overwrite ? 'move' : 'copy'
      } else {
        mode = 'copy'
      }
    }
    return {
      ok: true,
      mode,
      targetScope: 'project',
      targetWorkspaceIds: [wsId],
      preservedProjects: mode === 'copy' ? otherProjects : [],
    }
  }

  if (targetAction === 'global') {
    const otherProjects = wsId !== '' ? projects.filter((p) => p !== wsId) : projects
    let mode = 'move'
    if (otherProjects.length > 0 || projects.length > 1) {
      if (typeof confirmOverwrite === 'function') {
        const overwrite = await confirmOverwrite(projects)
        mode = overwrite ? 'move' : 'copy'
      } else {
        mode = 'copy'
      }
    }
    return {
      ok: true,
      mode,
      targetScope: 'global',
      preservedProjects: mode === 'copy' ? projects : [],
    }
  }

  return { ok: false, error: `不支持的作用域目标：${String(targetAction)}` }
}

/**
 * Preview and apply a connection scope update via `previewConnectionScope` +
 * `applyConnectionScope`, preserving multi-project bindings.
 */
export async function applyMcpScopeChange({
  connectionKey,
  currentScope,
  targetAction,
  workspaceId,
  confirmOverwrite,
  signal,
} = {}) {
  const key = String(connectionKey ?? '').trim()
  if (key === '') return { ok: false, error: '缺少连接标识 connectionKey' }

  const plan = await planMcpScopeChange({
    currentScope,
    targetAction,
    workspaceId,
    confirmOverwrite,
  })
  if (!plan.ok) return plan

  const previewParams = {
    key,
    mode: plan.mode,
    targetScope: plan.targetScope,
    ...(plan.targetWorkspaceIds ? { targetWorkspaceIds: plan.targetWorkspaceIds } : {}),
  }
  const preview = await callMcpConnectorApi('previewConnectionScope', previewParams, { signal })
  if (!preview.ok) return preview
  if (preview.detail?.canApply === false) {
    return { ok: false, error: preview.message || '检测到作用域冲突，无法应用', preview }
  }
  if (preview.detail?.changed === false) {
    return {
      ok: true,
      changed: false,
      message: preview.message || '连接作用域没有变化',
      plan,
    }
  }

  const applyParams = {
    ...previewParams,
    expectedRevision: preview.detail?.baseRevision,
  }
  const applied = await callMcpConnectorApi('applyConnectionScope', applyParams, { signal })
  if (applied.ok) invalidateMcpCatalogCache()
  return {
    ...applied,
    plan,
  }
}

/**
 * Toggle single-tool always-on override (`setToolAlways`) when supported by the host.
 */
export async function setMcpToolAlways({ connectionKey, publicName, always, signal } = {}) {
  const key = String(connectionKey ?? '').trim()
  const tool = String(publicName ?? '').trim()
  if (key === '' || tool === '') return { ok: false, error: '缺少连接或工具标识' }
  const res = await callMcpConnectorApi(
    'setToolAlways',
    { key, connectionKey: key, publicName: tool, always: Boolean(always) },
    { signal },
  )
  if (res.ok) invalidateMcpCatalogCache()
  return res
}

/**
 * Compute disabled states & labels for server-level action buttons in `McpTab`.
 * Exported so unit tests can directly verify `workspaceId === null` disabled state.
 */
export function getMcpServerActionState(server, workspaceId) {
  const isAlways = server?.injectionMode === 'always'
  const wsId = typeof workspaceId === 'string' && workspaceId.trim() !== '' ? workspaceId.trim() : null
  const scope = server?.scope && typeof server.scope === 'object' ? server.scope : null
  const projects = Array.isArray(scope?.projects)
    ? scope.projects.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.trim())
    : []
  const isGlobal = scope ? scope.global === true : true
  const isGlobalOnly = isGlobal && projects.length === 0
  const isBoundOnlyToCurrent = wsId !== null && !isGlobal && projects.length === 1 && projects[0] === wsId
  const otherProjects = wsId !== null ? projects.filter((p) => p !== wsId) : projects
  const alreadyIncludesCurrent = wsId !== null && projects.includes(wsId)
  const bindProjectDisabled = wsId === null || isBoundOnlyToCurrent || (alreadyIncludesCurrent && !isGlobal && otherProjects.length === 0)
  const bindProjectTitle = wsId === null
    ? '当前会话未绑定注册工作区，无法绑定到当前项目'
    : otherProjects.length > 0
      ? '追加当前项目绑定（保留其他项目绑定）'
      : isBoundOnlyToCurrent
        ? '已绑定当前项目'
        : '绑定到当前项目'
  const scopeLabel = String(scope?.label ?? '').trim() || (isGlobal ? '全局' : '项目')
  return {
    isAlways,
    wsId,
    scopeLabel,
    projects,
    otherProjects,
    isGlobalOnly,
    bindProjectDisabled,
    bindProjectTitle,
    setGlobalDisabled: isGlobalOnly,
  }
}

/**
 * Subscribe to `EventSource('/mcp-connector/events')` ONLY while active/open
 * and `!document.hidden`. Strictly calls `es.close()` on dispose or page hide,
 * and uses exponential backoff on connection error so it never saturates the
 * host's 16-client `StatusEventHub` cap.
 */
export function createMcpStatusSubscription({
  url = '/mcp-connector/events',
  sessionId = '',
  active = true,
  EventSourceImpl = globalThis.EventSource,
  doc = globalThis.document,
  onReload,
  onStatus,
  debounceMs = 180,
  baseBackoffMs = 1000,
  maxBackoffMs = 30000,
  maxRetries = 8,
  reloadOnVisible = true,
} = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const retryLimit = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 8
  let disposed = false
  let es = null
  let retryCount = 0
  let reconnectTimer
  let debounceTimer
  let retriesExhausted = false
  let hiddenSinceLastVisible = false
  let readySequence = null
  let lastEventSequence = null

  const clearTimers = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  const closeCurrent = () => {
    if (es) {
      try {
        es.close?.()
      } catch {
        // ignore
      }
      es = null
    }
  }

  const scheduleReload = () => {
    if (disposed || doc?.hidden === true) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      if (!disposed && doc?.hidden !== true) {
        onReload?.()
      }
    }, debounceMs)
  }

  const connect = () => {
    if (disposed || !active || sid === '' || doc?.hidden === true) return
    if (typeof EventSourceImpl !== 'function') return
    if (es) return

    const instance = new EventSourceImpl(url)
    es = instance

    const onOpen = () => {
      retryCount = 0
    }
    const parseEventPayload = (event) => {
      try {
        const parsed = JSON.parse(event?.data ?? '')
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }
    const readEventSequence = (payload) => {
      const raw = payload?.sequence
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
      if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw)
        return Number.isFinite(parsed) ? parsed : null
      }
      return null
    }
    const handleReadyEvent = (event) => {
      if (disposed || doc?.hidden === true) return
      const payload = parseEventPayload(event)
      const sequence = readEventSequence(payload)
      // The stream's initial `ready` announces the hub's current sequence.
      // Any status event at or below that baseline describes state we already
      // fetched with the initial catalog load, so it must not re-trigger it.
      readySequence = sequence
      lastEventSequence = null
    }
    const handleStatusEvent = (event) => {
      if (disposed || doc?.hidden === true) return
      const payload = parseEventPayload(event)
      if (!payload) return
      const sequence = readEventSequence(payload)
      if (sequence !== null) {
        if (readySequence !== null && sequence <= readySequence) return
        if (lastEventSequence !== null && sequence <= lastEventSequence) return
      }
      const eventType = String(payload?.type ?? '')
      if (SSE_RELOAD_EVENT_TYPES.has(eventType)) {
        if (sequence !== null) lastEventSequence = sequence
        try {
          onStatus?.(eventType, payload)
        } catch {
          // observer hooks must never break the stream
        }
        scheduleReload()
      }
    }
    const onError = () => {
      if (es === instance) {
        closeCurrent()
      } else {
        try {
          instance.close?.()
        } catch {
          // ignore
        }
      }
      if (disposed || !active || doc?.hidden === true) return
      // A host that keeps answering 503 must not pin this tab in an endless
      // reconnect loop: stop after maxRetries and wait for page/visibility or
      // an explicit reload to try again.
      if (retryCount >= retryLimit) {
        retriesExhausted = true
        return
      }
      const delay = Math.min(maxBackoffMs, baseBackoffMs * (2 ** retryCount))
      retryCount += 1
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        connect()
      }, delay)
    }

    if (typeof instance.addEventListener === 'function') {
      instance.addEventListener('open', onOpen)
      instance.addEventListener('ready', handleReadyEvent)
      instance.addEventListener('status', handleStatusEvent)
      instance.addEventListener('error', onError)
    } else {
      // Fallback branch (older/dummy EventSource implementations): named events
      // are delivered through the on<name> properties, so onstatus MUST be
      // bound or every status event is silently dropped.
      instance.onopen = onOpen
      instance.onready = handleReadyEvent
      instance.onstatus = handleStatusEvent
      instance.onerror = onError
    }
  }

  const onVisibilityChange = () => {
    if (disposed) return
    if (doc?.hidden === true) {
      hiddenSinceLastVisible = true
      clearTimers()
      closeCurrent()
    } else if (active && sid !== '') {
      // The stream was closed while hidden, so any status change in that window
      // was never delivered: pull the lost state once, then reconnect.
      const missedWhileHidden = hiddenSinceLastVisible
      hiddenSinceLastVisible = false
      retryCount = 0
      retriesExhausted = false
      if (missedWhileHidden && reloadOnVisible) scheduleReload()
      connect()
    }
  }

  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange)
  }

  connect()

  return {
    isConnected: () => es !== null,
    getRetryCount: () => retryCount,
    isRetriesExhausted: () => retriesExhausted,
    dispose() {
      if (disposed) return
      disposed = true
      clearTimers()
      closeCurrent()
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange)
      }
    },
  }
}
