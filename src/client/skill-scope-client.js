/**
 * Client-side helpers for session-scoped skill loading (fail-closed) and
 * explicit cross-project skill borrowing (`dsh-skill-scope`).
 *
 * Kept pure/React-free so both the browser bundle and `node --test` can
 * exercise fail-closed loading, race guards, and ambiguity checks directly.
 *
 * @module dsh-skill-picker/client/skill-scope-client
 */

/** Normalize a sessionId prop into a non-empty string or `undefined`. */
export function normalizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return undefined
  const trimmed = sessionId.trim()
  return trimmed === '' ? undefined : trimmed
}

let lastActiveSessionId = undefined
let lastActiveLocationKey = ''

function readLocationKey() {
  try {
    const loc = globalThis.location
    if (!loc) return ''
    return `${String(loc.pathname ?? '')}|${String(loc.search ?? '')}|${String(loc.hash ?? '')}`
  } catch {
    return ''
  }
}

/**
 * Session id embedded in `location.search` / `location.hash`, if any.
 */
export function readSessionIdFromLocation() {
  try {
    const loc = globalThis.location
    if (!loc) return undefined
    const sources = [String(loc.search ?? ''), String(loc.hash ?? '')]
    for (const raw of sources) {
      if (raw === '') continue
      const queryPart = raw.includes('?') ? raw.slice(raw.indexOf('?')) : raw
      try {
        const params = new URLSearchParams(queryPart.replace(/^#/, ''))
        for (const key of ['sessionId', 'session', 'sid', 'session_id']) {
          const sid = normalizeSessionId(params.get(key) ?? undefined)
          if (sid !== undefined) return sid
        }
      } catch {
        /* not a query string */
      }
      const pathMatch = /(?:sessions?|conversations?)[/\\:]([A-Za-z0-9._:-]+)/.exec(raw)
      if (pathMatch) {
        const sid = normalizeSessionId(pathMatch[1])
        if (sid !== undefined) return sid
      }
    }
  } catch {
    /* best-effort: an unparseable URL simply yields no session id */
  }
  return undefined
}

/**
 * Resolve the current session id on demand at borrow / revoke time.
 * Discards stale memory immediately whenever `location` changed since the last publish.
 */
export function getActiveSessionId() {
  const locKey = readLocationKey()
  const fromUrl = readSessionIdFromLocation()
  if (locKey !== lastActiveLocationKey) {
    lastActiveLocationKey = locKey
    lastActiveSessionId = fromUrl
    return fromUrl
  }
  return lastActiveSessionId ?? fromUrl
}

/**
 * Record the live session id observed by composer / slash matchers.
 * Explicit empty candidates clear stale memory (`ignoreEmpty: true` prevents legacy
 * matchers without a sessionId argument from clearing composer state).
 */
export function rememberActiveSessionId(candidate, opts = {}) {
  const locKey = readLocationKey()
  const sid = normalizeSessionId(candidate)
  if (sid !== undefined) {
    lastActiveSessionId = sid
    lastActiveLocationKey = locKey
    return sid
  }
  if (opts?.ignoreEmpty === true) {
    return getActiveSessionId()
  }
  lastActiveLocationKey = locKey
  lastActiveSessionId = readSessionIdFromLocation()
  return lastActiveSessionId
}

/** Normalize a filesystem path or workspace identifier for identity comparison. */
function normalizeIdentityPath(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//')
  let normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (isUnc && !normalized.startsWith('//')) normalized = `/${normalized}`
  if (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1)
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

const sessionWorkspaceIdCache = new Map()

/** Test seam: clear cached `sessionId -> workspaceId` lookups. */
export function clearSessionWorkspaceCache() {
  sessionWorkspaceIdCache.clear()
}

/**
 * Resolve the authoritative `workspaceId` for `sessionId` via
 * `GET /dsh-skill-scope/session?sessionId=<id>` and cache it in memory.
 * Gracefully degrades (`unavailable: true`) when `dsh-skill-scope` is not
 * mounted (`404` non-JSON / `405` / `501`).
 */
export async function fetchSessionWorkspaceId({ sessionId, force = false, signal } = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return { ok: false, unavailable: false, sessionId: undefined, workspaceId: undefined }
  }
  if (!force && sessionWorkspaceIdCache.has(sid)) {
    return {
      ok: true,
      cached: true,
      unavailable: false,
      sessionId: sid,
      workspaceId: sessionWorkspaceIdCache.get(sid),
    }
  }
  try {
    const res = await fetch(`/dsh-skill-scope/session?sessionId=${encodeURIComponent(sid)}`, {
      headers: { accept: 'application/json' },
      signal,
    })
    const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
    const data = await res.json().catch(() => null)

    if (res.status === 405 || res.status === 501) {
      return { ok: false, unavailable: true, sessionId: sid, workspaceId: undefined }
    }
    if (res.status === 404) {
      const code = String(data?.code ?? '').toUpperCase()
      if (data === null || typeof data !== 'object' || code === '' || code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
        return { ok: false, unavailable: true, sessionId: sid, workspaceId: undefined }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        error: String(data?.error ?? data?.message ?? 'HTTP 404'),
      }
    }
    if (!res.ok) {
      if (data === null && contentType.includes('text/html')) {
        return { ok: false, unavailable: true, sessionId: sid, workspaceId: undefined }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        error: String(data?.error ?? data?.message ?? `HTTP ${res.status}`),
      }
    }
    if (data === null || typeof data !== 'object') {
      return { ok: false, unavailable: true, sessionId: sid, workspaceId: undefined }
    }
    if (data.ok !== true) {
      const code = String(data.code ?? '').toUpperCase()
      if (code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
        return { ok: false, unavailable: true, sessionId: sid, workspaceId: undefined }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        error: String(data.error ?? data.message ?? '会话作用域查询失败'),
      }
    }

    const returnedSid = normalizeSessionId(data.sessionId)
    if (returnedSid !== undefined && returnedSid !== sid) {
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        error: '会话标识不匹配，已丢弃过期响应',
      }
    }

    const rawWsId = typeof data.workspaceId === 'string' && data.workspaceId.trim() !== ''
      ? data.workspaceId.trim()
      : (typeof data.workspace?.id === 'string' && data.workspace.id.trim() !== '' ? data.workspace.id.trim() : undefined)
    if (rawWsId === undefined) {
      return { ok: false, unavailable: false, sessionId: sid, workspaceId: undefined }
    }
    sessionWorkspaceIdCache.set(sid, rawWsId)
    return {
      ok: true,
      unavailable: false,
      sessionId: sid,
      workspaceId: rawWsId,
      cwd: typeof data.cwd === 'string' ? data.cwd : undefined,
      projectName: typeof data.projectName === 'string' ? data.projectName : undefined,
    }
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, sessionId: sid, workspaceId: undefined }
    }
    return {
      ok: false,
      unavailable: false,
      sessionId: sid,
      workspaceId: undefined,
      error: String(cause?.message ?? cause ?? '请求失败'),
    }
  }
}

