/**
 * Shared picker state — the pinned list and the usage history, kept in ONE place
 * instead of per browser origin.
 *
 * `localStorage` is scoped to an origin, so the desktop app (`dsh-app://app`),
 * the web UI (`http://127.0.0.1:3080`) and a phone each kept a private copy: pin
 * a skill on the desktop and the web UI never saw it. The host stores the list
 * once per DSH home (`$DSH_HOME/dsh-skill-picker-state.json`) and this module
 * mirrors it into `localStorage`.
 *
 * Why mirror instead of replacing `localStorage`: the ranking runs during render
 * and reads its inputs SYNCHRONOUSLY, so the data path has to stay synchronous.
 * The mirror keeps that true — the host copy is the source of truth, and
 * `localStorage` is the synchronous cache of it. Every local write is pushed
 * back, so both ends converge.
 *
 * Every function here is best-effort: a missing route or an offline host must
 * leave the picker working exactly as it did before, on local data alone.
 */

/** Same keys the panel reads synchronously. */
export const PINNED_KEY = 'dsh-skill-picker:pinned'
export const USAGE_KEY = 'dsh-skill-picker:usage'
export const PINNED_BY_WS_KEY = 'dsh-skill-picker:pinned-by-ws'
export const USAGE_BY_WS_KEY = 'dsh-skill-picker:usage-by-ws'
const REVISION_KEY = 'dsh-skill-picker:revision'

const MAX_PINS_PER_WORKSPACE = 50

/**
 * Set once this browser has completed a sync against the shared file.
 *
 * The first sync of a browser that already had pins MUST union instead of
 * adopting: whichever client happens to boot first would otherwise overwrite
 * the file, and the next client would adopt that and silently lose its own
 * pins. After the first sync this browser follows the file, so a pin removed
 * on one client really disappears from the others.
 */
const SYNCED_KEY = 'dsh-skill-picker:shared-synced'

/** Host route (same origin as the GUI in both the desktop app and the web UI). */
const ENDPOINT = '/dsh-skill-picker/state'

/**
 * Headers for state writes: JSON plus the picker's custom header, which is the
 * CSRF gate the host route enforces for every mutation.
 */
const WRITE_HEADERS = { 'content-type': 'application/json', accept: 'application/json', 'x-dsh-skill-picker': '1' }

/** Fired after a pull changes the mirror, so open surfaces re-read it. */
export const SHARED_STATE_EVENT = 'dsh-skill-picker:shared-state'

/** In-memory mapping: `sessionId -> normalized workspaceKey`. */
const sessionWorkspaceKeys = new Map()

/**
 * Normalize a workspace key (authoritative `workspaceId` or fallback `cwd`)
 * so path separator and Windows casing differences map to one key.
 */
export function normalizeWorkspaceKey(key) {
  if (typeof key !== 'string') return ''
  const trimmed = key.trim()
  if (trimmed === '') return ''
  if (trimmed.includes('\\') || trimmed.includes('/') || /^[A-Za-z]:/.test(trimmed)) {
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
  return trimmed
}

/** Remember (or clear when `wsKey` is empty) the `sessionId -> workspaceKey` mapping. */
export function setSessionWorkspaceKey(sessionId, wsKey) {
  if (typeof sessionId !== 'string') return ''
  const sid = sessionId.trim()
  if (sid === '') return ''
  const normalized = normalizeWorkspaceKey(wsKey)
  if (normalized === '') {
    sessionWorkspaceKeys.delete(sid)
    return ''
  }
  sessionWorkspaceKeys.set(sid, normalized)
  return normalized
}

/** Look up the cached normalized `workspaceKey` for `sessionId`, or `''`. */
export function getSessionWorkspaceKey(sessionId) {
  if (typeof sessionId !== 'string') return ''
  const sid = sessionId.trim()
  if (sid === '') return ''
  return sessionWorkspaceKeys.get(sid) ?? ''
}

/** Test seam: clear in-memory `sessionId -> workspaceKey` cache. */
export function __resetSharedStateForTests() {
  sessionWorkspaceKeys.clear()
}

function normalizePinList(list, max = MAX_PINS_PER_WORKSPACE) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const name of list) {
    if (typeof name !== 'string' || name === '' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= max) break
  }
  return out
}

