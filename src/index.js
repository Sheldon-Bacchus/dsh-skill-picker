/**
 * dsh-skill-picker — host half: exposes the installed-skill catalog to the
 * browser half through a small JSON route (`/dsh-skill-picker/skills`) and
 * announces the picker to every agent through the system-prompt section
 * mechanism.
 *
 * The catalog is scanned directly from the DSH user skills directory
 * (`$DSH_HOME/skills`, default `~/.dsh/skills`) by reading each skill's
 * `SKILL.md` frontmatter. Why not `ctx.skills`? The filesystem skill provider
 * is mounted in agent scope (the standard preset's standing mount), so a
 * host-context `ctx.skills.snapshot({})` sees only the global layer — which
 * is empty for user skills. Scanning the same roots the provider uses keeps
 * the picker's list in sync with what agents actually load.
 *
 * The browser half (exports "./client") is served by client-modules from the
 * same package's dsh.client declaration.
 *
 * @module dsh-skill-picker
 */

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { isDirectoryEntry } from './dir-entry.js'
import { dshHome, healUiSkillPatches, revertUiSkillPatches } from './patch-ui-skill.js'
import {
  admitOwnerRequest,
  hasJsonContentType,
  resolveSafeWorkspaceCwd,
  verifyWriteOrigin,
} from './route-security.js'
import {
  DISABLED_ENTRY,
  ENTRY,
  listSkillBackups,
  resolveSkillPath,
  restoreSkillBackup,
  revealSkill,
  setSkillDisabled,
  uninstallSkill,
} from './skill-ops.js'
import {
  isDisabledBySkillsManager,
  projectAgentsSourceKey,
  projectDshSourceKey,
  readSkillsManagerState,
  setSkillsManagerSkillEnabled,
  sourceKeyForSkillPath,
} from './skills-manager-sync.js'

/** Required services: the route registry and the prompt band. */
export const inject = ['webServer', 'systemPrompt']

/** Order of the announcement section within the tool-guidance band. */
const SECTION_ORDER = 215

/** Model-facing announcement: picker presence and the user-visible gesture. */
export const SKILL_PICKER_GUIDANCE =
  '本机已安装 dsh-skill-picker 插件（Web GUI 的技能选择器）：输入框旁有技能按钮，用户点选技能后会把 `/技能名`（如 /duo-xuan-pi-gai）插入发送框并随消息发出。DSH 官方机制会把用户消息里的 `/技能名` 手势当作技能直接调用并自动加载技能内容——你照常按加载后的技能指令执行即可，无需额外操作。用户说「技能选择器 / 选个技能 / 技能列表」时即指本插件。'

/** Resolve the user skills directory, mirroring the official provider's default. */
function userSkillsDir() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'skills')
}

/**
 * Resolve the user agents-home skills directory, mirroring the official
 * provider's default (`$DSH_AGENTS_HOME` > `~/.agents`). This is the
 * cross-tool `.agents` convention; the official `dsh-skill-filesystem` scans
 * it as its `user-agents` root (rank 500), so the fallback must too — else
 * the picker's list silently misses skills that DSH's own `/` completion
 * shows (issue #5).
 */
function userAgentsSkillsDir() {
  const agentsHome = process.env.DSH_AGENTS_HOME ?? path.join(os.homedir(), '.agents')
  return path.join(agentsHome, 'skills')
}

/** The YAML frontmatter block of a SKILL.md body, or undefined when absent. */
function frontmatterBlock(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  return match === null ? undefined : match[1]
}