/**
 * Filter active skills against `disabledSkills` by `stableSkillId` or normalized
 * `path`, never hiding a winning same-named active skill (e.g. project/bundled/
 * session-granted) solely because another skill with the same bare name is disabled.
 */
export function filterActiveSkills(skills, disabledSkills) {
  const list = Array.isArray(skills) ? skills : []
  const disabled = Array.isArray(disabledSkills) ? disabledSkills : []
  if (disabled.length === 0) return list

  const disabledIds = new Set()
  const disabledPaths = new Set()
  const disabledNoLocatorNames = new Set()

  for (const d of disabled) {
    const id = typeof d?.stableSkillId === 'string' ? d.stableSkillId.trim() : ''
    const p = normalizeIdentityPath(d?.path)
    if (id !== '') disabledIds.add(id)
    if (p !== '') disabledPaths.add(p)
    if (id === '' && p === '' && typeof d?.name === 'string' && d.name !== '') {
      disabledNoLocatorNames.add(d.name)
    }
  }

  return list.filter((skill) => {
    const id = typeof skill?.stableSkillId === 'string' ? skill.stableSkillId.trim() : ''
    if (id !== '' && disabledIds.has(id)) return false
    const p = normalizeIdentityPath(skill?.path)
    if (p !== '') return !disabledPaths.has(p)
    if (skill?.sessionGranted === true) return true
    if (disabledNoLocatorNames.size > 0 && typeof skill?.name === 'string') {
      return !disabledNoLocatorNames.has(skill.name)
    }
    return true
  })
}

/**
 * Load the active session's skill catalog exclusively through the host's
 * session-scoped RPC (`listSkills`).
 *
 * Fail-closed by design:
 * - Missing `sessionId` -> error, never scans `/dsh-skill-picker/skills`.
 * - Missing/non-function `listSkills` -> error, never scans disk.
 * - `listSkills(sessionId)` throws -> error, never falls back to host scan.
 */
export async function loadSessionSkills({ sessionId, listSkills } = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return {
      ok: false,
      sessionId: undefined,
      skills: undefined,
      source: undefined,
      error: '无法取得当前会话技能列表（缺少当前会话 ID）',
    }
  }
  if (typeof listSkills !== 'function') {
    return {
      ok: false,
      sessionId: sid,
      skills: undefined,
      source: undefined,
      error: '无法取得当前会话技能列表（官方技能接口不可用）',
    }
  }
  try {
    const listed = await listSkills(sid)
    return {
      ok: true,
      sessionId: sid,
      skills: Array.isArray(listed) ? listed : [],
      source: 'official',
      error: undefined,
    }
  } catch (cause) {
    const reason = String(cause?.message ?? cause ?? '').trim() || '请求失败'
    return {
      ok: false,
      sessionId: sid,
      skills: undefined,
      source: undefined,
      error: `无法取得当前会话技能列表（${reason}）`,
    }
  }
}

/**
 * Normalize one borrowable cross-project skill item returned by
 * `GET /dsh-skill-scope/borrowable`.
 */
function normalizeBorrowableItem(raw) {
  const name = String(raw?.name ?? raw?.skillName ?? '').trim()
  const projectName = String(raw?.projectName ?? raw?.project ?? raw?.workspaceName ?? raw?.scopeLabel ?? '').trim()
  const stableSkillId = String(raw?.stableSkillId ?? raw?.id ?? '').trim()
  const status = String(raw?.status ?? '').trim()
  const grantScope = typeof raw?.grantScope === 'string' && raw.grantScope.trim() !== ''
    ? raw.grantScope.trim()
    : undefined
  const source = typeof raw?.source === 'string' && raw.source.trim() !== ''
    ? raw.source.trim()
    : undefined
  const granted = Boolean(
    raw?.granted
    ?? raw?.alreadyGranted
    ?? raw?.sessionGranted
    ?? raw?.isGranted
    ?? (status === 'session_granted' || status === 'turn_granted'),
  )
  const alreadyVisible = raw?.alreadyVisible === true
  const ratingTier = typeof raw?.ratingTier === 'string' && raw.ratingTier.trim() !== ''
    ? raw.ratingTier.trim()
    : undefined
  const ratingScore = Number.isFinite(raw?.ratingScore) ? raw.ratingScore : undefined
  const usageStatus = typeof raw?.usageStatus === 'string' && raw.usageStatus.trim() !== ''
    ? raw.usageStatus.trim()
    : undefined
  const oneLiner = typeof raw?.oneLiner === 'string' && raw.oneLiner.trim() !== ''
    ? raw.oneLiner.trim()
    : undefined
  const categoryZh = typeof raw?.categoryZh === 'string' && raw.categoryZh.trim() !== ''
    ? raw.categoryZh.trim()
    : undefined
  return {
    stableSkillId,
    name,
    projectName,
    description: String(raw?.description ?? ''),
    granted,
    alreadyGranted: granted,
    alreadyVisible,
    ambiguous: raw?.ambiguous === true,
    ...(grantScope !== undefined ? { grantScope } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(ratingTier !== undefined ? { ratingTier } : {}),
    ...(ratingScore !== undefined ? { ratingScore } : {}),
    ...(usageStatus !== undefined ? { usageStatus } : {}),
    ...(oneLiner !== undefined ? { oneLiner } : {}),
    ...(categoryZh !== undefined ? { categoryZh } : {}),
    displayLabel: projectName && name ? `${projectName}/${name}` : (name || stableSkillId),
    raw,
  }
}

/**
 * Query borrowable cross-project skills on explicit user open/search.
 * Never falls back to `/dsh-skill-picker/skills`.
 */
export async function fetchBorrowableSkills({ sessionId, query = '', refresh = false, signal } = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return {
      ok: false,
      unavailable: false,
      sessionId: undefined,
      items: [],
      error: '无法取得当前会话（缺少当前会话 ID）',
    }
  }

  const q = String(query ?? '').trim()
  try {
    const qs = `?sessionId=${encodeURIComponent(sid)}&query=${encodeURIComponent(q)}${refresh ? '&refresh=1' : ''}`
    const res = await fetch(`/dsh-skill-scope/borrowable${qs}`, {
      headers: { accept: 'application/json' },
      signal,
    })

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return {
        ok: false,
        unavailable: true,
        sessionId: sid,
        items: [],
        error: '宿主管控服务未启用',
      }
    }

    const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      if (data === null && contentType.includes('text/html')) {
        return { ok: false, unavailable: true, sessionId: sid, items: [], error: '宿主管控服务未启用' }
      }
      const errMsg = String(data?.error ?? data?.message ?? `HTTP ${res.status}`)
      return { ok: false, unavailable: false, sessionId: sid, items: [], error: errMsg }
    }

    if (data === null || typeof data !== 'object') {
      return { ok: false, unavailable: true, sessionId: sid, items: [], error: '宿主管控服务未启用' }
    }
    if (data.ok !== true) {
      const code = String(data.code ?? '').toUpperCase()
      if (code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
        return { ok: false, unavailable: true, sessionId: sid, items: [], error: '宿主管控服务未启用' }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        items: [],
        error: String(data.error ?? data.message ?? '跨项目技能查询失败'),
      }
    }

    const returnedSid = normalizeSessionId(data.sessionId)
    if (returnedSid !== undefined && returnedSid !== sid) {
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        items: [],
        error: '会话标识不匹配，已丢弃过期响应',
      }
    }

    const rawList = Array.isArray(data.candidates)
      ? data.candidates
      : Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.skills)
          ? data.skills
          : Array.isArray(data.borrowable)
            ? data.borrowable
            : []

    const normalized = rawList.map(normalizeBorrowableItem).filter((item) => item.name !== '' || item.stableSkillId !== '')
    const idCounts = new Map()
    const nameCounts = new Map()
    for (const item of normalized) {
      if (item.stableSkillId) idCounts.set(item.stableSkillId, (idCounts.get(item.stableSkillId) ?? 0) + 1)
      if (item.name) nameCounts.set(item.name.toLowerCase(), (nameCounts.get(item.name.toLowerCase()) ?? 0) + 1)
    }
    const items = normalized.map((item) => ({
      ...item,
      duplicateId: item.stableSkillId !== '' && (idCounts.get(item.stableSkillId) ?? 0) > 1,
      duplicateName: item.name !== '' && (nameCounts.get(item.name.toLowerCase()) ?? 0) > 1,
    }))

    return {
      ok: true,
      unavailable: false,
      sessionId: sid,
      items,
      totalCount: Number.isFinite(data.totalCount) ? data.totalCount : items.length,
      truncated: data.truncated === true,
      error: undefined,
    }
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, sessionId: sid, items: [], error: '已取消' }
    }
    return {
      ok: false,
      unavailable: false,
      sessionId: sid,
      items: [],
      error: String(cause?.message ?? cause ?? '请求失败'),
    }
  }
}