/** Read the mirrored legacy pinned list; never throws. */
function readLocalPinned() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PINNED_KEY) ?? '[]')
    return normalizePinList(parsed, Infinity)
  } catch {
    return []
  }
}

/** Read the mirrored legacy/global usage history; never throws. */
function readLocalUsage() {
  try {
    const parsed = JSON.parse(localStorage.getItem(USAGE_KEY) ?? '{}')
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Read the mirrored per-workspace pinned map (preserving `[]` tombstones). */
function readLocalPinnedByWorkspace() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PINNED_BY_WS_KEY) ?? '{}')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [rawKey, rawList] of Object.entries(parsed)) {
      const wsKey = normalizeWorkspaceKey(rawKey)
      if (wsKey === '' || !Array.isArray(rawList)) continue
      out[wsKey] = normalizePinList(rawList)
    }
    return out
  } catch {
    return {}
  }
}

/** Read the mirrored per-workspace usage map; never throws. */
function readLocalUsageByWorkspace() {
  try {
    const parsed = JSON.parse(localStorage.getItem(USAGE_BY_WS_KEY) ?? '{}')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [rawKey, rawMap] of Object.entries(parsed)) {
      const wsKey = normalizeWorkspaceKey(rawKey)
      if (wsKey === '' || rawMap === null || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue
      out[wsKey] = rawMap
    }
    return out
  } catch {
    return {}
  }
}

function writeLocalPinnedByWorkspace(byWs) {
  try {
    localStorage.setItem(PINNED_BY_WS_KEY, JSON.stringify(byWs ?? {}))
  } catch {
    /* storage unavailable */
  }
}

function writeLocalUsageByWorkspace(byWs) {
  try {
    localStorage.setItem(USAGE_BY_WS_KEY, JSON.stringify(byWs ?? {}))
  } catch {
    /* storage unavailable */
  }
}

/** Write the mirror; never throws. */
function writeLocal(state) {
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(state?.pinned ?? []))
    localStorage.setItem(USAGE_KEY, JSON.stringify(state?.usage ?? {}))
    const rawPinnedByWs = state?.pinnedByWorkspace
    if (rawPinnedByWs !== null && typeof rawPinnedByWs === 'object' && !Array.isArray(rawPinnedByWs)) {
      const norm = {}
      for (const [k, v] of Object.entries(rawPinnedByWs)) {
        const wsKey = normalizeWorkspaceKey(k)
        if (wsKey !== '' && Array.isArray(v)) norm[wsKey] = normalizePinList(v)
      }
      localStorage.setItem(PINNED_BY_WS_KEY, JSON.stringify(norm))
    }
    const rawUsageByWs = state?.usageByWorkspace
    if (rawUsageByWs !== null && typeof rawUsageByWs === 'object' && !Array.isArray(rawUsageByWs)) {
      const norm = {}
      for (const [k, v] of Object.entries(rawUsageByWs)) {
        const wsKey = normalizeWorkspaceKey(k)
        if (wsKey !== '' && v !== null && typeof v === 'object' && !Array.isArray(v)) norm[wsKey] = v
      }
      localStorage.setItem(USAGE_BY_WS_KEY, JSON.stringify(norm))
    }
    if (Number.isFinite(state?.revision)) {
      localStorage.setItem(REVISION_KEY, String(Math.max(0, Math.trunc(state.revision))))
    }
  } catch {
    /* storage unavailable — the host copy is still authoritative */
  }
}

/**
 * Read pinned skill names for `workspaceKey`.
 * - Empty `workspaceKey`: returns `[]` (never shares pins without session/workspace identity).
 * - When `Object.hasOwn(pinnedByWorkspace, wsKey)` is true: returns that array verbatim
 *   (including `[]` tombstone — never resurrects legacy `pinned`).
 * - Only when `wsKey` has never been created in `pinnedByWorkspace`: falls back to legacy `pinned`.
 */
