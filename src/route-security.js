/**
 * Owner-authenticated route guard + workspace-root validation for
 * `dsh-skill-picker`'s host routes.
 *
 * Security model (kept in lockstep with `dsh-skill-scope/src/routes.js`):
 * - `/dsh-skill-picker/skill` and every write to `/dsh-skill-picker/state`
 *   require `connection.admit(req)` plus `peer.principal.kind === 'owner'`,
 *   fail-closed (503) when the host admission service is unavailable.
 * - Unit tests that drive a handler without a host context must opt in with
 *   `allowUnauthenticatedInTests: true` — never the default.
 * - Writes must be JSON (`content-type: application/json`) and same-origin or
 *   carry the `x-dsh-skill-picker: 1` custom header, which a cross-site page
 *   cannot set without a CORS preflight the host does not answer.
 * - A `?cwd=` root must be a registered workspace (the host's workspace
 *   registry), `$DSH_HOME`, or an explicitly allow-listed root. Any other path
 *   is refused before it reaches the filesystem scanner.
 *
 * @module dsh-skill-picker/route-security
 */

import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { dshHome } from './patch-ui-skill.js'

/** Custom header identifying the picker's own browser bundle. */
export const CLIENT_HEADER = 'x-dsh-skill-picker'

/** Seconds the parsed workspace registry stays cached. */
const WORKSPACE_REGISTRY_TTL_MS = 5000

let registryCache = { key: '', at: 0, roots: [] }

function safeGetService(ctx, serviceName) {
  if (!ctx || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(serviceName)
    } catch {
      return undefined
    }
  }
  try {
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

/** Read one request header case-insensitively (Node `IncomingMessage` or `Headers`). */
export function readHeader(req, name) {
  if (!req || !req.headers) return ''
  const target = name.toLowerCase()
  const headers = req.headers
  if (typeof headers.get === 'function') {
    return String(headers.get(target) ?? '').trim()
  }
  const raw = headers[target]
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim()
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * Enforce owner admission via `connection.admit(req)` fail-closed.
 *
 * @returns `{ ok: true, peer }` or `{ ok: false, status, code, error }`.
 */
export function admitOwnerRequest(ctx, req, options = {}) {
  const connection = safeGetService(options?.connectionCtx, 'connection') ?? safeGetService(ctx, 'connection')
  if (!connection || typeof connection.admit !== 'function') {
    if (options.allowUnauthenticatedInTests === true) {
      return { ok: true, peer: { principal: { kind: 'owner' } } }
    }
    return {
      ok: false,
      status: 503,
      code: 'CONNECTION_AUTH_UNAVAILABLE',
      error: 'Host connection admission service is unavailable (fail-closed).',
    }
  }

  let admission
  try {
    admission = connection.admit(req)
  } catch (error) {
    return {
      ok: false,
      status: 403,
      code: 'ADMISSION_FAILED',
      error: `Connection admission failed: ${String(error?.message ?? error)}`,
    }
  }

  if (!admission || typeof admission !== 'object' || 'rejection' in admission) {
    const status = Number.isInteger(admission?.rejection) ? admission.rejection : 401
    return {
      ok: false,
      status,
      code: status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
      error: status === 403 ? 'Connection admission rejected request (403).' : 'Owner authentication required (401).',
    }
  }

  const principalKind = admission.peer?.principal?.kind
  if (principalKind !== 'owner') {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_REQUIRED',
      error: `Owner principal required, got "${String(principalKind)}".`,
    }
  }

  return { ok: true, peer: admission.peer }
}

/** Whether the request declares a JSON body (`application/json`, optional charset). */
export function hasJsonContentType(req) {
  const raw = readHeader(req, 'content-type').toLowerCase()
  if (raw === '') return false
  const [mediaType] = raw.split(';')
  return mediaType.trim() === 'application/json'
}

/**
 * Enforce same-origin (`Origin` / `Sec-Fetch-Site`) OR the custom picker
 * header on every state-changing request.
 */
export function verifyWriteOrigin(req, url) {
  const secFetchSite = readHeader(req, 'sec-fetch-site').toLowerCase()
  if (secFetchSite === 'cross-site') {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_REQUIRED',
      error: 'Cross-site request to a picker write endpoint rejected.',
    }
  }

  const pickerHdr = readHeader(req, CLIENT_HEADER)
  const scopeHdr = readHeader(req, 'x-dsh-skill-scope')
  if (pickerHdr === '1' || scopeHdr === '1') {
    return { ok: true }
  }

  const origin = readHeader(req, 'origin')
  const requestHost = (readHeader(req, 'host') || url?.host || '').toLowerCase()
  if (origin) {
    if (origin.toLowerCase() === 'null') {
      return {
        ok: false,
        status: 403,
        code: 'CSRF_ORIGIN_REQUIRED',
        error: 'Null Origin rejected for picker writes.',
      }
    }
    let originHost = ''
    try {
      originHost = new URL(origin).host.toLowerCase()
    } catch {
      originHost = ''
    }
    if (!originHost || !requestHost || originHost !== requestHost) {
      return {
        ok: false,
        status: 403,
        code: 'CSRF_ORIGIN_REQUIRED',
        error: 'Origin host mismatch on picker write.',
      }
    }
    if (secFetchSite && secFetchSite !== 'same-origin') {
      return {
        ok: false,
        status: 403,
        code: 'CSRF_ORIGIN_REQUIRED',
        error: 'Sec-Fetch-Site must be same-origin.',
      }
    }
    return { ok: true }
  }

  if (secFetchSite === 'same-origin') {
    return { ok: true }
  }

  return {
    ok: false,
    status: 403,
    code: 'CSRF_ORIGIN_REQUIRED',
    error: 'Picker writes require a same-origin Origin/Sec-Fetch-Site or x-dsh-skill-picker: 1 header.',
  }
}