/**
 * Resolve and validate the exact unique target before authorizing a cross-project
 * skill in the current session. Ambiguous, duplicate-ID, or unselected multi-match
 * cases are rejected without calling the host grant route.
 */
export function resolveBorrowableSelection(items, selectedStableSkillId) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) {
    return { ok: false, ambiguous: false, error: '没有可授权的跨项目技能' }
  }
  const selectedId = String(selectedStableSkillId ?? '').trim()
  if (selectedId === '') {
    return {
      ok: false,
      ambiguous: true,
      error: list.length > 1
        ? `匹配到 ${list.length} 个跨项目技能，请先点选确切的「项目名/技能名」`
        : '请先点选确切的跨项目技能后再授权',
    }
  }

  const matched = list.filter((item) => item.stableSkillId === selectedId)
  if (matched.length === 0) {
    return { ok: false, ambiguous: true, error: '所选跨项目技能不在当前结果中，请重新选择确切项' }
  }
  if (matched.length > 1 || matched[0].duplicateId) {
    return { ok: false, ambiguous: true, error: '存在重名或重复标识项，请使用「项目名/技能名」精确定位后重试' }
  }
  const target = matched[0]
  if (target.ambiguous || target.stableSkillId === '') {
    return { ok: false, ambiguous: true, error: '当前匹配存在歧义，请选择确切的「项目名/技能名」' }
  }
  return { ok: true, ambiguous: false, item: target }
}

async function executeSkillGrant({
  sessionId,
  stableSkillId,
  resolvedItem,
  grantScope,
  explicitUserAction = true,
  actor,
  actionSource,
  signal,
} = {}) {
  const normalizedScope = typeof grantScope === 'string' ? grantScope.trim() : ''
  if (normalizedScope !== '' && normalizedScope !== 'turn' && normalizedScope !== 'session') {
    return { ok: false, error: `不支持的授权范围：${normalizedScope}` }
  }
  const payload = {
    sessionId,
    stableSkillId,
    explicitUserAction: explicitUserAction !== false,
    ...(normalizedScope !== '' ? { grantScope: normalizedScope } : {}),
    ...(typeof actor === 'string' && actor.trim() !== '' ? { actor: actor.trim() } : {}),
    ...(typeof actionSource === 'string' && actionSource.trim() !== '' ? { actionSource: actionSource.trim() } : {}),
  }
  try {
    const res = await fetch('/dsh-skill-scope/grant', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { ok: false, unavailable: true, error: '宿主管控服务未启用' }
    }
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        ambiguous: data?.code === 'AMBIGUOUS' || data?.ambiguous === true,
        error: String(data?.error ?? data?.message ?? `授权失败（HTTP ${res.status}）`),
      }
    }
    return {
      ok: true,
      sessionId,
      stableSkillId,
      ...(resolvedItem !== undefined ? { item: resolvedItem } : {}),
      ...(normalizedScope !== '' ? { grantScope: normalizedScope } : {}),
      nextRequestEffective: true,
      data,
    }
  } catch (cause) {
    return { ok: false, error: String(cause?.message ?? cause ?? '授权请求失败') }
  }
}

/**
 * Grant one cross-project skill by `stableSkillId` for the active session or current turn.
 * Calls `POST /dsh-skill-scope/grant` with optional `grantScope` (`'turn' | 'session'`).
 */
export async function grantSessionSkill({
  sessionId,
  stableSkillId,
  items,
  grantScope,
  explicitUserAction = true,
  actor,
  actionSource,
  signal,
} = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return { ok: false, error: '无法取得当前会话（缺少当前会话 ID）' }
  }
  let skillId = String(stableSkillId ?? '').trim()
  let resolvedItem
  if (Array.isArray(items)) {
    const resolution = resolveBorrowableSelection(items, skillId)
    if (!resolution.ok) {
      return { ok: false, ambiguous: resolution.ambiguous, error: resolution.error }
    }
    resolvedItem = resolution.item
    skillId = resolvedItem.stableSkillId
  } else if (skillId === '') {
    return { ok: false, ambiguous: true, error: '缺少技能稳定标识，无法授权' }
  }
  return executeSkillGrant({
    sessionId: sid,
    stableSkillId: skillId,
    resolvedItem,
    grantScope,
    explicitUserAction,
    actor,
    actionSource,
    signal,
  })
}

/**
 * Grant one unique cross-project skill to the active session or current turn.
 * Calls `POST /dsh-skill-scope/grant` with `{ sessionId, stableSkillId, explicitUserAction: true }`.
 */
export async function grantBorrowableSkill({
  sessionId,
  items,
  stableSkillId,
  grantScope,
  explicitUserAction = true,
  actor,
  actionSource,
  signal,
} = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return { ok: false, error: '无法取得当前会话（缺少当前会话 ID）' }
  }
  const resolution = resolveBorrowableSelection(items, stableSkillId)
  if (!resolution.ok) {
    return { ok: false, ambiguous: resolution.ambiguous, error: resolution.error }
  }
  return executeSkillGrant({
    sessionId: sid,
    stableSkillId: resolution.item.stableSkillId,
    resolvedItem: resolution.item,
    grantScope,
    explicitUserAction,
    actor,
    actionSource,
    signal,
  })
}