/** Parse a SKILL.md frontmatter block into a key/value map (flat YAML subset). */
function parseFrontmatter(content) {
  const block = frontmatterBlock(content)
  if (block === undefined) return {}
  const out = {}
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    const value = kv[2].trim().replace(/^["']|["']$/g, '')
    if (value !== '') out[kv[1]] = value
  }
  return out
}

/**
 * Whether the frontmatter carries `key` at all, whatever its value.
 * `parseFrontmatter` drops empty values, so presence checks that must also
 * see a bare `key:` line go through here instead.
 */
function hasFrontmatterKey(content, key) {
  const block = frontmatterBlock(content)
  if (block === undefined) return false
  return block.split(/\r?\n/).some((line) => {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    return kv !== null && kv[1] === key
  })
}

/**
 * Legacy invocation spellings the official `dsh-skill-filesystem` provider
 * rejects outright (`rejectLegacyInvocationKey`) — a skill carrying one is
 * dropped from every surface, so the picker must drop it too.
 */
const LEGACY_INVOCATION_KEYS = ['disableModelInvocation', 'modelInvocable', 'userInvocable']

/**
 * Read a frontmatter boolean with the official provider's semantics: YAML
 * booleans plus the case-insensitive `true`/`false`, `yes`/`no`, `on`/`off`
 * and `1`/`0` forms. An absent key yields undefined ("surface permitted").
 */
function frontmatterBoolean(meta, key) {
  if (!Object.hasOwn(meta, key)) return undefined
  const value = meta[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}

/**
 * Whether a scanned skill may be offered by the picker, i.e. whether it is
 * user-invocable. Mirrors `parseInvocationPolicy` in
 * `@deepseek-ai/dsh-skill-filesystem`: `user-invocable: false` keeps the skill
 * out of human-facing commands, a rejected spelling or a legacy invocation key
 * drops it entirely.
 *
 * Why this exists (issue #10): the official `skills/list` Remote filters with
 * `isUserInvocable` before answering, but this host's own fallback scan read
 * name/description only — so the picker offered skills the official `/` menu
 * hides, and picking one inserted a `/name` gesture that `dsh-tool-skill` then
 * refused to load (a silent no-op).
 *
 * @param meta - parsed frontmatter map.
 * @param content - the raw SKILL.md body (legacy keys are detected on it).
 */
function isUserInvocableSkill(meta, content) {
  for (const legacy of LEGACY_INVOCATION_KEYS) {
    if (hasFrontmatterKey(content, legacy)) return false
  }
  try {
    // Omitted → permitted; only an explicit `false` hides the skill.
    return frontmatterBoolean(meta, 'user-invocable') !== false
  } catch {
    return false
  }
}

/**
 * Whether the model may automatically invoke a skill (`disable-model-invocation: true`
 * marks it Tier B / on-demand, while keeping it visible in ⚡ and `/` for users).
 */
function isModelInvocableSkill(meta) {
  try {
    return frontmatterBoolean(meta, 'disable-model-invocation') !== true
  } catch {
    return true
  }
}

/** Scan one skill directory into the map; never throws (missing dir is a no-op). */
async function scanSkillsDirInto(map, dir, syncContext) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    // Links are followed (`isDirectoryEntry`), so a skill may live behind a
    // symlink/junction — e.g. `~/.agents/skills/neat` → another repo (#6).
    if (!(await isDirectoryEntry(dir, entry))) continue
    const skillDir = path.join(dir, entry.name)
    let content
    let entryFile = ENTRY
    let disabled = false
    try {
      content = await readFile(path.join(skillDir, ENTRY), 'utf8')
    } catch {
      // A disabled skill keeps its entry under a different name, which the
      // official provider ignores entirely. The panel still has to list it, or
      // there would be no way to switch it back on.
      try {
        content = await readFile(path.join(skillDir, DISABLED_ENTRY), 'utf8')
        entryFile = DISABLED_ENTRY
        disabled = true
      } catch {
        continue
      }
    }
    const meta = parseFrontmatter(content)
    // The picker is a human-facing surface, so honour the invocation policy:
    // `user-invocable: false` (and the legacy spellings the official provider
    // rejects) must never be offered. The official `skills/list` Remote filters
    // the same way — without this the fallback route listed skills that the
    // official `/` menu hides and that the `/name` gesture then refuses to load
    // (issue #10).
    if (!isUserInvocableSkill(meta, content)) continue
    const skillName = meta.name ?? entry.name
    if (!disabled && isDisabledBySkillsManager(syncContext?.state, syncContext?.sourceKey, skillName)) {
      disabled = true
    }
    // Later writes win, so project-level skills override same-named user skills.
    map.set(skillName, {
      name: skillName,
      description: meta.description ?? '',
      path: skillDir,
      entry: entryFile,
      disabled,
      modelInvocable: isModelInvocableSkill(meta),
    })
  }
}

/**
 * Scan the same roots the official `dsh-skill-filesystem` provider uses, so
 * the fallback route stays in sync with what agents actually load:
 * project `.dsh/skills` (rank 100) > project `.agents/skills` (200) >
 * user `~/.dsh/skills` (400) > user `~/.agents/skills` (500). Scanned
 * low-priority first, so later writes (higher priority) win in the map.
 * Never throws (a missing dir yields []).
 * @param cwd - the active session's workspace root (undefined = user level only).
 * @returns the deduplicated, name-sorted skill list.
 */