/** Compare path identity (case-insensitive on Windows, like the rest of the plugin). */
function pathIdentity(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether `child` is `parent` itself or lives inside it. */
export function isPathInside(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string') return false
  if (child === '' || parent === '') return false
  const rel = path.relative(pathIdentity(parent), pathIdentity(child))
  if (rel === '') return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Read the host's registered workspace roots from
 * `$DSH_HOME/storages/workspace.json` (`tables.workspaces` rows carry `path`).
 * Tolerant about the table name so a kernel rename degrades to "no roots"
 * instead of throwing. Cached for `WORKSPACE_REGISTRY_TTL_MS`.
 */
export async function readRegisteredWorkspaceRoots({ registryPath } = {}) {
  const file = registryPath ?? path.join(dshHome(), 'storages', 'workspace.json')
  let info
  try {
    info = await stat(file)
  } catch {
    return []
  }
  const key = `${file}:${info.mtimeMs}:${info.size}`
  if (registryCache.key === key && Date.now() - registryCache.at < WORKSPACE_REGISTRY_TTL_MS) {
    return registryCache.roots
  }
  let roots = []
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const tables = parsed?.tables && typeof parsed.tables === 'object' ? parsed.tables : {}
    const collect = (value) => {
      if (!value || typeof value !== 'object') return
      if (Array.isArray(value)) {
        for (const row of value) collect(row)
        return
      }
      if (typeof value.path === 'string' && value.path.trim() !== '') {
        roots.push(path.resolve(value.path))
        return
      }
      for (const row of Object.values(value)) collect(row)
    }
    collect(tables.workspaces)
  } catch {
    roots = []
  }
  const unique = [...new Set(roots)]
  registryCache = { key, at: Date.now(), roots: unique }
  return unique
}

function splitRootList(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
  if (typeof value !== 'string' || value.trim() === '') return []
  return value.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean)
}

/**
 * Resolve and validate the `?cwd=` project root a picker request carries.
 *
 * Allowed: omitted/empty (user-level roots only), a registered workspace (or a
 * directory inside one), `$DSH_HOME`, or `options.allowedCwdRoots` /
 * `DSH_SKILL_PICKER_ALLOWED_CWDS`. Everything else is refused.
 *
 * @returns `{ ok: true, cwd?: string }` or `{ ok: false, status, code, error }`.
 */
export async function resolveSafeWorkspaceCwd(cwd, options = {}) {
  if (cwd === undefined || cwd === null || cwd === '') return { ok: true, cwd: undefined }
  if (typeof cwd !== 'string') {
    return { ok: false, status: 400, code: 'INVALID_CWD', error: 'cwd must be a string path.' }
  }
  const raw = cwd.trim()
  if (raw === '') return { ok: true, cwd: undefined }
  if (raw.includes('\0')) {
    return { ok: false, status: 400, code: 'INVALID_CWD', error: 'cwd contains a NUL byte.' }
  }
  if (raw.split(/[\\/]+/).includes('..')) {
    return { ok: false, status: 403, code: 'UNSAFE_CWD', error: 'cwd must not contain ".." segments.' }
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, status: 403, code: 'UNSAFE_CWD', error: 'cwd must be an absolute path.' }
  }
  const resolved = path.resolve(raw)
  if (resolved === path.parse(resolved).root) {
    return { ok: false, status: 403, code: 'UNSAFE_CWD', error: 'A filesystem root is not a workspace.' }
  }

  let canonical
  try {
    const info = await stat(resolved)
    if (!info.isDirectory()) {
      return { ok: false, status: 400, code: 'INVALID_CWD', error: `cwd is not a directory: ${resolved}` }
    }
    canonical = await realpath(resolved)
  } catch {
    return { ok: false, status: 400, code: 'INVALID_CWD', error: `cwd does not exist: ${resolved}` }
  }

  const configured = [
    ...splitRootList(options.allowedCwdRoots),
    ...splitRootList(process.env.DSH_SKILL_PICKER_ALLOWED_CWDS),
  ]
  const registered = options.workspaceRoots
    ?? await readRegisteredWorkspaceRoots({ registryPath: options.workspaceRegistryPath })
  const roots = []
  for (const candidate of [...registered, ...configured, options.dshHomeDir ?? dshHome()]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    roots.push(path.resolve(candidate))
    try {
      roots.push(await realpath(candidate))
    } catch {
      // A root that does not exist yet still counts by its declared path.
    }
  }

  const allowed = roots.some((root) => isPathInside(canonical, root))
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      code: 'UNSAFE_CWD',
      error: `cwd is not a registered workspace or an allow-listed root: ${canonical}`,
    }
  }
  return { ok: true, cwd: canonical }
}