/**
 * Revoke one session-granted cross-project skill.
 * Calls `POST /dsh-skill-scope/revoke` with `{ sessionId, stableSkillId }`.
 */
export async function revokeBorrowableSkill({ sessionId, stableSkillId, signal } = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return { ok: false, error: '无法取得当前会话（缺少当前会话 ID）' }
  }
  const skillId = String(stableSkillId ?? '').trim()
  if (skillId === '') {
    return { ok: false, error: '缺少技能稳定标识，无法移除授权' }
  }
  try {
    const res = await fetch('/dsh-skill-scope/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        stableSkillId: skillId,
      }),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { ok: false, unavailable: true, error: '宿主管控服务未启用' }
    }
    if (!res.ok || data?.ok !== true) {
      return { ok: false, error: String(data?.error ?? data?.message ?? `移除授权失败（HTTP ${res.status}）`) }
    }
    return {
      ok: true,
      sessionId: sid,
      stableSkillId: skillId,
      data,
    }
  } catch (cause) {
    return { ok: false, error: String(cause?.message ?? cause ?? '移除授权请求失败') }
  }
}

/**
 * Normalize one curated item inside a `@工作流包` bundle returned by
 * `GET /dsh-skill-scope/bundles`.
 */
function normalizeBundleItem(raw) {
  const stableSkillId = String(raw?.stableSkillId ?? raw?.id ?? '').trim()
  const name = String(raw?.name ?? raw?.skillName ?? '').trim()
  const projectName = String(raw?.projectName ?? raw?.project ?? '').trim()
  const alreadyVisible = raw?.alreadyVisible === true
  const alreadyGranted = raw?.alreadyGranted === true || raw?.granted === true
  const missing = raw?.missing === true
  const borrowable = !missing && raw?.borrowable !== false
  const grantScope = typeof raw?.grantScope === 'string' && raw.grantScope.trim() !== ''
    ? raw.grantScope.trim()
    : undefined
  const source = typeof raw?.source === 'string' && raw.source.trim() !== ''
    ? raw.source.trim()
    : undefined
  return {
    stableSkillId,
    name,
    projectName,
    description: String(raw?.description ?? ''),
    alreadyVisible,
    alreadyGranted,
    missing,
    borrowable,
    granted: alreadyGranted,
    ambiguous: false,
    duplicateId: false,
    ...(grantScope !== undefined ? { grantScope } : {}),
    ...(source !== undefined ? { source } : {}),
    displayLabel: projectName && name ? `${projectName}/${name}` : (name || stableSkillId),
    raw,
  }
}

/**
 * Fetch curated `@工作流包` templates and their live per-session status via
 * `GET /dsh-skill-scope/bundles?sessionId=<id>`.
 * Gracefully degrades (`unavailable: true`) on 404/405/501 so callers can hide
 * the bundle capsules silently when the host route is absent.
 */
export async function fetchSkillBundles({ sessionId, signal } = {}) {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) {
    return {
      ok: false,
      unavailable: false,
      sessionId: undefined,
      workspaceId: undefined,
      bundles: [],
      error: '无法取得当前会话（缺少当前会话 ID）',
    }
  }
  try {
    const res = await fetch(`/dsh-skill-scope/bundles?sessionId=${encodeURIComponent(sid)}`, {
      headers: { accept: 'application/json' },
      signal,
    })
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return {
        ok: false,
        unavailable: true,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: '宿主管控服务未启用',
      }
    }

    const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      if (data === null && contentType.includes('text/html')) {
        return {
          ok: false,
          unavailable: true,
          sessionId: sid,
          workspaceId: undefined,
          bundles: [],
          error: '宿主管控服务未启用',
        }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: String(data?.error ?? data?.message ?? `HTTP ${res.status}`),
      }
    }
    if (data === null || typeof data !== 'object') {
      return {
        ok: false,
        unavailable: true,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: '宿主管控服务未启用',
      }
    }
    if (data.ok !== true) {
      const code = String(data.code ?? '').toUpperCase()
      if (code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
        return {
          ok: false,
          unavailable: true,
          sessionId: sid,
          workspaceId: undefined,
          bundles: [],
          error: '宿主管控服务未启用',
        }
      }
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: String(data.error ?? data.message ?? '工作流包清单查询失败'),
      }
    }

    const returnedSid = normalizeSessionId(data.sessionId)
    if (returnedSid !== undefined && returnedSid !== sid) {
      return {
        ok: false,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: '会话标识不匹配，已丢弃过期响应',
      }
    }

    const rawBundles = Array.isArray(data.bundles) ? data.bundles : []
    const bundles = rawBundles
      .map((bundle) => {
        const id = String(bundle?.id ?? '').trim()
        const label = String(bundle?.label ?? id).trim()
        const items = (Array.isArray(bundle?.items) ? bundle.items : [])
          .map(normalizeBundleItem)
          .filter((item) => item.stableSkillId !== '' || item.name !== '')
        return {
          id,
          label,
          description: String(bundle?.description ?? ''),
          totalCount: Number.isFinite(bundle?.totalCount) ? bundle.totalCount : items.length,
          grantedCount: Number.isFinite(bundle?.grantedCount)
            ? bundle.grantedCount
            : items.filter((item) => item.alreadyGranted).length,
          visibleCount: Number.isFinite(bundle?.visibleCount)
            ? bundle.visibleCount
            : items.filter((item) => item.alreadyVisible).length,
          items,
        }
      })
      .filter((bundle) => bundle.id !== '' && bundle.label !== '')

    return {
      ok: true,
      unavailable: false,
      sessionId: sid,
      workspaceId: typeof data.workspaceId === 'string' ? data.workspaceId : undefined,
      bundles,
      error: undefined,
    }
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return {
        ok: false,
        aborted: true,
        unavailable: false,
        sessionId: sid,
        workspaceId: undefined,
        bundles: [],
        error: '已取消',
      }
    }
    return {
      ok: false,
      unavailable: false,
      sessionId: sid,
      workspaceId: undefined,
      bundles: [],
      error: String(cause?.message ?? cause ?? '请求失败'),
    }
  }
}

/**
 * Create a lightweight monotonic race guard keyed by `(seq, sessionId)` so
 * fast session switching discards any stale async responses.
 */
export function createSessionRaceGuard(initialSessionId) {
  let currentSessionId = normalizeSessionId(initialSessionId)
  let seq = 0

  return {
    setSession(nextSessionId) {
      currentSessionId = normalizeSessionId(nextSessionId)
      seq += 1
      return { seq, sessionId: currentSessionId }
    },
    begin(sessionId) {
      const targetSessionId = normalizeSessionId(sessionId)
      seq += 1
      return { seq, sessionId: targetSessionId }
    },
    isCurrent(ticket) {
      if (!ticket) return false
      return ticket.seq === seq && ticket.sessionId === currentSessionId
    },
    current() {
      return { seq, sessionId: currentSessionId }
    },
  }
}

const SCOPE_POLICY_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json',
  'x-dsh-skill-picker': '1',
}