export function getWorkspacePinned(workspaceKey) {
  const wsKey = normalizeWorkspaceKey(workspaceKey)
  if (wsKey === '') return []
  const byWs = readLocalPinnedByWorkspace()
  if (Object.hasOwn(byWs, wsKey)) {
    return byWs[wsKey].slice()
  }
  return readLocalPinned()
}

/**
 * Read usage map `{ name: { count, lastUsed } }` for `workspaceKey`.
 * - Empty `workspaceKey`: returns `{}`.
 * - When `Object.hasOwn(usageByWorkspace, wsKey)` is true: returns that workspace's map.
 * - Otherwise falls back to legacy/global `usage`.
 */
export function getWorkspaceUsage(workspaceKey) {
  const wsKey = normalizeWorkspaceKey(workspaceKey)
  if (wsKey === '') return {}
  const byWs = readLocalUsageByWorkspace()
  if (Object.hasOwn(byWs, wsKey)) {
    return byWs[wsKey]
  }
  return readLocalUsage()
}

/**
 * Atomically replace pinned skill list for `workspaceKey` via `PATCH /dsh-skill-picker/state`.
 * No-ops (without writing localStorage or disk) when `workspaceKey` is empty.
 */
export async function setWorkspacePins(workspaceKey, pinned, { expectedRevision } = {}) {
  const wsKey = normalizeWorkspaceKey(workspaceKey)
  if (wsKey === '') return false
  const nextPins = normalizePinList(pinned)
  const byWs = readLocalPinnedByWorkspace()
  byWs[wsKey] = nextPins
  writeLocalPinnedByWorkspace(byWs)
  try {
    const payload = {
      op: 'setWorkspacePins',
      workspaceKey: wsKey,
      pinned: nextPins,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    }
    const response = await fetch(ENDPOINT, {
      method: 'PATCH',
      headers: WRITE_HEADERS,
      body: JSON.stringify(payload),
    })
    const body = await response.json().catch(() => null)
    if (response.status === 409 && body?.state) {
      writeLocal(body.state)
      try {
        window.dispatchEvent(new Event(SHARED_STATE_EVENT))
      } catch {
        /* ignore */
      }
      return false
    }
    if (!response.ok || body?.ok !== true) return false
    if (body.state) writeLocal(body.state)
    return true
  } catch {
    return false
  }
}

/**
 * Atomically record one skill pick for `workspaceKey` via `PATCH /dsh-skill-picker/state`.
 * No-ops (without writing localStorage or disk) when `workspaceKey` is empty.
 */
export async function recordWorkspaceUsage(workspaceKey, name, now = Date.now()) {
  const wsKey = normalizeWorkspaceKey(workspaceKey)
  const skillName = typeof name === 'string' ? name.trim() : ''
  if (wsKey === '' || skillName === '') return false
  const ts = Number.isFinite(now) && now >= 0 ? Math.trunc(now) : Date.now()

  const globalUsage = readLocalUsage()
  const prevGlobal = globalUsage[skillName]
  globalUsage[skillName] = {
    count: (prevGlobal?.count ?? 0) + 1,
    lastUsed: Math.max(prevGlobal?.lastUsed ?? 0, ts),
  }

  const byWs = readLocalUsageByWorkspace()
  const wsMap = { ...(byWs[wsKey] ?? {}) }
  const prevWs = wsMap[skillName]
  wsMap[skillName] = {
    count: (prevWs?.count ?? 0) + 1,
    lastUsed: Math.max(prevWs?.lastUsed ?? 0, ts),
  }
  byWs[wsKey] = wsMap
  try {
    localStorage.setItem(USAGE_KEY, JSON.stringify(globalUsage))
  } catch {
    /* ignore */
  }
  writeLocalUsageByWorkspace(byWs)

  try {
    const response = await fetch(ENDPOINT, {
      method: 'PATCH',
      headers: WRITE_HEADERS,
      body: JSON.stringify({
        op: 'recordUsage',
        workspaceKey: wsKey,
        name: skillName,
        now: ts,
      }),
    })
    if (!response.ok) return false
    const body = await response.json().catch(() => null)
    if (body?.ok !== true) return false
    if (body.state) writeLocal(body.state)
    return true
  } catch {
    return false
  }
}

