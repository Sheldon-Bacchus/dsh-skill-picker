/**
 * P0-4 regression: owner admission, JSON/CSRF gates, and cwd allow-listing for
 * the picker's mutating host routes.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { handleSharedState, handleSkillOp } from '../src/index.js'
import {
  admitOwnerRequest,
  isPathInside,
  resolveSafeWorkspaceCwd,
} from '../src/route-security.js'

const JSON_HEADERS = { 'content-type': 'application/json' }

async function withServer(handler, run) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handler(req, res, url)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('P0-4: owner admission fails closed and requires principal.kind === "owner"', () => {
  const req = { headers: {} }

  const unavailable = admitOwnerRequest(undefined, req)
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.code, 'CONNECTION_AUTH_UNAVAILABLE')

  assert.equal(admitOwnerRequest(undefined, req, { allowUnauthenticatedInTests: true }).ok, true)

  const nonOwner = { get: () => ({ admit: () => ({ peer: { principal: { kind: 'user' } } }) }) }
  const denied = admitOwnerRequest(nonOwner, req)
  assert.equal(denied.status, 403)
  assert.equal(denied.code, 'OWNER_REQUIRED')

  const anonymous = { get: () => ({ admit: () => ({ peer: { principal: { kind: undefined } } }) }) }
  assert.equal(admitOwnerRequest(anonymous, req).status, 403)

  const rejected = { get: () => ({ admit: () => ({ rejection: 401 }) }) }
  assert.equal(admitOwnerRequest(rejected, req).status, 401)

  const owner = { get: () => ({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }) }
  assert.equal(admitOwnerRequest(owner, req).ok, true)

  const strictCtx = { get: () => undefined }
  assert.equal(admitOwnerRequest(strictCtx, req, { connectionCtx: owner }).ok, true)
})

test('P0-4: /state refuses unauthenticated, non-JSON, and cross-site writes', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'sw-p04-state-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  try {
    // No admission options at all -> fail closed before touching state.
    await withServer(
      (req, res, url) => handleSharedState(req, res, url),
      async (base) => {
        const res = await fetch(`${base}/dsh-skill-picker/state`)
        assert.equal(res.status, 503)
        assert.equal((await res.json()).code, 'CONNECTION_AUTH_UNAVAILABLE')
      },
    )

    const options = { allowUnauthenticatedInTests: true }
    await withServer(
      (req, res, url) => handleSharedState(req, res, url, options),
      async (base) => {
        const endpoint = `${base}/dsh-skill-picker/state`
        assert.equal((await fetch(endpoint)).status, 200)

        const missingType = await fetch(endpoint, {
          method: 'PATCH',
          headers: { 'x-dsh-skill-picker': '1' },
          body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'w', pinned: [] }),
        })
        assert.equal(missingType.status, 415)

        const noOrigin = await fetch(endpoint, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'w', pinned: [] }),
        })
        assert.equal(noOrigin.status, 403)
        assert.equal((await noOrigin.json()).code, 'CSRF_ORIGIN_REQUIRED')

        const crossSite = await fetch(endpoint, {
          method: 'PATCH',
          headers: { ...JSON_HEADERS, 'sec-fetch-site': 'cross-site' },
          body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'w', pinned: [] }),
        })
        assert.equal(crossSite.status, 403)

        const accepted = await fetch(endpoint, {
          method: 'PATCH',
          headers: { ...JSON_HEADERS, 'x-dsh-skill-picker': '1' },
          body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'w', pinned: ['a'] }),
        })
        assert.equal(accepted.status, 200)
        assert.deepEqual((await accepted.json()).state.pinnedByWorkspace.w, ['a'])

        // A same-origin Origin is the other accepted CSRF proof.
        const sameOrigin = await fetch(endpoint, {
          method: 'PATCH',
          headers: { ...JSON_HEADERS, origin: base, 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ op: 'recordUsage', workspaceKey: 'w', name: 'a', now: 1 }),
        })
        assert.equal(sameOrigin.status, 200)
      },
    )
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('P0-4: cwd must be absolute, traversal-free, existing, and inside an allowed root', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'sw-p04-cwd-'))
  const allowed = path.join(tmpRoot, 'allowed-workspace')
  const nested = path.join(allowed, 'packages', 'app')
  const outside = path.join(tmpRoot, 'outside')
  const dshHomeDir = path.join(tmpRoot, 'dsh-home')
  await mkdir(nested, { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(dshHomeDir, { recursive: true })
  const options = { allowedCwdRoots: [allowed], workspaceRoots: [], dshHomeDir }

  try {
    assert.equal((await resolveSafeWorkspaceCwd(undefined, options)).ok, true)

    const relative = await resolveSafeWorkspaceCwd('relative/path', options)
    assert.equal(relative.status, 403)
    assert.equal(relative.code, 'UNSAFE_CWD')

    const traversal = await resolveSafeWorkspaceCwd(path.join(allowed, '..', 'outside'), options)
    assert.equal(traversal.status, 403)

    const rootOfDrive = await resolveSafeWorkspaceCwd(path.parse(allowed).root, options)
    assert.equal(rootOfDrive.status, 403)

    const missing = await resolveSafeWorkspaceCwd(path.join(allowed, 'does-not-exist'), options)
    assert.equal(missing.status, 400)

    const escaped = await resolveSafeWorkspaceCwd(outside, options)
    assert.equal(escaped.status, 403)
    assert.equal(escaped.code, 'UNSAFE_CWD')

    const inside = await resolveSafeWorkspaceCwd(nested, options)
    assert.equal(inside.ok, true)
    assert.equal(inside.cwd, await realpath(nested))

    assert.equal(isPathInside(nested, allowed), true)
    assert.equal(isPathInside(outside, allowed), false)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('P0-4: /skill requires owner+JSON+CSRF and refuses an unregistered cwd', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'sw-p04-home-'))
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'sw-p04-skill-'))
  const workspace = path.join(tmpRoot, 'workspace')
  const otherWorkspace = path.join(tmpRoot, 'other')
  const prevHome = process.env.DSH_HOME
  const prevAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = tmpHome
  process.env.DSH_AGENTS_HOME = path.join(tmpHome, 'agents')
  try {
    await mkdir(path.join(workspace, '.dsh', 'skills', 'alpha'), { recursive: true })
    await writeFile(
      path.join(workspace, '.dsh', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha\n---\nBody\n',
      'utf8',
    )
    await mkdir(otherWorkspace, { recursive: true })

    const options = { allowUnauthenticatedInTests: true, allowedCwdRoots: [workspace], workspaceRoots: [] }
    await withServer(
      (req, res, url) => handleSkillOp(req, res, url, options),
      async (base) => {
        const endpoint = (cwd) => `${base}/dsh-skill-picker/skill?cwd=${encodeURIComponent(cwd)}`
        const body = JSON.stringify({ action: 'disable', name: 'alpha' })

        const unregistered = await fetch(endpoint(otherWorkspace), {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-dsh-skill-picker': '1' },
          body,
        })
        assert.equal(unregistered.status, 403)
        assert.equal((await unregistered.json()).code, 'UNSAFE_CWD')

        const traversal = await fetch(endpoint(`${workspace}\\..\\other`), {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-dsh-skill-picker': '1' },
          body,
        })
        assert.equal(traversal.status, 403)

        const missingType = await fetch(endpoint(workspace), {
          method: 'POST',
          headers: { 'x-dsh-skill-picker': '1' },
          body,
        })
        assert.equal(missingType.status, 415)

        const noCsrf = await fetch(endpoint(workspace), {
          method: 'POST',
          headers: JSON_HEADERS,
          body,
        })
        assert.equal(noCsrf.status, 403)

        const disabled = await fetch(endpoint(workspace), {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-dsh-skill-picker': '1' },
          body,
        })
        assert.equal(disabled.status, 200)
        const payload = await disabled.json()
        assert.equal(payload.ok, true)
        assert.equal(payload.disabled, true)
        assert.equal(payload.syncedToSkillsManager, true)
        // The cwd-resolved project root produced the manager source key, so the
        // disable landed in the manager state instead of renaming SKILL.md.
        const managerState = JSON.parse(
          await readFile(path.join(tmpHome, 'skills-manager', 'state.json'), 'utf8'),
        )
        const disabledNames = Object.values(managerState.disabledSkills ?? {}).flat()
        assert.ok(disabledNames.includes('alpha'))
      },
    )

    // Owner admission is enforced for this route too (not just CSRF).
    await withServer(
      (req, res, url) => handleSkillOp(req, res, url, { allowedCwdRoots: [workspace], workspaceRoots: [] }),
      async (base) => {
        const res = await fetch(`${base}/dsh-skill-picker/skill?cwd=${encodeURIComponent(workspace)}`, {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-dsh-skill-picker': '1' },
          body: JSON.stringify({ action: 'backups' }),
        })
        assert.equal(res.status, 503)
      },
    )
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = prevAgents
    await rm(tmpHome, { recursive: true, force: true })
    await rm(tmpRoot, { recursive: true, force: true })
  }
})