async function parsePolicyApiResponse(res, fallbackError) {
  if (res.status === 405 || res.status === 501) {
    return { ok: false, unavailable: true, status: res.status, error: '宿主管控服务未启用' }
  }
  const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
  const data = await res.json().catch(() => null)
  if (res.status === 404) {
    const code = String(data?.code ?? '').toUpperCase()
    if (data === null || typeof data !== 'object' || code === '' || code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
      return { ok: false, unavailable: true, status: 404, error: '宿主管控服务未启用' }
    }
    return {
      ok: false,
      unavailable: false,
      status: 404,
      code,
      error: String(data?.error ?? data?.message ?? 'HTTP 404'),
    }
  }
  if (res.status === 409) {
    const code = String(data?.code ?? 'CONFLICT')
    return {
      ok: false,
      unavailable: false,
      status: 409,
      code,
      stableSkillId: typeof data?.stableSkillId === 'string' ? data.stableSkillId : undefined,
      filePath: typeof data?.filePath === 'string' ? data.filePath : undefined,
      canClearFileLock: data?.canClearFileLock === true,
      error: String(data?.error ?? data?.message ?? '技能策略存在文件锁定冲突'),
      data,
    }
  }
  if (!res.ok) {
    if (data === null && contentType.includes('text/html')) {
      return { ok: false, unavailable: true, status: res.status, error: '宿主管控服务未启用' }
    }
    return {
      ok: false,
      unavailable: false,
      status: res.status,
      code: typeof data?.code === 'string' ? data.code : undefined,
      error: String(data?.error ?? data?.message ?? `${fallbackError}（HTTP ${res.status}）`),
      data,
    }
  }
  if (data === null || typeof data !== 'object') {
    return { ok: false, unavailable: true, status: res.status, error: '宿主管控服务未启用' }
  }
  if (data.ok !== true) {
    const code = String(data.code ?? '').toUpperCase()
    if (code === 'NOT_MOUNTED' || code === 'SERVICE_UNAVAILABLE') {
      return { ok: false, unavailable: true, status: res.status, error: '宿主管控服务未启用' }
    }
    return {
      ok: false,
      unavailable: false,
      status: res.status,
      code: typeof data.code === 'string' ? data.code : undefined,
      error: String(data.error ?? data.message ?? fallbackError),
      data,
    }
  }
  return {
    ...data,
    ok: true,
    unavailable: false,
    status: res.status,
  }
}

async function parseCatalogApiResponse(res, fallbackError) {
  const parsed = await parsePolicyApiResponse(res, fallbackError)
  if (!parsed.ok && parsed.status === 404 && parsed.code === 'NOT_FOUND') {
    return { ...parsed, unavailable: true, error: '宿主管控目录服务未启用' }
  }
  return parsed
}

function normalizeCatalogSkillPath(rawPath) {
  const norm = normalizeIdentityPath(rawPath)
  if (norm === '') return ''
  return norm.replace(/\/skill\.md$/i, '')
}

/**
 * Match a rendered skill row or policy/picker skill item against catalog entries.
 * Priority: exact `stableSkillId` -> normalized directory/`SKILL.md` path ->
 * `rootKey` + case-insensitive `name` -> unique bare `name`.
 */
export function matchCatalogSkill(target = {}, catalogSkills = []) {
  const list = Array.isArray(catalogSkills) ? catalogSkills : []
  if (!target || typeof target !== 'object' || list.length === 0) return null

  const targetId = String(target.stableSkillId ?? '').trim()
  if (targetId !== '') {
    const byId = list.find((item) => String(item?.stableSkillId ?? '').trim() === targetId)
    if (byId) return byId
  }

  const cleanName = String(target.rowName ?? target.name ?? '').trim()
  const directPath = normalizeCatalogSkillPath(target.canonicalPath || target.path || '')
  const normRoot = normalizeCatalogSkillPath(target.rootPath || '')
  const joinedPath = normRoot && cleanName ? normalizeCatalogSkillPath(`${normRoot}/${cleanName}`) : ''
  const candidatePaths = [directPath, joinedPath].filter(Boolean)

  if (candidatePaths.length > 0) {
    for (const entry of list) {
      const entryPath = normalizeCatalogSkillPath(entry?.path || entry?.canonicalPath || '')
      if (entryPath !== '' && candidatePaths.includes(entryPath)) return entry
    }
  }

  if (cleanName === '') return null
  const lowerName = cleanName.toLowerCase()
  const cleanRootKey = String(target.rootKey ?? '').trim().toLowerCase()
  if (cleanRootKey !== '') {
    const rootMatches = list.filter((entry) => {
      if (String(entry?.name ?? '').trim().toLowerCase() !== lowerName) return false
      const entryId = String(entry?.stableSkillId ?? '').toLowerCase()
      const entrySrc = String(entry?.source ?? '').toLowerCase()
      return entryId.startsWith(`${cleanRootKey}/`)
        || entrySrc === cleanRootKey
        || (cleanRootKey.startsWith('project-') && entrySrc.startsWith('project-'))
        || (cleanRootKey === 'dsh' && (entryId.startsWith('user-dsh/') || entrySrc === 'shared' || entrySrc === 'user-dsh'))
    })
    if (rootMatches.length === 1) return rootMatches[0]
  }

  const nameMatches = list.filter((entry) => String(entry?.name ?? '').trim().toLowerCase() === lowerName)
  return nameMatches.length === 1 ? nameMatches[0] : null
}

/**
 * Fetch runtime skill scope policy state from `GET /dsh-skill-scope/policy`.
 * Supports optional `workspaceId`, `workspacePath`, and `sessionId`; omitting
 * all parameters queries the global management view.
 * Gracefully degrades (`unavailable: true`) when `dsh-skill-scope` is unmounted.
 */
export async function fetchSkillScopePolicy(opts = {}) {
  const params = new URLSearchParams()
  if (typeof opts.workspaceId === 'string' && opts.workspaceId.trim() !== '') {
    params.set('workspaceId', opts.workspaceId.trim())
  }
  if (typeof opts.workspacePath === 'string' && opts.workspacePath.trim() !== '') {
    params.set('workspacePath', opts.workspacePath.trim())
  }
  const sid = normalizeSessionId(opts.sessionId)
  if (sid !== undefined) {
    params.set('sessionId', sid)
  }
  const qs = params.toString()
  try {
    const res = await fetch(`/dsh-skill-scope/policy${qs ? `?${qs}` : ''}`, {
      headers: { accept: 'application/json', 'x-dsh-skill-picker': '1' },
      signal: opts.signal,
    })
    return await parsePolicyApiResponse(res, '策略查询失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '策略查询失败') }
  }
}

/**
 * Fetch management-mode `@工作流包` bundles via `GET /dsh-skill-scope/policy/bundles`.
 */
export async function fetchPolicyBundles(opts = {}) {
  const params = new URLSearchParams()
  if (typeof opts.workspaceId === 'string' && opts.workspaceId.trim() !== '') {
    params.set('workspaceId', opts.workspaceId.trim())
  }
  const sid = normalizeSessionId(opts.sessionId)
  if (sid !== undefined) {
    params.set('sessionId', sid)
  }
  const qs = params.toString()
  try {
    const res = await fetch(`/dsh-skill-scope/policy/bundles${qs ? `?${qs}` : ''}`, {
      headers: { accept: 'application/json', 'x-dsh-skill-picker': '1' },
      signal: opts.signal,
    })
    const parsed = await parsePolicyApiResponse(res, '工作流包策略查询失败')
    if (!parsed.ok) return { ...parsed, bundles: [] }
    return {
      ...parsed,
      bundles: Array.isArray(parsed.bundles) ? parsed.bundles : [],
    }
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, bundles: [], error: '已取消' }
    }
    return { ok: false, unavailable: false, bundles: [], error: String(cause?.message ?? cause ?? '工作流包策略查询失败') }
  }
}