/** Whether a state object carries anything worth adopting. */
function isEmptyState(state) {
  if (state === null || state === undefined || typeof state !== 'object') return true
  const pinned = Array.isArray(state.pinned) ? state.pinned : []
  const usage = state.usage !== null && typeof state.usage === 'object' ? state.usage : {}
  const pinnedByWs = state.pinnedByWorkspace !== null && typeof state.pinnedByWorkspace === 'object' ? state.pinnedByWorkspace : {}
  const usageByWs = state.usageByWorkspace !== null && typeof state.usageByWorkspace === 'object' ? state.usageByWorkspace : {}
  return pinned.length === 0
    && Object.keys(usage).length === 0
    && Object.keys(pinnedByWs).length === 0
    && Object.keys(usageByWs).length === 0
}

/** Whether this browser has ever completed a sync. */
function hasSynced() {
  try {
    return localStorage.getItem(SYNCED_KEY) === '1'
  } catch {
    return false
  }
}

/** Remember that this browser is now following the shared file. */
function markSynced() {
  try {
    localStorage.setItem(SYNCED_KEY, '1')
  } catch {
    /* private mode: it simply unions again next time, which is the safe side */
  }
}

/** Push the local mirror to the shared file.
 *
 * @param options.migrate - first-run mode: the host unions the incoming state
 *   with whatever is already stored (instead of overwriting it) and returns the
 *   result, which is then adopted locally. Use it only when the shared file is
 *   known to be absent.
 * @returns whether the host accepted the write.
 */
export async function pushSharedState({ migrate = false } = {}) {
  try {
    const response = await fetch(`${ENDPOINT}${migrate ? '?migrate=1' : ''}`, {
      method: 'PUT',
      headers: WRITE_HEADERS,
      body: JSON.stringify({ pinned: readLocalPinned(), usage: readLocalUsage() }),
    })
    if (!response.ok) return false
    const body = await response.json()
    if (body?.ok !== true) return false
    if (migrate) writeLocal(body.state)
    return true
  } catch {
    return false
  }
}

/**
 * Pull the shared file into the local mirror.
 *
 * When this browser has never synced before and already holds pins/usage, the
 * pull goes through the UNIONING migration instead of a plain adopt — otherwise
 * whichever client boots first overwrites the file and the next one silently
 * loses its own pins. Once a browser has synced, it follows the file, so a pin
 * removed on another client really disappears here too.
 *
 * @returns whether the mirror was refreshed from the host.
 */
export async function pullSharedState() {
  try {
    const response = await fetch(ENDPOINT, { headers: { accept: 'application/json' } })
    if (!response.ok) return false
    const body = await response.json()
    if (body?.ok !== true) return false

    const localHasData = !isEmptyState({ pinned: readLocalPinned(), usage: readLocalUsage() })

    // Nothing shared yet: this browser seeds it.
    if (body.state === null || body.state === undefined) {
      const pushed = await pushSharedState({ migrate: true })
      if (pushed) markSynced()
      return true
    }

    // First sync on a browser that has its own data: union, never overwrite.
    if (!hasSynced() && localHasData) {
      const pushed = await pushSharedState({ migrate: true })
      if (pushed) {
        markSynced()
        return true
      }
    }

    // The shared file exists but is empty, and this browser is the only one
    // still holding data: push it rather than blanking the mirror.
    if (isEmptyState(body.state) && localHasData) {
      const pushed = await pushSharedState({ migrate: true })
      if (pushed) markSynced()
      return true
    }

    writeLocal(body.state)
    markSynced()
    return true
  } catch {
    return false
  }
}

/**
 * Pull, then tell open surfaces to re-read the mirror.
 * @returns whether anything was pulled.
 */
export async function syncSharedState() {
  const pulled = await pullSharedState()
  if (pulled) {
    try {
      window.dispatchEvent(new Event(SHARED_STATE_EVENT))
    } catch {
      /* an environment without window cannot have listeners either */
    }
  }
  return pulled
}