export async function scanSkills(cwd) {
  const mgrState = await readSkillsManagerState()
  const map = new Map()
  await scanSkillsDirInto(map, userAgentsSkillsDir(), { state: mgrState, sourceKey: 'agents' })
  await scanSkillsDirInto(map, userSkillsDir(), { state: mgrState, sourceKey: 'dsh' })
  if (typeof cwd === 'string' && cwd !== '') {
    const projAgentsKey = await projectAgentsSourceKey(cwd)
    const projDshKey = await projectDshSourceKey(cwd)
    await scanSkillsDirInto(map, path.join(cwd, '.agents', 'skills'), { state: mgrState, sourceKey: projAgentsKey })
    await scanSkillsDirInto(map, path.join(cwd, '.dsh', 'skills'), { state: mgrState, sourceKey: projDshKey })
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Decide what (if anything) the ui-skill self-heal patch should say on boot
 * (issue #8).
 *
 * `healUiSkillPatches()` reports **every target file it found**, whether or not
 * this boot changed it. Keying the log off `report.files.length` therefore
 * printed a report-shaped JSON line on *every* start — even when the patches
 * were already up to date — which reads like a warning and buries the lines
 * that really matter. Speak up only when there is something to say:
 *
 *   - `noop`    → an anchor did not match: the official implementation moved and
 *                 the enhancement is NOT applied. Always a warning (this is the
 *                 same class of silent failure as issue #7).
 *   - `patched` → this boot really rewrote a file: one report line.
 *   - `errors`  → I/O failures: one warning (folded into the report line when a
 *                 patch also succeeded, so a single line carries both).
 *   - none      → silent: the install is already up to date.
 *
 * Set `DSH_SKILL_PICKER_LOG=debug` for the full report including `skipped`.
 *
 * Exported for tests; `io` is injectable so they can capture the output.
 *
 * @param {{files?: Array, errors?: string[]}} report - result of healUiSkillPatches().
 * @param {Pick<Console, 'log' | 'warn'>} [io] - sinks (defaults to the console).
 */
export function reportUiSkillPatches(report, io = console) {
  const files = report?.files ?? []
  const errors = report?.errors ?? []
  // An anchor miss means the enhancement silently did not apply — never bury it.
  const stale = files.filter((file) => file.noop.length > 0)
  if (stale.length > 0) {
    io.warn('[dsh-skill-picker] ui-skill patch: anchors not found, enhancement NOT applied '
      + '(the official implementation likely changed):', JSON.stringify(stale))
  }
  const changed = files.filter((file) => file.patched.length > 0)
  // Read per call so the switch also works when set by tests or a wrapper.
  const debug = process.env.DSH_SKILL_PICKER_LOG === 'debug'
  if (debug) {
    io.log('[dsh-skill-picker] ui-skill patch report (debug):', JSON.stringify({ files, errors }))
  } else if (changed.length > 0) {
    // Only the files this boot actually touched, plus every error.
    io.log('[dsh-skill-picker] ui-skill patch report:', JSON.stringify({ files: changed, errors }))
  } else if (errors.length > 0) {
    io.warn('[dsh-skill-picker] ui-skill patch errors:', JSON.stringify(errors))
  }
}

/**
 * Shared picker state: the pinned list and the usage history, stored ONCE per
 * DSH home instead of per browser origin.
 *
 * Why it exists: `localStorage` is scoped to an origin, so the desktop app
 * (`dsh-app://app`), the web UI (`http://127.0.0.1:3080`) and a phone all kept
 * their own copy — pin a skill on the desktop and the web UI never sees it.
 * Both halves now read and write this one file.
 *
 * @returns the absolute path of the shared state file.
 */
function sharedStateFile() {
  return path.join(dshHome(), 'dsh-skill-picker-state.json')
}

const MAX_PINS_PER_WORKSPACE = 50
const MAX_WORKSPACES = 100

/**
 * Normalize a workspace key (UUID workspaceId or filesystem path) consistently
 * so Windows backslash/case variants share one canonical slot.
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

/** Normalize a `{ name: { count, lastUsed } }` usage map. */
function normalizeUsageMap(rawUsage) {
  const usage = {}
  if (rawUsage === null || rawUsage === undefined || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return usage
  }
  for (const [name, entry] of Object.entries(rawUsage)) {
    if (typeof name !== 'string' || name === '') continue
    const record = entry !== null && typeof entry === 'object' ? entry : {}
    const count = Number.isFinite(record.count) ? Math.max(0, Math.trunc(record.count)) : 0
    const lastUsed = Number.isFinite(record.lastUsed) ? Math.max(0, Math.trunc(record.lastUsed)) : 0
    if (count === 0 && lastUsed === 0) continue
    usage[name] = { count, lastUsed }
  }
  return usage
}

/** Deduplicate non-empty string list preserving order, capped to `max`. */
function normalizePinList(list, max = Infinity) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= max) break
  }
  return out
}

/**
 * Coerce anything into v2 shared state:
 * `{ version: 2, revision, pinned, pinnedByWorkspace, usage, usageByWorkspace }`.
 * Preserves empty arrays `[]` in `pinnedByWorkspace` as explicit tombstones.
 */
export function normalizeSharedState(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const revision = Number.isFinite(source.revision) ? Math.max(0, Math.trunc(source.revision)) : 0
  const pinned = normalizePinList(source.pinned)
  const usage = normalizeUsageMap(source.usage)

  const rawPinnedByWs = source.pinnedByWorkspace !== null && typeof source.pinnedByWorkspace === 'object' && !Array.isArray(source.pinnedByWorkspace)
    ? source.pinnedByWorkspace
    : {}
  const pinnedByWorkspaceAll = {}
  for (const [rawKey, rawList] of Object.entries(rawPinnedByWs)) {
    const wsKey = normalizeWorkspaceKey(rawKey)
    if (wsKey === '' || !Array.isArray(rawList)) continue
    // Explicitly preserve `[]` as a tombstone so cleared workspaces do not resurrect legacy pins.
    pinnedByWorkspaceAll[wsKey] = normalizePinList(rawList, MAX_PINS_PER_WORKSPACE)
  }

  const rawUsageByWs = source.usageByWorkspace !== null && typeof source.usageByWorkspace === 'object' && !Array.isArray(source.usageByWorkspace)
    ? source.usageByWorkspace
    : {}
  const usageByWorkspaceAll = {}
  for (const [rawKey, rawMap] of Object.entries(rawUsageByWs)) {
    const wsKey = normalizeWorkspaceKey(rawKey)
    if (wsKey === '') continue
    const normalizedMap = normalizeUsageMap(rawMap)
    if (Object.keys(normalizedMap).length === 0) continue
    usageByWorkspaceAll[wsKey] = normalizedMap
  }

  const allWsKeys = [...new Set([...Object.keys(pinnedByWorkspaceAll), ...Object.keys(usageByWorkspaceAll)])]
  const keptKeys = allWsKeys.length > MAX_WORKSPACES
    ? new Set(allWsKeys.slice(-MAX_WORKSPACES))
    : null

  const pinnedByWorkspace = {}
  for (const [wsKey, list] of Object.entries(pinnedByWorkspaceAll)) {
    if (keptKeys !== null && !keptKeys.has(wsKey)) continue
    pinnedByWorkspace[wsKey] = list
  }

  const usageByWorkspace = {}
  for (const [wsKey, map] of Object.entries(usageByWorkspaceAll)) {
    if (keptKeys !== null && !keptKeys.has(wsKey)) continue
    usageByWorkspace[wsKey] = map
  }

  return {
    version: 2,
    revision,
    pinned,
    pinnedByWorkspace,
    usage,
    usageByWorkspace,
  }
}

/** Serial write/mutation queue preventing concurrent `.tmp` races or lost updates. */
let stateMutationQueue = Promise.resolve()

function enqueueStateMutation(task) {
  const run = stateMutationQueue.then(task, task)
  stateMutationQueue = run.catch(() => {})
  return run
}

/** Read the shared state, or null when the file does not exist yet. */
export async function readSharedState() {
  try {
    return normalizeSharedState(JSON.parse(await readFile(sharedStateFile(), 'utf8')))
  } catch {
    return null
  }
}

/** Write the shared state atomically using a unique temp file (must be called inside queue). */
async function writeSharedStateUnlocked(state) {
  const normal = normalizeSharedState(state)
  const file = sharedStateFile()
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`
  try {
    await writeFile(tmp, `${JSON.stringify(normal, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return normal
}

/** Write the shared state atomically via the serial queue. */
export function writeSharedState(state) {
  return enqueueStateMutation(() => writeSharedStateUnlocked(state))
}

/**
 * Legacy `PUT` / `?migrate=1` merge helper: updates ONLY legacy `pinned` and
 * `usage`, NEVER overwriting existing `pinnedByWorkspace` / `usageByWorkspace`.
 */
function applyLegacyPut(stored, incomingRaw, migrate) {
  const incoming = normalizeSharedState(incomingRaw)
  const base = stored ?? normalizeSharedState(null)

  let pinned
  let usage
  if (migrate && stored !== null) {
    const mergedPinned = [...base.pinned]
    for (const name of incoming.pinned) {
      if (!mergedPinned.includes(name)) mergedPinned.push(name)
    }
    pinned = mergedPinned
    usage = { ...base.usage }
    for (const [name, entry] of Object.entries(incoming.usage)) {
      const previous = usage[name]
      usage[name] = previous === undefined
        ? entry
        : { count: Math.max(previous.count, entry.count), lastUsed: Math.max(previous.lastUsed, entry.lastUsed) }
    }
  } else {
    pinned = incoming.pinned
    usage = incoming.usage
  }

  return normalizeSharedState({
    version: 2,
    revision: (stored?.revision ?? 0) + 1,
    pinned,
    pinnedByWorkspace: base.pinnedByWorkspace,
    usage,
    usageByWorkspace: base.usageByWorkspace,
  })
}

/** Apply one incremental `PATCH` operation atomically against the stored state. */
function applyIncrementalPatch(stored, body) {
  const base = stored ?? normalizeSharedState(null)
  const op = typeof body?.op === 'string' ? body.op : ''

  if (op === 'setWorkspacePins') {
    const wsKey = normalizeWorkspaceKey(body?.workspaceKey)
    if (wsKey === '') {
      return { status: 400, payload: { ok: false, code: 'INVALID_WORKSPACE_KEY', error: 'workspaceKey is required' } }
    }
    if (!Array.isArray(body?.pinned)) {
      return { status: 400, payload: { ok: false, code: 'INVALID_PINNED', error: 'pinned must be an array' } }
    }
    if (body?.expectedRevision !== undefined && body?.expectedRevision !== null) {
      if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
        return { status: 400, payload: { ok: false, code: 'INVALID_REVISION', error: 'expectedRevision must be a non-negative integer' } }
      }
      if (base.revision !== body.expectedRevision) {
        return { status: 409, payload: { ok: false, code: 'REVISION_CONFLICT', state: base } }
      }
    }
    const nextPinnedByWorkspace = { ...base.pinnedByWorkspace }
    delete nextPinnedByWorkspace[wsKey]
    nextPinnedByWorkspace[wsKey] = normalizePinList(body.pinned, MAX_PINS_PER_WORKSPACE)
    const nextState = normalizeSharedState({
      ...base,
      version: 2,
      revision: base.revision + 1,
      pinnedByWorkspace: nextPinnedByWorkspace,
    })
    return { status: 200, nextState }
  }

  if (op === 'recordUsage') {
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    if (name === '') {
      return { status: 400, payload: { ok: false, code: 'INVALID_SKILL_NAME', error: 'name is required' } }
    }
    const ts = Number.isFinite(body?.now) && body.now >= 0 ? Math.trunc(body.now) : Date.now()
    const prevGlobal = base.usage[name]
    const nextUsage = {
      ...base.usage,
      [name]: {
        count: (prevGlobal?.count ?? 0) + 1,
        lastUsed: Math.max(prevGlobal?.lastUsed ?? 0, ts),
      },
    }
    const nextUsageByWorkspace = { ...base.usageByWorkspace }
    const wsKey = normalizeWorkspaceKey(body?.workspaceKey)
    if (wsKey !== '') {
      const prevWsMap = nextUsageByWorkspace[wsKey] ?? {}
      const prevWs = prevWsMap[name]
      delete nextUsageByWorkspace[wsKey]
      nextUsageByWorkspace[wsKey] = {
        ...prevWsMap,
        [name]: {
          count: (prevWs?.count ?? 0) + 1,
          lastUsed: Math.max(prevWs?.lastUsed ?? 0, ts),
        },
      }
    }
    const nextState = normalizeSharedState({
      ...base,
      version: 2,
      revision: base.revision + 1,
      usage: nextUsage,
      usageByWorkspace: nextUsageByWorkspace,
    })
    return { status: 200, nextState }
  }

  return { status: 400, payload: { ok: false, code: 'UNKNOWN_OP', error: `unknown op: ${op}` } }
}

/** Read a JSON request body with a hard cap, so a bad client cannot grow memory. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1_000_000) throw new Error('shared state body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * `GET /dsh-skill-picker/state` → `{ ok, state }` (`state: null` before the
 * first write).
 * `PATCH /dsh-skill-picker/state` → atomic incremental op (`setWorkspacePins` /
 * `recordUsage`), incrementing `revision` and returning `409 REVISION_CONFLICT`
 * when `expectedRevision` mismatches.
 * `PUT` / `POST` → legacy `{ pinned, usage }` update (`?migrate=1` unions
 * legacy fields), never overwriting `pinnedByWorkspace` or `usageByWorkspace`.
 */
export async function handleSharedState(req, res, url, options = {}) {
  const json = (code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  // Owner admission + CSRF gate: shared state is a real write surface, so it
  // gets the same treatment as dsh-skill-scope's policy routes. Unit tests must
  // opt in explicitly (options.allowUnauthenticatedInTests).
  const admitted = admitOwnerRequest(options?.ctx, req, options ?? {})
  if (!admitted.ok) {
    json(admitted.status, { ok: false, code: admitted.code, error: admitted.error })
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!hasJsonContentType(req)) {
      json(415, {
        ok: false,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        error: 'state writes require content-type: application/json',
      })
      return
    }
    const originCheck = verifyWriteOrigin(req, url)
    if (!originCheck.ok) {
      json(originCheck.status, originCheck)
      return
    }
  }
  try {
    if (req.method === 'PATCH') {
      const body = await readJsonBody(req)
      const outcome = await enqueueStateMutation(async () => {
        const stored = await readSharedState()
        const result = applyIncrementalPatch(stored, body)
        if (result.nextState === undefined) return result
        const saved = await writeSharedStateUnlocked(result.nextState)
        return { status: 200, payload: { ok: true, state: saved } }
      })
      json(outcome.status, outcome.payload)
      return
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const incoming = await readJsonBody(req)
      const migrate = url.searchParams.get('migrate') === '1'
      const saved = await enqueueStateMutation(async () => {
        const stored = await readSharedState()
        const next = applyLegacyPut(stored, incoming, migrate)
        return writeSharedStateUnlocked(next)
      })
      json(200, { ok: true, state: saved })
      return
    }
    json(200, { ok: true, state: await readSharedState() })
  } catch (error) {
    json(500, { ok: false, error: String(error?.message ?? error) })
  }
}

/**
 * Every root a skill may live in, in the order the scanner reads them.
 * Single source of truth: `skill-ops` must not re-derive these.
 */
function allSkillRoots(cwd) {
  const roots = [userAgentsSkillsDir(), userSkillsDir()]
  if (typeof cwd === 'string' && cwd !== '') {
    roots.push(path.join(cwd, '.agents', 'skills'), path.join(cwd, '.dsh', 'skills'))
  }
  return roots
}

/**
 * `POST /dsh-skill-picker/skill` — disable / enable / reveal / uninstall /
 * restore a skill, and list the uninstall backups.
 *
 * Guards, in order:
 *
 *  1. Owner admission: `connection.admit(req)` with
 *     `peer.principal.kind === 'owner'`, fail-closed when the host admission
 *     service is absent. Plugin routes bypass the web server's auth gate, and
 *     these actions rename and move files, so anonymous access is never
 *     acceptable. Isolated unit tests opt in explicitly via
 *     `allowUnauthenticatedInTests`.
 *  2. JSON + same-origin: `content-type: application/json` and either a
 *     same-origin `Origin` / `Sec-Fetch-Site` or the custom
 *     `x-dsh-skill-picker: 1` header. A cross-site `fetch` cannot set a
 *     custom header without a CORS preflight the host does not answer.
 *  3. The `?cwd=` project root must be a registered workspace (host workspace
 *     registry), `$DSH_HOME`, or an explicitly allow-listed root — never an
 *     arbitrary path supplied by the browser.
 *  4. The target path must resolve inside a known skill root. Anything else —
 *     the root itself, a file nested inside a skill, `../..`, or an absolute
 *     path elsewhere — is refused before any filesystem call.
 *  5. Nothing is ever deleted. "Uninstall" moves the skill into
 *     `$DSH_HOME/skill-backups/` beside a manifest, and `restore` moves it back.
 */
export async function handleSkillOp(req, res, url, options = {}) {
  const json = (code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  const admitted = admitOwnerRequest(options?.ctx, req, options ?? {})
  if (!admitted.ok) {
    json(admitted.status, { ok: false, code: admitted.code, error: admitted.error })
    return
  }
  if (req.method !== 'POST') {
    json(405, { ok: false, error: 'POST only' })
    return
  }
  if (!hasJsonContentType(req)) {
    json(415, {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'skill operations require content-type: application/json',
    })
    return
  }
  const originCheck = verifyWriteOrigin(req, url)
  if (!originCheck.ok) {
    json(originCheck.status, originCheck)
    return
  }
  try {
    const body = await readJsonBody(req)
    const cwdCheck = await resolveSafeWorkspaceCwd(url.searchParams.get('cwd') ?? undefined, options)
    if (!cwdCheck.ok) {
      json(cwdCheck.status, { ok: false, code: cwdCheck.code, error: cwdCheck.error })
      return
    }
    const cwd = cwdCheck.cwd
    const roots = allSkillRoots(cwd)
    const action = String(body?.action ?? '')

    if (action === 'backups') {
      json(200, { ok: true, backups: await listSkillBackups(roots) })
      return
    }
    if (action === 'restore') {
      json(200, { ok: true, ...(await restoreSkillBackup(body?.id, roots)) })
      return
    }

    // Resolve by NAME through the host's own scan, never by a path the browser
    // supplied: the panel's primary source is the official `skills/list` RPC,
    // whose DTO is not guaranteed to carry a filesystem path — and a name the
    // host looks up itself cannot point outside the skill roots at all.
    const name = String(body?.name ?? '')
    if (name === '') {
      json(400, { ok: false, error: 'name is required' })
      return
    }
    const known = (await scanSkills(cwd)).find((skill) => skill.name === name)
    if (known === undefined) {
      json(404, { ok: false, error: `no skill named "${name}"` })
      return
    }
    const target = resolveSkillPath(known.path, roots)
    if (target === undefined) {
      json(403, { ok: false, error: 'that skill lives outside the skill roots' })
      return
    }

    const syncSourceKey = await sourceKeyForSkillPath(target, cwd)

    if (action === 'disable') {
      if (syncSourceKey !== undefined) {
        await setSkillsManagerSkillEnabled(syncSourceKey, known.name, false)
        json(200, { ok: true, entry: known.entry, disabled: true, syncedToSkillsManager: true })
        return
      }
      json(200, { ok: true, ...(await setSkillDisabled(target, true)) })
      return
    }
    if (action === 'enable') {
      if (syncSourceKey !== undefined) {
        await setSkillsManagerSkillEnabled(syncSourceKey, known.name, true)
        if (known.entry === DISABLED_ENTRY) {
          const restored = await setSkillDisabled(target, false)
          json(200, { ok: true, ...restored, syncedToSkillsManager: true })
          return
        }
        json(200, { ok: true, entry: known.entry, disabled: false, syncedToSkillsManager: true })
        return
      }
      json(200, { ok: true, ...(await setSkillDisabled(target, false)) })
      return
    }
    if (action === 'reveal') {
      json(200, { ok: true, revealed: revealSkill(target) })
      return
    }
    if (action === 'uninstall') {
      json(200, { ok: true, ...(await uninstallSkill(target)) })
      return
    }
    json(400, { ok: false, error: `unknown action: ${action}` })
  } catch (error) {
    json(500, { ok: false, error: String(error?.message ?? error) })
  }
}

/**
 * Parsed metadata cache for workflow files: directory -> (absolute file ->
 * { fingerprint, summary }). A workflow JSON is only read and parsed again when
 * its stat fingerprint (mtime, size, ctime) changes; unchanged files are served
 * from memory. The directory is still listed and every entry stat'ed on each
 * scan, and entries that disappeared are dropped, so edits, new files and
 * deletions are picked up on the next request exactly as before. Historically
 * every request re-read and re-parsed the whole directory (~480 KB / 31 files
 * on the reference machine), which is pure duplicate work for the common case.
 */
const workflowScanCaches = new Map()

function workflowFingerprint(info) {
  return `${info.mtimeMs}:${info.size}:${info.ctimeMs}`
}

function summarizeWorkflow(name, file, workflow) {
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : []
  const keywords = [...new Set(nodes.flatMap((node) => [node?.data?.label, node?.data?.description])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim().slice(0, 120)))].slice(0, 20)
  return {
    name, file, workflowId: typeof workflow?.workflowId === 'string' ? workflow.workflowId : null, nodeCount: nodes.length,
    ...(typeof workflow?.description === 'string' && workflow.description.trim()
      ? { description: workflow.description.trim() } : {}),
    keywords,
    isTest: /^verify-/i.test(name) || /^\d+$/.test(name),
  }
}

async function scanWorkflows(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') {
      workflowScanCaches.delete(dir)
      return []
    }
    throw error
  }
  let cache = workflowScanCaches.get(dir)
  if (cache === undefined) {
    cache = new Map()
    workflowScanCaches.set(dir, cache)
  }
  const seen = new Set()
  // Stat and (only when needed) read all entries concurrently: the old
  // sequential loop paid one filesystem round-trip per file on a cold cache.
  const scanned = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith('.json')) return null
    const file = path.join(dir, entry.name)
    seen.add(file)
    let info
    try {
      info = await lstat(file)
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    if (!info.isFile()) return null
    const fingerprint = workflowFingerprint(info)
    const cached = cache.get(file)
    let summary
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      summary = cached.summary
    } else {
      let workflow
      try {
        workflow = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if (error instanceof SyntaxError || error.code === 'ENOENT') {
          cache.delete(file)
          return null
        }
        throw error
      }
      summary = summarizeWorkflow(entry.name.slice(0, -5), entry.name, workflow)
      cache.set(file, { fingerprint, summary })
    }
    return { ...summary, mtimeMs: info.mtimeMs, updatedAt: new Date(info.mtimeMs).toISOString() }
  }))
  for (const file of cache.keys()) {
    if (!seen.has(file)) cache.delete(file)
  }
  return scanned.filter(Boolean)
    .sort((a, b) => Number(a.isTest) - Number(b.isTest) || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
}