/**
 * Update a skill's invocation policy (`global-always` | `project-always` | `on-demand` | `clear-override`)
 * via `POST /dsh-skill-scope/policy/invocation`.
 */
export async function setSkillInvocationPolicy(payload = {}, opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/policy/invocation', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(payload ?? {}),
      signal: opts.signal,
    })
    return await parsePolicyApiResponse(res, '切换常驻/按需策略失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '切换常驻/按需策略失败') }
  }
}

/**
 * Update a skill's shared scope (`add-shared` | `remove-shared`)
 * via `POST /dsh-skill-scope/policy/scope`.
 */
export async function setSkillScopePolicy(payload = {}, opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/policy/scope', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(payload ?? {}),
      signal: opts.signal,
    })
    return await parsePolicyApiResponse(res, '切换技能作用域失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '切换技能作用域失败') }
  }
}

/**
 * Upsert or delete a `@工作流包` bundle via `POST /dsh-skill-scope/policy/bundles`.
 */
export async function updateSkillBundles(payload = {}, opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/policy/bundles', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(payload ?? {}),
      signal: opts.signal,
    })
    return await parsePolicyApiResponse(res, '更新工作流包失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '更新工作流包失败') }
  }
}

/**
 * Fetch enriched skill catalog (ratings, 10s Chinese cards, clusters, GitHub/Mnemon signals)
 * from `GET /dsh-skill-scope/catalog`.
 *
 * Supported query params: `category`, `tier`, `clusterId`, `q`, `unverified`,
 * `project` (a.k.a. `library`), `offset`, `limit`, `slim`, `clusterAudit`,
 * `includeClusters`. The response keeps `facets` (project / tier counts) and the
 * `paging` envelope (`offset`/`limit`/`returned`/`hasMore`/`paged`) plus
 * `matchedIds` whenever a server-side filter is active.
 *
 * Gracefully degrades (`unavailable: true`) on 404/405/501.
 */
export async function fetchSkillCatalog(filters = {}, opts = {}) {
  const params = new URLSearchParams()
  if (typeof filters?.category === 'string' && filters.category.trim() !== '') {
    params.set('category', filters.category.trim())
  }
  if (typeof filters?.tier === 'string' && filters.tier.trim() !== '') {
    params.set('tier', filters.tier.trim())
  }
  if (typeof filters?.clusterId === 'string' && filters.clusterId.trim() !== '') {
    params.set('clusterId', filters.clusterId.trim())
  }
  if (typeof filters?.q === 'string' && filters.q.trim() !== '') {
    params.set('q', filters.q.trim())
  }
  if (filters?.unverified === true || filters?.unverified === 'true' || filters?.unverified === '1') {
    params.set('unverified', 'true')
  }
  if (filters?.verified === true) {
    params.set('verified', '1')
  }
  const sort = typeof filters?.sort === 'string' ? filters.sort.trim() : ''
  if (sort === 'score' || sort === 'tier' || sort === 'name' || sort === 'tokens') {
    params.set('sort', sort)
  }
  // Cross-project library scope: accept both spellings so callers can pass the
  // drawer's `projectFilter` straight through as `{ project }` or `{ library }`.
  const projectScope = String(filters?.project ?? filters?.library ?? '').trim()
  if (projectScope !== '') {
    params.set('project', projectScope)
  }
  const offset = Number(filters?.offset)
  if (Number.isFinite(offset) && offset > 0) {
    params.set('offset', String(Math.floor(offset)))
  }
  const limit = Number(filters?.limit)
  if (Number.isFinite(limit) && limit > 0) {
    params.set('limit', String(Math.floor(limit)))
  }
  if (filters?.slim === true || filters?.slim === 1 || filters?.slim === '1' || filters?.slim === 'true') {
    params.set('slim', '1')
  }
  // 重复簇体检 must be filtered on the SERVER, before pagination: forwarding the
  // raw flag keeps the audit list and its counters identical to the server scope.
  const clusterAudit = filters?.clusterAudit
  if (clusterAudit === true || clusterAudit === 1 || clusterAudit === '1' || clusterAudit === 'true') {
    params.set('clusterAudit', '1')
  } else if (clusterAudit === false || clusterAudit === 0 || clusterAudit === '0' || clusterAudit === 'false') {
    params.set('clusterAudit', '0')
  }
  const includeClusters = filters?.includeClusters
  if (includeClusters === true || includeClusters === 1 || includeClusters === '1' || includeClusters === 'true') {
    params.set('includeClusters', '1')
  } else if (includeClusters === false || includeClusters === 0 || includeClusters === '0' || includeClusters === 'false') {
    params.set('includeClusters', '0')
  }
  const qs = params.toString()
  try {
    const res = await fetch(`/dsh-skill-scope/catalog${qs ? `?${qs}` : ''}`, {
      headers: { accept: 'application/json', 'x-dsh-skill-picker': '1' },
      signal: opts?.signal,
    })
    const parsed = await parseCatalogApiResponse(res, '技能目录查询失败')
    if (!parsed.ok) {
      return {
        ...parsed,
        skills: [],
        categories: [],
        clusters: {},
        facets: {},
        paging: null,
        hasMore: false,
        matchedIds: null,
      }
    }
    const skills = Array.isArray(parsed.skills) ? parsed.skills : []
    // Pagination lives under `paging` in the current service build and flat on
    // the payload in older kernels. Read both, validate the numbers, and never
    // let `undefined`/`null`/a string shim win over the request we sent.
    // Strict envelope read: pagination lives in `parsed.paging` when the
    // service paginates, and flat on the payload for the legacy shape. Never
    // mix the two half-way — a stale `undefined` page state silently pins the
    // drawer to page 1 even though the server sent a page window.
    const paging = parsed.paging ?? parsed
    const pagingOffset = Number(paging.offset)
    const pagingLimit = Number(paging.limit)
    const rawMatchedIds = Array.isArray(parsed.matchedIds)
      ? parsed.matchedIds
      : (Array.isArray(paging?.matchedIds) ? paging.matchedIds : null)
    const matchedIds = Array.isArray(rawMatchedIds)
      ? rawMatchedIds.map((id) => String(id ?? '').trim()).filter((id) => id !== '')
      : null
    return {
      ...parsed,
      totalCount: Number.isFinite(parsed.totalCount) ? parsed.totalCount : skills.length,
      filteredCount: Number.isFinite(parsed.filteredCount) ? parsed.filteredCount : skills.length,
      categories: Array.isArray(parsed.categories) ? parsed.categories : [],
      skills,
      clusters: parsed.clusters && typeof parsed.clusters === 'object' ? parsed.clusters : {},
      // Server-side facets (project / tier / library counts) survive the spread
      // when present; never let a null overwrite the contract.
      facets: parsed.facets && typeof parsed.facets === 'object' ? parsed.facets : {},
      paging: parsed.paging && typeof parsed.paging === 'object' ? parsed.paging : null,
      // `hasMore` doubles as the flat legacy field and the paging envelope flag.
      hasMore: Boolean(parsed.hasMore ?? paging?.hasMore),
      // Exactly `paging.offset ?? 0` / `paging.limit ?? null`: the response is
      // the single source of truth for the window, so a caller can never
      // mistake its own request offset for the page the server actually served.
      offset: Number.isFinite(pagingOffset) && pagingOffset >= 0 ? Math.floor(pagingOffset) : 0,
      limit: Number.isFinite(pagingLimit) && pagingLimit > 0 ? Math.floor(pagingLimit) : null,
      // `matchedIds` is the authoritative full-catalog match set for active
      // filters; `null` (not `[]`) so callers can tell "no filter" apart from
      // "filter matched nothing".
      matchedIds,
      generatedAt: Number.isFinite(parsed.generatedAt) ? parsed.generatedAt : null,
    }
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return {
        ok: false,
        aborted: true,
        unavailable: false,
        skills: [],
        categories: [],
        clusters: {},
        facets: {},
        paging: null,
        hasMore: false,
        matchedIds: null,
        error: '已取消',
      }
    }
    return {
      ok: false,
      unavailable: false,
      skills: [],
      categories: [],
      clusters: {},
      facets: {},
      paging: null,
      hasMore: false,
      matchedIds: null,
      error: String(cause?.message ?? cause ?? '技能目录查询失败'),
    }
  }
}

/**
 * Fetch the full detail record (Chinese card, four-dimension engineering score,
 * `similarPeers` fallback comparison list) for exactly one skill via
 * `GET /dsh-skill-scope/catalog/detail?id=...`.
 *
 * The detail endpoint exists so「速览 / 同类对比」no longer depends on the
 * cluster-building pass: skills with `clusterId === null` still get peers.
 */
export async function fetchSkillCatalogDetail({ id, stableSkillId } = {}, opts = {}) {
  const targetId = String(id ?? stableSkillId ?? '').trim()
  const params = new URLSearchParams()
  if (targetId !== '') params.set('id', targetId)
  const qs = params.toString()
  try {
    const res = await fetch(`/dsh-skill-scope/catalog/detail${qs ? `?${qs}` : ''}`, {
      headers: { accept: 'application/json', 'x-dsh-skill-picker': '1' },
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '技能详情查询失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '技能详情查询失败') }
  }
}

/**
 * Fetch side-by-side skill comparison for a cluster or pair of `stableSkillId`s
 * via `GET /dsh-skill-scope/catalog/compare`.
 */
export async function fetchSkillCatalogCompare(params = {}, opts = {}) {
  const qsParams = new URLSearchParams()
  const singleId = String(params?.id ?? '').trim()
  if (singleId !== '') {
    qsParams.set('id', singleId)
  }
  if (typeof params?.clusterId === 'string' && params.clusterId.trim() !== '') {
    qsParams.set('clusterId', params.clusterId.trim())
  }
  if (Array.isArray(params?.ids)) {
    const joined = params.ids.map((id) => String(id ?? '').trim()).filter(Boolean).join(',')
    if (joined !== '') qsParams.set('ids', joined)
  } else if (typeof params?.ids === 'string' && params.ids.trim() !== '') {
    qsParams.set('ids', params.ids.trim())
  }
  const qs = qsParams.toString()
  try {
    const res = await fetch(`/dsh-skill-scope/catalog/compare${qs ? `?${qs}` : ''}`, {
      headers: { accept: 'application/json', 'x-dsh-skill-picker': '1' },
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '技能对比查询失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '技能对比查询失败') }
  }
}

/**
 * Submit user feedback (`upvote` | `downvote` | `pin` | `unpin`, optional `noteZh`)
 * via `POST /dsh-skill-scope/catalog/feedback`.
 */
export async function submitSkillCatalogFeedback(payload = {}, opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/catalog/feedback', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(payload ?? {}),
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '提交技能反馈失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '提交技能反馈失败') }
  }
}

/**
 * Trigger a catalog scan & re-rating (`translate`, `refreshGitHub`, `distillLlm`,
 * `maxDistill`, `distillCursor`, `failedIds`, `skillIds`, `forceDistill`,
 * `distillBatchSize`) via `POST /dsh-skill-scope/catalog/scan`.
 *
 * Chinese translation is resumable: the caller passes the previous
 * `distill.cursor` back as `distillCursor` (plus the failed ids) so a 40-item
 * batch never starves the rest of the catalog. Default timeout is 90s.
 *
 * Targeted translation (按需翻译) can restrict the run to explicit skills via
 * `skillIds` (non-empty string array) and force a re-translation with
 * `forceDistill`; `distillBatchSize` (1..12) bounds one round-trip.
 */
export async function scanSkillCatalog(payload = {}, opts = {}) {
  const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : 90000
  const signal = opts?.signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined)
  const body = { ...(payload && typeof payload === 'object' ? payload : {}) }
  for (const flag of ['distillLlm', 'translate', 'refreshGitHub']) {
    if (body[flag] !== undefined) {
      body[flag] = body[flag] === true || body[flag] === 'true' || body[flag] === 1 || body[flag] === '1'
    }
  }
  // Cursor / budget must be integers; anything else is dropped rather than
  // forwarded as a string the server would reject with a 400.
  const distillCursor = Number(body.distillCursor)
  if (Number.isFinite(distillCursor) && distillCursor >= 0) body.distillCursor = Math.floor(distillCursor)
  else delete body.distillCursor
  const maxDistill = Number(body.maxDistill)
  if (Number.isFinite(maxDistill) && maxDistill > 0) body.maxDistill = Math.floor(maxDistill)
  else delete body.maxDistill
  // Targeted retranslation: explicit `skillIds` must contain 1..100 valid
  // `<source>/<name>` stable ids. Never strip an invalid array and silently
  // fall back to a whole-library scan.
  if (body.skillIds !== undefined) {
    if (!Array.isArray(body.skillIds) || body.skillIds.length === 0 || body.skillIds.length > 100) {
      return { ok: false, status: 400, code: 'INVALID_SKILL_IDS', error: '定向翻译参数 skillIds 必须为 1..100 个有效技能 ID' }
    }
    const cleaned = []
    for (const rawId of body.skillIds) {
      if (typeof rawId !== 'string') {
        return { ok: false, status: 400, code: 'INVALID_SKILL_IDS', error: '定向翻译参数 skillIds 各项必须为字符串' }
      }
      const id = rawId.trim()
      const segments = id.split('/')
      const valid = id !== ''
        && id.length <= 200
        && id !== '__proto__' && id !== 'constructor' && id !== 'prototype'
        && id.includes('/')
        && !/[\s\r\n\t\0]/.test(id)
        && segments.length >= 2
        && !segments.some((seg) => seg === '' || seg === '.' || seg === '..')
      if (!valid) {
        return { ok: false, status: 400, code: 'INVALID_SKILL_IDS', error: `无效的技能 ID：${id || '(empty)'}` }
      }
      cleaned.push(id)
    }
    body.skillIds = [...new Set(cleaned)]
  }
  if (body.forceDistill !== undefined) {
    body.forceDistill = body.forceDistill === true || body.forceDistill === 'true' || body.forceDistill === 1 || body.forceDistill === '1'
  }
  // Batch size is clamped to the server-accepted 1..12 window; invalid values
  // are removed rather than forwarded.
  if (body.distillBatchSize !== undefined) {
    const batchSize = Number(body.distillBatchSize)
    if (Number.isFinite(batchSize) && batchSize >= 1) {
      body.distillBatchSize = Math.min(12, Math.floor(batchSize))
    } else {
      delete body.distillBatchSize
    }
  }
  if (Array.isArray(body.failedIds)) {
    body.failedIds = body.failedIds.map((id) => String(id ?? '').trim()).filter((id) => id !== '')
    if (body.failedIds.length === 0) delete body.failedIds
  } else if (body.failedIds !== undefined) {
    delete body.failedIds
  }
  try {
    const res = await fetch('/dsh-skill-scope/catalog/scan', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(body),
      signal,
    })
    return await parseCatalogApiResponse(res, '扫描评级失败')
  } catch (cause) {
    if (cause?.name === 'AbortError' || cause?.name === 'TimeoutError') {
      const timedOut = cause?.name === 'TimeoutError'
      return {
        ok: false,
        aborted: !timedOut,
        timedOut,
        unavailable: false,
        error: timedOut
          ? `扫描超时（${Math.round(timeoutMs / 1000)}秒），批量中文翻译较慢，请稍后重试或关闭 GitHub 联网刷新`
          : '已取消',
      }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '扫描评级失败') }
  }
}