/** Admit a host-verified handler peer; only a live owner is accepted. */
function admitWorkflowsPeer(peer) {
  if (!peer || typeof peer !== 'object' || peer.principal?.kind !== 'owner') {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_REQUIRED',
      error: `Owner peer required, got "${String(peer?.principal?.kind)}".`,
    }
  }
  if (peer.signal?.aborted !== false) {
    return {
      ok: false,
      status: 401,
      code: 'PEER_INACTIVE',
      error: 'Host-verified peer is invalid or no longer active.',
    }
  }
  return { ok: true, peer }
}

/**
 * Mount the skills route and the prompt section.
 * @param ctx - context carrying webServer and systemPrompt.
 */
export function apply(ctx, config = {}) {
  const routeOptions = {
    ctx,
    connectionCtx: undefined,
    allowUnauthenticatedInTests: config?.allowUnauthenticatedInTests === true,
    allowedCwdRoots: config?.allowedCwdRoots,
    workspaceRegistryPath: config?.workspaceRegistryPath,
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['connection'], (connCtx) => {
      routeOptions.connectionCtx = connCtx
      return () => {
        if (routeOptions.connectionCtx === connCtx) routeOptions.connectionCtx = undefined
      }
    })
  }
  ctx.effect(() => {
    const handler = async (req, res, peer) => {
      try {
        const url = new URL(req.url ?? '/', 'http://dsh')
        if (url.pathname === '/dsh-skill-picker/state') {
          await handleSharedState(req, res, url, routeOptions)
          return
        }
        if (url.pathname === '/dsh-skill-picker/skill') {
          await handleSkillOp(req, res, url, routeOptions)
          return
        }
        if (url.pathname === '/dsh-skill-picker/workflows') {
          // New hosts verify the peer before dispatch and pass it as the
          // handler's third argument. Trust that peer only when it is the
          // owner and its connection is still live; never re-admit it through
          // `connection.admit`. Older hosts pass no peer, so keep the legacy
          // admission path for them.
          const admitted = peer === undefined
            ? admitOwnerRequest(ctx, req, routeOptions)
            : admitWorkflowsPeer(peer)
          if (!admitted.ok) {
            res.writeHead(admitted.status, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, code: admitted.code, error: admitted.error }))
            return
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD' })
            res.end(JSON.stringify({ ok: false, error: 'GET and HEAD only' }))
            return
          }
          const workflows = await scanWorkflows(config.workflowsDir ?? path.join(dshHome(), 'workflow-lite', 'workflows'))
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, workflows }))
          return
        }
        // The listing route is read-only, but a ?cwd= path is still a
        // filesystem probe: admit the owner, then ignore (rather than echo) an
        // unregistered root so the panel degrades to user-level skills.
        const admitted = admitOwnerRequest(ctx, req, routeOptions)
        if (!admitted.ok) {
          res.writeHead(admitted.status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, code: admitted.code, error: admitted.error }))
          return
        }
        const cwdParam = url.searchParams.get('cwd') ?? undefined
        const cwdCheck = await resolveSafeWorkspaceCwd(cwdParam, routeOptions)
        const skills = await scanSkills(cwdCheck.ok ? cwdCheck.cwd : undefined)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          ok: true,
          complete: true,
          skills,
          ...(cwdCheck.ok ? {} : { cwdRejected: true, cwdCode: cwdCheck.code, cwdError: cwdCheck.error }),
        }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
      }
    }
    return ctx.webServer.register({ kind: 'prefix', path: '/dsh-skill-picker', handler })
  }, 'dsh-skill-picker: routes')

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:skill-picker',
    order: SECTION_ORDER,
    text: SKILL_PICKER_GUIDANCE,
  }), 'dsh-skill-picker: prompt section')

  // The `/` enhancement no longer edits official files.
  //
  // Since v0.5.15 it takes over the LIVE trigger source at runtime, which does
  // everything the old file patch did (skill group first, fuzzy+pinyin matching,
  // usage tracking) without touching a single file. The patch is therefore
  // redundant — and a modified copy of an official package is confusing in its
  // own right: it made the desktop and web profiles disagree about one shared
  // file, and it is what made "is this the original?" impossible to answer.
  //
  // So the default is now to RESTORE our own patch (from the `.bak` it made).
  // Set DSH_SKILL_PICKER_FILE_PATCH=1 to fall back to the old behaviour on a
  // kernel whose trigger registry has no live sources to take over.
  ctx.effect(() => {
    const enabled = process.env.DSH_SKILL_PICKER_FILE_PATCH === '1'
    const task = enabled
      ? healUiSkillPatches().then((report) => reportUiSkillPatches(report))
      : revertUiSkillPatches().then((report) => {
        if (report.restored.length > 0) {
          console.log('[dsh-skill-picker] ui-skill patch retired; restored original file(s):',
            report.restored.join(', '))
        }
        if (report.errors.length > 0) {
          console.warn('[dsh-skill-picker] ui-skill restore errors:', JSON.stringify(report.errors))
        }
      })
    task.catch((error) => {
      console.warn('[dsh-skill-picker] ui-skill patch failed:', error)
    })
    return () => {}
  }, 'dsh-skill-picker: ui-skill self-heal patch')
}