/**
 * Thin 404-safe helpers for the GitHub funnel + external ledger endpoints.
 * Every helper returns `{ ok:false, unavailable:true }` on 404 (via
 * `parseCatalogApiResponse`) and never throws.
 */
export async function fetchExternalLedger(opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/catalog/external-ledger', {
      method: 'GET',
      headers: SCOPE_POLICY_HEADERS,
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '读取外部技能台账失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '读取外部技能台账失败') }
  }
}

export async function searchGitHubSkills(query = '', opts = {}) {
  const params = new URLSearchParams()
  const q = String(query ?? '').trim()
  if (q !== '') params.set('q', q)
  for (const key of ['limit', 'offset']) {
    const n = Number(opts?.[key])
    if (Number.isFinite(n) && n >= 0) params.set(key, String(Math.floor(n)))
  }
  const qs = params.toString()
  try {
    const res = await fetch('/dsh-skill-scope/catalog/github-search' + (qs ? '?' + qs : ''), {
      method: 'GET',
      headers: SCOPE_POLICY_HEADERS,
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '搜索 GitHub 技能失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '搜索 GitHub 技能失败') }
  }
}

export async function drillGitHubSkill({ repo = '', path = '', q = '' } = {}, opts = {}) {
  const params = new URLSearchParams()
  if (String(repo ?? '').trim() !== '') params.set('repo', String(repo).trim())
  if (String(path ?? '').trim() !== '') params.set('path', String(path).trim())
  if (String(q ?? '').trim() !== '') params.set('q', String(q).trim())
  const qs = params.toString()
  try {
    const res = await fetch('/dsh-skill-scope/catalog/github-drill' + (qs ? '?' + qs : ''), {
      method: 'GET',
      headers: SCOPE_POLICY_HEADERS,
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '查看 GitHub 技能详情失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '查看 GitHub 技能详情失败') }
  }
}

export async function installOneGitHubSkill(payload = {}, opts = {}) {
  try {
    const res = await fetch('/dsh-skill-scope/catalog/install-one', {
      method: 'POST',
      headers: SCOPE_POLICY_HEADERS,
      body: JSON.stringify(payload ?? {}),
      signal: opts?.signal,
    })
    return await parseCatalogApiResponse(res, '安装 GitHub 技能失败')
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      return { ok: false, aborted: true, unavailable: false, error: '已取消' }
    }
    return { ok: false, unavailable: false, error: String(cause?.message ?? cause ?? '安装 GitHub 技能失败') }
  }
}

/**
 * Execute an invocation policy change with `409 FILE_LOCKED_ON_DEMAND` confirmation
 * handling. When `canClearFileLock` is true and `confirmUnlock(lockRes)` returns
 * truthy, automatically retries with `clearFileLock: true` and the server-returned
 * exact `stableSkillId`. When `canClearFileLock` is false, returns a clear
 * read-only locked error without retrying.
 */
export async function applyInvocationPolicyWithLockConfirm({
  payload,
  setPolicy = setSkillInvocationPolicy,
  confirmUnlock,
} = {}) {
  const first = await setPolicy(payload)
  if (first.ok) return first
  if (first.status === 409 && first.code === 'FILE_LOCKED_ON_DEMAND') {
    if (!first.canClearFileLock) {
      return {
        ...first,
        ok: false,
        locked: true,
        readOnly: true,
        error: first.error || '该技能位于只读或受保护目录，无法自动移除 SKILL.md 中的 disable-model-invocation 锁定',
      }
    }
    const approved = typeof confirmUnlock === 'function' ? await confirmUnlock(first) : false
    if (!approved) {
      return { ok: false, cancelled: true, status: 409, code: 'FILE_LOCKED_ON_DEMAND', error: '已取消解锁操作' }
    }
    const retryPayload = {
      ...payload,
      ...(first.stableSkillId ? { stableSkillId: first.stableSkillId } : {}),
      clearFileLock: true,
    }
    return setPolicy(retryPayload)
  }
  return first
}

/**
 * Count context menu items for an active vs disabled skill row so `openMenu`
 * computes its height dynamically without clipping against the viewport.
 */
export function getSkillContextMenuItemCount(disabled) {
  // Disabled: 开启, 在文件管理器中定位 (2)
  // Active: 置顶/取消置顶, 关闭, 在文件管理器中定位, 卸载, 设为本项目常驻, 设为全局常驻, 改为按需 (7)
  return disabled ? 2 : 7
}

/**
 * Compute viewport-clamped `{ x, y, width, height }` for the skill context menu
 * based on actual menu item count rather than a hardcoded pixel height.
 *
 * The implementation lives in `./context-menu.js` (shared with the panel's
 * outside-click/portal containment so the two can never disagree about
 * clamping) and is re-exported here for existing imports.
 */
export { computeContextMenuPosition } from './context-menu.js'
