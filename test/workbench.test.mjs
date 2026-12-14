import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  handleSharedState,
  normalizeSharedState,
  normalizeWorkspaceKey,
  readSharedState,
  scanSkills,
  writeSharedState,
} from '../src/index.js'
import {
  __resetSharedStateForTests,
  PINNED_BY_WS_KEY,
  PINNED_KEY,
  getSessionWorkspaceKey,
  getWorkspacePinned,
  getWorkspaceUsage,
  normalizeWorkspaceKey as normalizeClientWorkspaceKey,
  recordWorkspaceUsage,
  setSessionWorkspaceKey,
  setWorkspacePins,
} from '../src/client/shared-state.js'
import {
  loadTierConfig,
  rollbackTierMigration,
  runTierMigration,
  transformSkillFrontmatter,
} from '../scripts/apply-skill-tiers.mjs'
import {
  buildMcpSlashCandidates,
  classifyMcpServerTools,
  clearMcpCatalogCache,
  fetchMcpSlashCatalog,
  filterMcpCandidates,
  formatMcpToolStatusLabel,
  grantMcpSessionTool,
  installMcpSlashSource,
  revokeMcpSessionTool,
} from '../src/client/mcp-slash-source.js'
import {
  __resetSlashStateForTests,
  invalidateSlashSkillCache,
  wrapSkillSource,
} from '../src/client/slash-source.js'
import { installSkillsManagerBridge } from '../src/client/skills-manager-bridge-core.js'
import {
  clearSessionWorkspaceCache,
  createSessionRaceGuard,
  fetchBorrowableSkills,
  fetchSessionWorkspaceId,
  fetchSkillBundles,
  filterActiveSkills,
  grantBorrowableSkill,
  loadSessionSkills,
  revokeBorrowableSkill,
} from '../src/client/skill-scope-client.js'

test('scanSkills includes B-tier skills with modelInvocable: false and A-tier with modelInvocable: true', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'sw-scan-'))
  const prevHome = process.env.DSH_HOME
  const prevAgents = process.env.DSH_AGENTS_HOME
  try {
    process.env.DSH_HOME = tmpHome
    process.env.DSH_AGENTS_HOME = path.join(tmpHome, 'agents-empty')
    const skillsRoot = path.join(tmpHome, 'skills')
    await mkdir(path.join(skillsRoot, 'alpha-tier-a'), { recursive: true })
    await mkdir(path.join(skillsRoot, 'beta-tier-b'), { recursive: true })
    await mkdir(path.join(skillsRoot, 'hidden-user'), { recursive: true })

    await writeFile(
      path.join(skillsRoot, 'alpha-tier-a', 'SKILL.md'),
      '---\nname: alpha-tier-a\ndescription: A tier skill\n---\nBody\n',
      'utf8',
    )
    await writeFile(
      path.join(skillsRoot, 'beta-tier-b', 'SKILL.md'),
      '---\nname: beta-tier-b\ndescription: B tier skill\ndisable-model-invocation: true\n---\nBody\n',
      'utf8',
    )
    await writeFile(
      path.join(skillsRoot, 'hidden-user', 'SKILL.md'),
      '---\nname: hidden-user\ndescription: Hidden\nuser-invocable: false\n---\nBody\n',
      'utf8',
    )

    const listed = await scanSkills()
    assert.equal(listed.length, 2)
    assert.deepEqual(
      listed.map((s) => ({ name: s.name, modelInvocable: s.modelInvocable })),
      [
        { name: 'alpha-tier-a', modelInvocable: true },
        { name: 'beta-tier-b', modelInvocable: false },
      ],
    )
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = prevAgents
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('skill-tiers config and apply-skill-tiers migration are valid, idempotent, and reversible', async () => {
  const config = await loadTierConfig()
  assert.equal(config.version, 1)
  assert.equal(config.maxGlobalSkills, 20)
  assert.equal(config.globalWhitelist.length, 18)
  assert.ok(config.globalWhitelist.length <= config.maxGlobalSkills)

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sw-tiers-'))
  try {
    const skillsDir = path.join(tmpDir, 'skills')
    const backupRoot = path.join(tmpDir, 'backups')
    await mkdir(path.join(skillsDir, 'speckit-plan'), { recursive: true })
    await mkdir(path.join(skillsDir, 'ppt-master'), { recursive: true })

    const origA = '---\nname: speckit-plan\ndescription: Plan\n---\nBody\n'
    const origB = '---\nname: ppt-master\ndescription: PPT\n---\nBody\n'
    await writeFile(path.join(skillsDir, 'speckit-plan', 'SKILL.md'), origA, 'utf8')
    await writeFile(path.join(skillsDir, 'ppt-master', 'SKILL.md'), origB, 'utf8')

    const dry = await runTierMigration({ mode: 'dry-run', skillsDir, backupRoot })
    assert.equal(dry.tierACount, 1)
    assert.equal(dry.tierBCount, 1)
    assert.equal(dry.changedCount, 1)

    const applied = await runTierMigration({ mode: 'apply', skillsDir, backupRoot })
    assert.equal(applied.changedCount, 1)
    assert.ok(applied.backupDir)

    const updatedB = await readFile(path.join(skillsDir, 'ppt-master', 'SKILL.md'), 'utf8')
    assert.match(updatedB, /disable-model-invocation:\s*true/)
    assert.doesNotMatch(updatedB, /user-invocable:\s*false/)
    assert.doesNotMatch(updatedB, /disableModelInvocation|modelInvocable|userInvocable/)

    const secondPass = await runTierMigration({ mode: 'apply', skillsDir, backupRoot })
    assert.equal(secondPass.changedCount, 0)
    assert.equal(secondPass.backupDir, null)

    const rolled = await rollbackTierMigration(applied.backupDir, skillsDir)
    assert.equal(rolled.restoredCount, 1)
    const restoredB = await readFile(path.join(skillsDir, 'ppt-master', 'SKILL.md'), 'utf8')
    assert.equal(restoredB, origB)

    const fmCheck = transformSkillFrontmatter(origB, { tier: 'B', fallbackName: 'ppt-master' })
    assert.equal(fmCheck.changed, true)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('mcp-slash-source matches Chinese/pinyin/English, inserts /mcp <target>, and isolates registerSource errors', async () => {
  clearMcpCatalogCache()
  const prevFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      assert.match(String(url), /\/mcp-connector\/slash-catalog\?sessionId=sess_1/)
      return new Response(
        JSON.stringify({
          ok: true,
          sessionId: 'sess_1',
          groups: [
            { alias: '@影视', label: '影视创作', servers: ['tmdb', 'film-studio'] },
          ],
          servers: [
            {
              connectionKey: 'conn_tmdb',
              serverName: 'tmdb',
              name: 'TMDB 影视库',
              injectionMode: 'session',
              enabled: true,
              activeToolCount: 0,
              totalToolCount: 6,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const catalog = await fetchMcpSlashCatalog('sess_1', { force: true })
    assert.equal(catalog.ok, true)
    const candidates = buildMcpSlashCandidates(catalog)

    const byPinyin = filterMcpCandidates(candidates, 'ys')
    assert.ok(byPinyin.some((c) => c.target === '@影视'))

    const byServer = filterMcpCandidates(candidates, 'tmdb')
    assert.ok(byServer.some((c) => c.target === 'tmdb'))

    const byDrop = filterMcpCandidates(candidates, 'drop')
    assert.ok(byDrop.some((c) => c.target === 'drop'))

    // Out-of-workspace @领域 groups with 0 visible enabled servers must be omitted from /mcp candidates
    const researchCandidates = buildMcpSlashCandidates({
      ok: true,
      groups: [
        { alias: '@影视', label: '影视创作', servers: ['tmdb', 'film-studio'] },
        { alias: '@科研', label: '科研文献', servers: ['pubmed', 'biomcp'] },
        { alias: '@媒体', label: '媒体与素材', servers: ['rsshub', 'yt-dlp'] },
      ],
      servers: [
        { connectionKey: 'json-pubmed', serverName: 'pubmed', name: 'PubMed', enabled: true, injectionMode: 'session', activeToolCount: 0, totalToolCount: 3 },
      ],
    })
    assert.ok(researchCandidates.some((c) => c.target === '@科研'))
    assert.equal(researchCandidates.some((c) => c.target === '@影视'), false)
    assert.equal(researchCandidates.some((c) => c.target === '@媒体'), false)

    let registeredSource = null
    const dispose = installMcpSlashSource({
      registerSource(src) {
        registeredSource = src
        return () => {}
      },
    })
    assert.equal(registeredSource.trigger, '/')
    assert.equal(registeredSource.name, 'mcp')
    assert.equal(registeredSource.order, 1)

    const items = await registeredSource.candidates({ sessionId: 'sess_1' }, { query: '影视' })
    assert.ok(items.length >= 1)
    assert.deepEqual(registeredSource.onPick({ candidate: items[0] }), { text: '/mcp @影视 ' })
    dispose()

    // Error isolation: throwing registerSource must not throw out of installMcpSlashSource
    const noopDispose = installMcpSlashSource({
      registerSource() {
        throw new Error('duplicate source')
      },
    })
    assert.equal(typeof noopDispose, 'function')
  } finally {
    globalThis.fetch = prevFetch
    clearMcpCatalogCache()
  }
})

test('built lib/client.js preserves __ModuleLoader__ handshake and drag exclusion', async () => {
  const clientCode = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(clientCode.startsWith("window.__ModuleLoader__.load({ id: 'dsh-skill-picker'"))
  assert.ok(clientCode.includes('return module.exports; } });'))
  assert.ok(clientCode.includes('data-window-drag-exclude'))
  assert.ok(clientCode.includes('/dsh-skill-scope/borrowable'))
  assert.ok(clientCode.includes('/dsh-skill-scope/session'))
  assert.ok(clientCode.includes('/dsh-skill-scope/bundles'))
  assert.ok(clientCode.includes('/dsh-skill-scope/grant'))
  assert.ok(clientCode.includes('/dsh-skill-scope/revoke'))
  assert.ok(clientCode.includes('setWorkspacePins'))
  assert.ok(clientCode.includes('/mcp-connector/session-tool-grant'))
  assert.ok(clientCode.includes('/mcp-connector/session-tool-revoke'))
})

test('loadSessionSkills fails closed without falling back to /dsh-skill-picker/skills', async () => {
  const prevFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    throw new Error('fetch should not be called')
  }
  try {
    const noSession = await loadSessionSkills({
      sessionId: '',
      listSkills: async () => [{ name: 'should-not-load' }],
    })
    assert.equal(noSession.ok, false)
    assert.equal(noSession.skills, undefined)
    assert.match(noSession.error, /无法取得当前会话技能列表/)

    const noApi = await loadSessionSkills({
      sessionId: 'sess_1',
      listSkills: undefined,
    })
    assert.equal(noApi.ok, false)
    assert.equal(noApi.skills, undefined)
    assert.match(noApi.error, /无法取得当前会话技能列表/)

    const thrown = await loadSessionSkills({
      sessionId: 'sess_1',
      listSkills: async () => {
        throw new Error('RPC timeout')
      },
    })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.skills, undefined)
    assert.match(thrown.error, /无法取得当前会话技能列表.*RPC timeout/)

    assert.equal(fetchCalls.length, 0)

    const ok = await loadSessionSkills({
      sessionId: 'sess_1',
      listSkills: async (sid) => {
        assert.equal(sid, 'sess_1')
        return [{ name: 'manhua-only', description: 'ok', modelInvocable: true }]
      },
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.source, 'official')
    assert.deepEqual(ok.skills.map((s) => s.name), ['manhua-only'])
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('fast session switching discards late responses for both Skill and MCP', async () => {
  // 1. Skill race guard: sess_a starts slow, switches to sess_b fast, sess_a resolves late and is dropped
  const guard = createSessionRaceGuard('sess_a')
  const ticketA = guard.begin('sess_a')
  let resolveA
  const promiseA = new Promise((r) => { resolveA = r })

  guard.setSession('sess_b')
  const ticketB = guard.begin('sess_b')
  const resultB = await loadSessionSkills({
    sessionId: 'sess_b',
    listSkills: async () => [{ name: 'skill-b' }],
  })
  assert.equal(guard.isCurrent(ticketB), true)
  assert.deepEqual(resultB.skills.map((s) => s.name), ['skill-b'])

  resolveA([{ name: 'skill-a-stale' }])
  await promiseA
  assert.equal(guard.isCurrent(ticketA), false)

  // 2. MCP: AbortController cancels old session, mismatched sessionId response is rejected
  clearMcpCatalogCache()
  const prevFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if (init?.signal?.aborted) {
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        throw err
      }
      const u = new URL(String(url), 'http://localhost')
      const reqSid = u.searchParams.get('sessionId')
      if (reqSid === 'sess_a') {
        // Simulate server mistakenly returning stale sessionId
        return new Response(
          JSON.stringify({ ok: true, sessionId: 'sess_other', groups: [], servers: [{ serverName: 'wrong' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          sessionId: 'sess_b',
          groups: [],
          servers: [{ connectionKey: 'k_b', serverName: 'srv-b', enabled: true, injectionMode: 'session' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const mismatch = await fetchMcpSlashCatalog('sess_a', { force: true })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.servers.length, 0)

    const abortedController = new AbortController()
    abortedController.abort()
    const aborted = await fetchMcpSlashCatalog('sess_b', { force: true, signal: abortedController.signal })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.aborted, true)

    const validB = await fetchMcpSlashCatalog('sess_b', { force: true })
    assert.equal(validB.ok, true)
    assert.equal(validB.servers[0].serverName, 'srv-b')
  } finally {
    globalThis.fetch = prevFetch
    clearMcpCatalogCache()
  }
})

test('cross-project skill borrow/revoke handles service absence, ambiguity rejection, and explicit grant', async () => {
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    // 1. Missing sessionId fails closed without fetch
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      throw new Error('must not fetch')
    }
    const noSid = await fetchBorrowableSkills({ sessionId: '', query: 'manhua/storyboard' })
    assert.equal(noSid.ok, false)
    assert.equal(calls.length, 0)

    // 2. Host service not mounted (404) -> graceful message, no /dsh-skill-picker/skills fallback
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return new Response('Not Found', { status: 404 })
    }
    const unmounted = await fetchBorrowableSkills({ sessionId: 'sess_1', query: 'manhua/storyboard' })
    assert.equal(unmounted.ok, false)
    assert.equal(unmounted.unavailable, true)
    assert.equal(unmounted.error, '宿主管控服务未启用')
    assert.ok(!calls.some((u) => u.includes('/dsh-skill-picker/skills')))

    // 3. Ambiguous / duplicate / unselected items never trigger POST /dsh-skill-scope/grant
    calls.length = 0
    const dupItems = [
      { stableSkillId: 'manhua:draw', name: 'draw', projectName: 'manhua', displayLabel: 'manhua/draw', granted: false, ambiguous: false },
      { stableSkillId: 'demo:draw', name: 'draw', projectName: 'demo', displayLabel: 'demo/draw', granted: false, ambiguous: false },
    ]
    const unselected = await grantBorrowableSkill({ sessionId: 'sess_1', items: dupItems, stableSkillId: '' })
    assert.equal(unselected.ok, false)
    assert.equal(unselected.ambiguous, true)
    assert.equal(calls.length, 0)

    const ambiguousFlagged = await grantBorrowableSkill({
      sessionId: 'sess_1',
      items: [{ stableSkillId: 'ambig_1', name: 'draw', ambiguous: true }],
      stableSkillId: 'ambig_1',
    })
    assert.equal(ambiguousFlagged.ok, false)
    assert.equal(ambiguousFlagged.ambiguous, true)
    assert.equal(calls.length, 0)

    // 4. Exact unique selection grants and revokes with exact payloads
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null
      calls.push({ url: String(url), method: init?.method ?? 'GET', body })
      if (String(url).startsWith('/dsh-skill-scope/borrowable')) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'sess_1',
            items: [
              { stableSkillId: 'manhua:storyboard', name: 'storyboard', projectName: 'manhua', description: '分镜', granted: false },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const searched = await fetchBorrowableSkills({ sessionId: 'sess_1', query: 'manhua/storyboard' })
    assert.equal(searched.ok, true)
    assert.equal(searched.items.length, 1)
    assert.equal(searched.items[0].displayLabel, 'manhua/storyboard')

    // 4b. Compatible with B2 dsh-skill-scope response shape (`candidates` + `alreadyGranted` / `alreadyVisible`)
    const prevFetch2 = globalThis.fetch
    globalThis.fetch = async () => new Response(
      JSON.stringify({
        ok: true,
        sessionId: 'sess_1',
        candidates: [
          {
            stableSkillId: 'manhua/acheng-director',
            name: 'acheng-director',
            projectName: 'manhua',
            description: '阿城导演',
            alreadyGranted: true,
            alreadyVisible: false,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
    const b2Shape = await fetchBorrowableSkills({ sessionId: 'sess_1', query: 'acheng-director' })
    globalThis.fetch = prevFetch2
    assert.equal(b2Shape.ok, true)
    assert.equal(b2Shape.items.length, 1)
    assert.equal(b2Shape.items[0].stableSkillId, 'manhua/acheng-director')
    assert.equal(b2Shape.items[0].granted, true)
    assert.equal(b2Shape.items[0].alreadyVisible, false)

    const granted = await grantBorrowableSkill({
      sessionId: 'sess_1',
      items: searched.items,
      stableSkillId: 'manhua:storyboard',
    })
    assert.equal(granted.ok, true)
    assert.equal(granted.nextRequestEffective, true)
    assert.deepEqual(calls.at(-1), {
      url: '/dsh-skill-scope/grant',
      method: 'POST',
      body: {
        sessionId: 'sess_1',
        stableSkillId: 'manhua:storyboard',
        explicitUserAction: true,
      },
    })

    const revoked = await revokeBorrowableSkill({
      sessionId: 'sess_1',
      stableSkillId: 'manhua:storyboard',
    })
    assert.equal(revoked.ok, true)
    assert.deepEqual(calls.at(-1), {
      url: '/dsh-skill-scope/revoke',
      method: 'POST',
      body: {
        sessionId: 'sess_1',
        stableSkillId: 'manhua:storyboard',
      },
    })
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('MCP fails closed without sessionId and grants/revokes single tools via session-tool-grant/revoke', async () => {
  clearMcpCatalogCache()
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null
      calls.push({ url: String(url), method: init?.method ?? 'GET', body })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    // 1. Missing sessionId fails closed with zero network calls
    const noSid = await fetchMcpSlashCatalog('')
    assert.equal(noSid.ok, false)
    assert.deepEqual(noSid.groups, [])
    assert.deepEqual(noSid.servers, [])
    assert.match(noSid.error, /无法取得当前会话 MCP 列表/)
    assert.equal(calls.length, 0)

    let slashSource = null
    const dispose = installMcpSlashSource({
      registerSource(src) {
        slashSource = src
        return () => {}
      },
    })
    const emptyCandidates = await slashSource.candidates({}, { query: 'tmdb' })
    assert.deepEqual(emptyCandidates, [])
    assert.equal(calls.length, 0)
    dispose()

    // 2. Tool classification distinguishes available vs enableable
    const classified = classifyMcpServerTools({
      serverName: 'tmdb',
      connectionKey: 'conn_tmdb',
      tools: [
        { publicName: 'mcp__tmdb__search', toolName: 'search', status: 'available' },
        { publicName: 'mcp__tmdb__details', toolName: 'details', status: 'session_granted' },
        { publicName: 'mcp__tmdb__credits', toolName: 'credits', status: 'session_ttl' },
        { publicName: 'mcp__tmdb__images', toolName: 'images', status: 'enableable' },
      ],
    })
    assert.deepEqual(classified.availableTools.map((t) => t.toolName), ['search', 'details', 'credits'])
    assert.deepEqual(classified.enableableTools.map((t) => t.toolName), ['images'])
    assert.equal(formatMcpToolStatusLabel('enableable'), '可为本会话启用')
    assert.equal(formatMcpToolStatusLabel('session_granted'), '本会话已授权')

    // 3. Single-tool grant calls /mcp-connector/session-tool-grant (never /mcp <server>)
    const granted = await grantMcpSessionTool({
      sessionId: 'sess_1',
      connectionKey: 'conn_tmdb',
      publicName: 'mcp__tmdb__images',
    })
    assert.equal(granted.ok, true)
    assert.equal(granted.nextRequestEffective, true)
    assert.deepEqual(calls.at(-1), {
      url: '/mcp-connector/session-tool-grant',
      method: 'POST',
      body: {
        sessionId: 'sess_1',
        connectionKey: 'conn_tmdb',
        publicName: 'mcp__tmdb__images',
      },
    })

    // 4. Single-tool revoke calls /mcp-connector/session-tool-revoke
    const revoked = await revokeMcpSessionTool({
      sessionId: 'sess_1',
      connectionKey: 'conn_tmdb',
      publicName: 'mcp__tmdb__images',
    })
    assert.equal(revoked.ok, true)
    assert.deepEqual(calls.at(-1), {
      url: '/mcp-connector/session-tool-revoke',
      method: 'POST',
      body: {
        sessionId: 'sess_1',
        connectionKey: 'conn_tmdb',
        publicName: 'mcp__tmdb__images',
      },
    })
  } finally {
    globalThis.fetch = prevFetch
    clearMcpCatalogCache()
  }
})

test('invalidateSlashSkillCache clears target session cache and blocks stale background refresh', async () => {
  __resetSlashStateForTests()
  try {
    let sess1Version = 1
    let resolveDelayedRefresh
    let delayNextSess1 = false

    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates(projection) {
        const sid = projection?.sessionId
        if (sid === 'sess_1' && delayNextSess1) {
          delayNextSess1 = false
          return new Promise((resolve) => {
            resolveDelayedRefresh = resolve
          })
        }
        return sid === 'sess_1'
          ? [{ name: `s1-v${sess1Version}`, description: '' }]
          : [{ name: 's2-only', description: '' }]
      },
      onPick() {},
    }

    const unwrap = wrapSkillSource(source, {
      rank: (items) => items,
      order: -1,
    })
    assert.equal(typeof unwrap, 'function')

    // Prime sess_1 (v1) and sess_2
    assert.deepEqual((await source.candidates({ sessionId: 'sess_1' }, { query: '' })).map((i) => i.name), ['s1-v1'])
    assert.deepEqual((await source.candidates({ sessionId: 'sess_2' }, { query: '' })).map((i) => i.name), ['s2-only'])

    // Trigger a cached hit on sess_1 that starts a slow background refresh carrying stale v1
    delayNextSess1 = true
    assert.deepEqual((await source.candidates({ sessionId: 'sess_1' }, { query: '' })).map((i) => i.name), ['s1-v1'])

    // Grant happens -> bump version & invalidate sess_1 BEFORE the stale refresh resolves
    sess1Version = 2
    invalidateSlashSkillCache('sess_1')

    // Resolve stale refresh with old v1 data; epoch guard must discard it
    resolveDelayedRefresh([{ name: 's1-v1-stale' }])
    await new Promise((r) => setTimeout(r, 10))

    // Next call for sess_1 fetches fresh v2, while sess_2 stays intact
    assert.deepEqual((await source.candidates({ sessionId: 'sess_1' }, { query: '' })).map((i) => i.name), ['s1-v2'])
    assert.deepEqual((await source.candidates({ sessionId: 'sess_2' }, { query: '' })).map((i) => i.name), ['s2-only'])

    unwrap()
  } finally {
    __resetSlashStateForTests()
  }
})

test('shared state v2 supports atomic PATCH, [] tombstones, 409 revision conflict, legacy PUT protection, and concurrent writes', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'sw-state-v2-'))
  const prevHome = process.env.DSH_HOME
  let server
  try {
    process.env.DSH_HOME = tmpHome

    // 1. Normalization caps: max 50 pins/workspace, max 100 workspaces, [] tombstone preserved
    const manyPins = Array.from({ length: 65 }, (_, i) => `skill-${i}`)
    const manyWorkspaces = { 'ws-cleared': [] }
    for (let i = 0; i < 105; i += 1) {
      manyWorkspaces[`ws-${i}`] = [`p-${i}`]
    }
    const normalized = normalizeSharedState({
      version: 2,
      revision: 3,
      pinned: ['legacy-a', 'legacy-a', ''],
      pinnedByWorkspace: { ...manyWorkspaces, 'ws-capped': manyPins, 'ws-empty': [] },
    })
    assert.equal(normalized.version, 2)
    assert.equal(normalized.revision, 3)
    assert.deepEqual(normalized.pinned, ['legacy-a'])
    assert.equal(normalized.pinnedByWorkspace['ws-capped'].length, 50)
    assert.deepEqual(normalized.pinnedByWorkspace['ws-empty'], [])
    assert.equal(Object.keys(normalized.pinnedByWorkspace).length, 100)
    assert.equal(normalizeWorkspaceKey('E:\\All-Agent\\Proj\\'), 'e:/all-agent/proj')

    // 2. Concurrent writeSharedState uses unique temp files + serial queue without .tmp races
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => writeSharedState({
        version: 2,
        revision: i + 1,
        pinned: [],
        pinnedByWorkspace: { 'ws-conc': [`s-${i}`] },
        usage: {},
        usageByWorkspace: {},
      })),
    )
    const filesAfterWrite = await readdir(tmpHome)
    assert.equal(filesAfterWrite.filter((f) => f.includes('.tmp')).length, 0)
    const afterConcurrent = await readSharedState()
    assert.equal(afterConcurrent.version, 2)
    assert.ok(afterConcurrent.revision >= 1 && afterConcurrent.revision <= 15)

    // Clear state file before HTTP tests
    await rm(path.join(tmpHome, 'dsh-skill-picker-state.json'), { force: true })

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      // Isolated handler harness: no host `connection` service exists here, so
      // the explicit test-only admission switch is required.
      void handleSharedState(req, res, url, { allowUnauthenticatedInTests: true })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const baseUrl = `http://127.0.0.1:${port}/dsh-skill-picker/state`
    // Writes now require JSON + the picker's CSRF header (same as the real client).
    const writeHeaders = { 'content-type': 'application/json', 'x-dsh-skill-picker': '1' }

    const getState = async () => {
      const r = await fetch(baseUrl)
      return { status: r.status, body: await r.json() }
    }

    assert.deepEqual((await getState()).body, { ok: true, state: null })

    // 3. Legacy seed + PATCH per-workspace pins
    const putSeed = await fetch(`${baseUrl}?migrate=1`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({ pinned: ['legacy-only'], usage: { 'legacy-only': { count: 2, lastUsed: 100 } } }),
    })
    assert.equal(putSeed.status, 200)
    const seedJson = await putSeed.json()
    assert.equal(seedJson.state.revision, 1)

    const patchA = await fetch(baseUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'ws-alpha', pinned: ['a1', 'a2', 'a1'] }),
    })
    assert.equal(patchA.status, 200)
    const jsonA = await patchA.json()
    assert.equal(jsonA.state.revision, 2)
    assert.deepEqual(jsonA.state.pinnedByWorkspace['ws-alpha'], ['a1', 'a2'])

    const patchB = await fetch(baseUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'ws-beta', pinned: ['b1'] }),
    })
    assert.equal(patchB.status, 200)
    const jsonB = await patchB.json()
    assert.equal(jsonB.state.revision, 3)
    assert.deepEqual(jsonB.state.pinnedByWorkspace['ws-alpha'], ['a1', 'a2'])
    assert.deepEqual(jsonB.state.pinnedByWorkspace['ws-beta'], ['b1'])

    // 4. Clear ws-alpha -> [] tombstone; old PUT and ?migrate=1 MUST NOT wipe or resurrect it
    const clearA = await fetch(baseUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'ws-alpha', pinned: [], expectedRevision: 3 }),
    })
    assert.equal(clearA.status, 200)
    const clearedJson = await clearA.json()
    assert.equal(clearedJson.state.revision, 4)
    assert.deepEqual(clearedJson.state.pinnedByWorkspace['ws-alpha'], [])

    const oldPut = await fetch(baseUrl, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({ pinned: ['legacy-resurrect'], usage: { old: { count: 1, lastUsed: 50 } } }),
    })
    assert.equal(oldPut.status, 200)
    const afterOldPut = await oldPut.json()
    assert.deepEqual(afterOldPut.state.pinnedByWorkspace['ws-alpha'], [])
    assert.deepEqual(afterOldPut.state.pinnedByWorkspace['ws-beta'], ['b1'])

    const oldMigratePut = await fetch(`${baseUrl}?migrate=1`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({ pinned: ['legacy-2'], usage: {} }),
    })
    assert.equal(oldMigratePut.status, 200)
    const afterMigratePut = await oldMigratePut.json()
    assert.deepEqual(afterMigratePut.state.pinnedByWorkspace['ws-alpha'], [])
    assert.deepEqual(afterMigratePut.state.pinnedByWorkspace['ws-beta'], ['b1'])

    // 5. expectedRevision conflict returns 409 and preserves server state
    const conflict = await fetch(baseUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ op: 'setWorkspacePins', workspaceKey: 'ws-beta', pinned: ['stale'], expectedRevision: 2 }),
    })
    assert.equal(conflict.status, 409)
    const conflictJson = await conflict.json()
    assert.equal(conflictJson.ok, false)
    assert.equal(conflictJson.code, 'REVISION_CONFLICT')
    assert.deepEqual(conflictJson.state.pinnedByWorkspace['ws-beta'], ['b1'])

    // 6. Concurrent recordUsage updates do not lose counts
    const usageReqs = Array.from({ length: 10 }, (_, idx) => fetch(baseUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ op: 'recordUsage', workspaceKey: 'ws-alpha', name: 'a1', now: 1000 + idx }),
    }))
    const usageResponses = await Promise.all(usageReqs)
    for (const r of usageResponses) assert.equal(r.status, 200)
    const finalState = (await getState()).body.state
    assert.equal(finalState.usage['a1'].count, 10)
    assert.equal(finalState.usageByWorkspace['ws-alpha']['a1'].count, 10)
    assert.equal(finalState.usageByWorkspace['ws-alpha']['a1'].lastUsed, 1009)
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('shared-state workspace isolation, tombstone non-resurrection, and slash-source sessionId rank forwarding', async () => {
  __resetSlashStateForTests()
  __resetSharedStateForTests()
  const prevStorage = globalThis.localStorage
  const prevFetch = globalThis.fetch
  const store = new Map()
  const fetchCalls = []
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null })
    return new Response(JSON.stringify({ ok: true, state: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    assert.equal(normalizeClientWorkspaceKey('E:\\Work\\Repo\\'), 'e:/work/repo')

    // Legacy pinned only seeds workspaces that have never written a workspace entry
    store.set(PINNED_KEY, JSON.stringify(['legacy-pin']))
    assert.deepEqual(getWorkspacePinned('ws-new'), ['legacy-pin'])

    // Explicit empty [] tombstone must NOT fall back to legacy-pin
    store.set(PINNED_BY_WS_KEY, JSON.stringify({ 'ws-cleared': [] }))
    assert.deepEqual(getWorkspacePinned('ws-cleared'), [])

    // Missing workspace identity never writes or leaks legacy pins
    assert.deepEqual(getWorkspacePinned(''), [])
    assert.deepEqual(getWorkspaceUsage(''), {})
    const skippedPin = await setWorkspacePins('', ['should-not-write'])
    const skippedUsage = await recordWorkspaceUsage('', 'should-not-write')
    assert.equal(skippedPin, false)
    assert.equal(skippedUsage, false)
    assert.equal(fetchCalls.length, 0)

    // Isolate pins across two workspaces and verify slash-source forwards sessionId to rank()
    await setWorkspacePins('ws-manhua', ['manhua-director'])
    await setWorkspacePins('ws-dsh', ['dsh-dev'])
    assert.equal(fetchCalls.length, 2)
    assert.equal(fetchCalls[0].method, 'PATCH')
    assert.equal(fetchCalls[0].body.op, 'setWorkspacePins')

    setSessionWorkspaceKey('sess_manhua', 'ws-manhua')
    setSessionWorkspaceKey('sess_dsh', 'ws-dsh')
    assert.equal(getSessionWorkspaceKey('sess_manhua'), 'ws-manhua')

    const seenSessionIds = []
    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates() {
        return [
          { name: 'alpha', description: '' },
          { name: 'dsh-dev', description: '' },
          { name: 'manhua-director', description: '' },
        ]
      },
      onPick() {},
    }

    const unwrap = wrapSkillSource(source, {
      rank(items, _query, sessionId) {
        seenSessionIds.push(sessionId)
        const wsKey = sessionId ? getSessionWorkspaceKey(sessionId) : ''
        const pins = getWorkspacePinned(wsKey)
        const pinSet = new Set(pins)
        return [
          ...pins.map((n) => items.find((i) => i.name === n)).filter(Boolean),
          ...items.filter((i) => !pinSet.has(i.name)),
        ]
      },
      order: -1,
    })

    const manhuaOrder = (await source.candidates({ sessionId: 'sess_manhua' }, { query: '' })).map((i) => i.name)
    const dshOrder = (await source.candidates({ sessionId: 'sess_dsh' }, { query: '' })).map((i) => i.name)
    const noWsOrder = (await source.candidates({ sessionId: 'sess_unknown' }, { query: '' })).map((i) => i.name)

    assert.deepEqual(seenSessionIds, ['sess_manhua', 'sess_dsh', 'sess_unknown'])
    assert.deepEqual(manhuaOrder, ['manhua-director', 'alpha', 'dsh-dev'])
    assert.deepEqual(dshOrder, ['dsh-dev', 'alpha', 'manhua-director'])
    assert.deepEqual(noWsOrder, ['alpha', 'dsh-dev', 'manhua-director'])

    unwrap()
  } finally {
    __resetSlashStateForTests()
    __resetSharedStateForTests()
    globalThis.localStorage = prevStorage
    globalThis.fetch = prevFetch
  }
})

test('fetchSessionWorkspaceId, fetchSkillBundles, and filterActiveSkills handle contracts, 404 degradation, and same-name winners', async () => {
  clearSessionWorkspaceCache()
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    // 1. fetchSessionWorkspaceId caches authoritative workspaceId & distinguishes 404 unmounted vs JSON error
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      const u = new URL(String(url), 'http://localhost')
      const sid = u.searchParams.get('sessionId')
      if (sid === 'sess_ok') {
        return new Response(JSON.stringify({ ok: true, sessionId: 'sess_ok', workspaceId: 'ws-uuid-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (sid === 'sess_missing_host') {
        return new Response(JSON.stringify({ ok: false, code: 'SESSION_NOT_FOUND', error: 'missing' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }

    const ws1 = await fetchSessionWorkspaceId({ sessionId: 'sess_ok' })
    assert.equal(ws1.ok, true)
    assert.equal(ws1.workspaceId, 'ws-uuid-123')
    const ws1Cached = await fetchSessionWorkspaceId({ sessionId: 'sess_ok' })
    assert.equal(ws1Cached.cached, true)
    assert.equal(calls.length, 1)

    const wsMissing = await fetchSessionWorkspaceId({ sessionId: 'sess_missing_host' })
    assert.equal(wsMissing.ok, false)
    assert.equal(wsMissing.unavailable, false)

    const wsUnmounted = await fetchSessionWorkspaceId({ sessionId: 'sess_unmounted' })
    assert.equal(wsUnmounted.ok, false)
    assert.equal(wsUnmounted.unavailable, true)

    // 2. fetchSkillBundles fails closed without sessionId, degrades on 404, and parses Card 1 bundles
    calls.length = 0
    const noSidBundles = await fetchSkillBundles({ sessionId: '' })
    assert.equal(noSidBundles.ok, false)
    assert.equal(calls.length, 0)

    globalThis.fetch = async () => new Response('Not Found', { status: 404 })
    const unmountedBundles = await fetchSkillBundles({ sessionId: 'sess_ok' })
    assert.equal(unmountedBundles.ok, false)
    assert.equal(unmountedBundles.unavailable, true)
    assert.deepEqual(unmountedBundles.bundles, [])

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('/dsh-skill-scope/bundles')) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'sess_ok',
            workspaceId: 'ws-uuid-123',
            bundles: [
              {
                id: 'manhua-core',
                label: '@漫剧主流程',
                description: '漫剧核心链路',
                totalCount: 3,
                grantedCount: 1,
                visibleCount: 1,
                items: [
                  { stableSkillId: 'manhua:director', name: 'director', projectName: 'manhua', description: '导演', alreadyVisible: false, alreadyGranted: false, missing: false, borrowable: true },
                  { stableSkillId: 'dsh:helper', name: 'helper', projectName: 'dsh', description: '助手', alreadyVisible: true, alreadyGranted: false, missing: false, borrowable: true },
                  { stableSkillId: 'manhua:ghost', name: 'ghost', projectName: 'manhua', description: '缺失', alreadyVisible: false, alreadyGranted: false, missing: true, borrowable: false },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, body: init?.body }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const bundlesRes = await fetchSkillBundles({ sessionId: 'sess_ok' })
    assert.equal(bundlesRes.ok, true)
    assert.equal(bundlesRes.workspaceId, 'ws-uuid-123')
    assert.equal(bundlesRes.bundles.length, 1)
    assert.equal(bundlesRes.bundles[0].items[0].displayLabel, 'manhua/director')
    assert.equal(bundlesRes.bundles[0].items[2].missing, true)

    // Single-item grantBorrowableSkill reuses bundle item cleanly
    const grantBundleItem = await grantBorrowableSkill({
      sessionId: 'sess_ok',
      items: bundlesRes.bundles[0].items,
      stableSkillId: 'manhua:director',
    })
    assert.equal(grantBundleItem.ok, true)

    // 3. filterActiveSkills never hides winning active same-name skill by bare name
    const filtered = filterActiveSkills(
      [
        { name: 'shared-tool', path: 'E:/proj/.dsh/skills/shared-tool', stableSkillId: 'proj:shared-tool' },
        { name: 'bundled-tool' },
        { name: 'disabled-user', path: 'C:/Users/me/.dsh/skills/disabled-user' },
      ],
      [
        { name: 'shared-tool', path: 'C:/Users/me/.dsh/skills/shared-tool' },
        { name: 'bundled-tool', path: 'C:/Users/me/.dsh/skills/bundled-tool' },
        { name: 'disabled-user', path: 'C:/Users/me/.dsh/skills/disabled-user' },
      ],
    )
    assert.deepEqual(filtered.map((s) => s.name), ['shared-tool', 'bundled-tool'])
  } finally {
    clearSessionWorkspaceCache()
    globalThis.fetch = prevFetch
  }
})

// ---------------------------------------------------------------------------
// Minimal DOM double for the Skills Manager bridge MutationObserver tests.
//
// It deliberately does NOT implement \`isConnected\` (like the lightweight DOM
// doubles the bridge has to tolerate), so the bridge's containment fallback is
// the path exercised here. Mutations are delivered asynchronously through
// queueMicrotask, mirroring real MutationObserver delivery.
// ---------------------------------------------------------------------------
function createMockDom() {
  const state = { observers: new Set(), pending: new Set(), flushQueued: false, sectionWrites: 0 }

  const isWithin = (node, ancestor) => {
    let current = node
    while (current) {
      if (current === ancestor) return true
      current = current.parentNode ?? null
    }
    return false
  }

  const insideSection = (node) => {
    let current = node
    while (current) {
      if (current.nodeType === 1 && current._classes?.has('dssm-section')) return true
      current = current.parentNode ?? null
    }
    return false
  }

  // Only writes that land inside a .dssm-section count as bridge churn.
  const bumpWrite = (node) => {
    if (insideSection(node)) state.sectionWrites += 1
  }

  const queueFlush = () => {
    if (state.flushQueued) return
    state.flushQueued = true
    queueMicrotask(() => {
      state.flushQueued = false
      const batch = [...state.pending]
      state.pending.clear()
      for (const observer of batch) observer.flush()
    })
  }

  const notify = (target, record) => {
    let queued = false
    for (const observer of state.observers) {
      for (const reg of observer.targets) {
        const typeEnabled = record.type === 'childList'
          ? reg.options.childList === true
          : reg.options.attributes === true
        if (!typeEnabled) continue
        if (reg.target === target || (reg.options.subtree === true && isWithin(target, reg.target))) {
          observer.records.push(record)
          state.pending.add(observer)
          queued = true
          break
        }
      }
    }
    if (queued) queueFlush()
  }

  const parseCompoundSelector = (selector) => {
    const parsed = { tag: '', id: '', classes: [], attrs: [] }
    let i = 0
    while (i < selector.length) {
      const ch = selector[i]
      if (ch === '.') {
        const m = /^[\w-]+/.exec(selector.slice(i + 1))
        if (!m) throw new Error('unsupported selector: ' + selector)
        parsed.classes.push(m[0])
        i += 1 + m[0].length
      } else if (ch === '#') {
        const m = /^[\w-]+/.exec(selector.slice(i + 1))
        if (!m) throw new Error('unsupported selector: ' + selector)
        parsed.id = m[0]
        i += 1 + m[0].length
      } else if (ch === '[') {
        const end = selector.indexOf(']', i)
        if (end < 0) throw new Error('unsupported selector: ' + selector)
        const body = selector.slice(i + 1, end)
        const eq = body.indexOf('=')
        if (eq < 0) {
          parsed.attrs.push({ name: body.trim(), value: null })
        } else {
          const name = body.slice(0, eq).trim()
          let value = body.slice(eq + 1).trim()
          if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1)
          }
          parsed.attrs.push({ name, value })
        }
        i = end + 1
      } else if (/[\w-]/.test(ch)) {
        const m = /^[\w-]+/.exec(selector.slice(i))
        parsed.tag = m[0].toLowerCase()
        i += m[0].length
      } else {
        throw new Error('unsupported selector: ' + selector)
      }
    }
    return parsed
  }

  const matchesParsed = (el, parsed) => {
    if (parsed.tag && el.tagName.toLowerCase() !== parsed.tag) return false
    if (parsed.id && el.id !== parsed.id) return false
    for (const name of parsed.classes) if (!el._classes.has(name)) return false
    for (const attr of parsed.attrs) {
      const value = el.getAttribute(attr.name)
      if (value === null) return false
      if (attr.value !== null && value !== attr.value) return false
    }
    return true
  }

  const queryAll = (rootEl, selector) => {
    const parsed = parseCompoundSelector(selector)
    const out = []
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue
        if (matchesParsed(child, parsed)) out.push(child)
        walk(child)
      }
    }
    walk(rootEl)
    return out
  }

  const findFirst = (rootEl, predicate) => {
    for (const child of rootEl.childNodes) {
      if (child.nodeType !== 1) continue
      if (predicate(child)) return child
      const nested = findFirst(child, predicate)
      if (nested) return nested
    }
    return null
  }

  const makeElement = (tagName) => {
    const el = {
      nodeType: 1,
      tagName: String(tagName || 'div').toUpperCase(),
      parentNode: null,
      childNodes: [],
      style: {},
      _attrs: new Map(),
      _classes: new Set(),
      _text: '',
      _listeners: new Map(),
      id: '',
      type: '',
      title: '',
      placeholder: '',
      value: '',
      disabled: false,
      isContentEditable: false,
      get firstChild() { return this.childNodes[0] ?? null },
      get children() { return this.childNodes.filter((node) => node.nodeType === 1) },
      get nextSibling() {
        if (!this.parentNode) return null
        const index = this.parentNode.childNodes.indexOf(this)
        return index < 0 ? null : (this.parentNode.childNodes[index + 1] ?? null)
      },
      get className() { return [...this._classes].join(' ') },
      set className(value) {
        this._classes = new Set(String(value ?? '').split(/\s+/).filter(Boolean))
        bumpWrite(this)
        notify(this, { type: 'attributes', target: this, attributeName: 'class' })
      },
      get textContent() {
        if (this.childNodes.length === 0) return this._text
        return this.childNodes.map((node) => (node.nodeType === 3 ? node.data : node.textContent)).join('')
      },
      set textContent(value) {
        const removed = this.childNodes.slice()
        for (const child of removed) child.parentNode = null
        this.childNodes = []
        this._text = String(value ?? '')
        bumpWrite(this)
        if (removed.length > 0) {
          notify(this, { type: 'childList', target: this, addedNodes: [], removedNodes: removed })
        }
      },
      getAttribute(name) { return this._attrs.has(String(name)) ? this._attrs.get(String(name)) : null },
      setAttribute(name, value) {
        this._attrs.set(String(name), String(value))
        bumpWrite(this)
        notify(this, { type: 'attributes', target: this, attributeName: String(name) })
      },
      removeAttribute(name) {
        if (!this._attrs.delete(String(name))) return
        bumpWrite(this)
        notify(this, { type: 'attributes', target: this, attributeName: String(name) })
      },
      hasAttribute(name) { return this._attrs.has(String(name)) },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child)
        this.childNodes.push(child)
        child.parentNode = this
        bumpWrite(this)
        notify(this, { type: 'childList', target: this, addedNodes: [child], removedNodes: [] })
        return child
      },
      insertBefore(child, reference) {
        if (!reference) return this.appendChild(child)
        if (child.parentNode) child.parentNode.removeChild(child)
        const index = this.childNodes.indexOf(reference)
        if (index < 0) return this.appendChild(child)
        this.childNodes.splice(index, 0, child)
        child.parentNode = this
        bumpWrite(this)
        notify(this, { type: 'childList', target: this, addedNodes: [child], removedNodes: [] })
        return child
      },
      removeChild(child) {
        const index = this.childNodes.indexOf(child)
        if (index < 0) return child
        this.childNodes.splice(index, 1)
        child.parentNode = null
        bumpWrite(this)
        notify(this, { type: 'childList', target: this, addedNodes: [], removedNodes: [child] })
        return child
      },
      remove() { if (this.parentNode) this.parentNode.removeChild(this) },
      querySelector(selector) { return queryAll(this, selector)[0] ?? null },
      querySelectorAll(selector) { return queryAll(this, selector) },
      matches(selector) { return matchesParsed(this, parseCompoundSelector(selector)) },
      closest(selector) {
        const parsed = parseCompoundSelector(selector)
        let current = this
        while (current && current.nodeType === 1) {
          if (matchesParsed(current, parsed)) return current
          current = current.parentNode
        }
        return null
      },
      contains(node) { return node === this || isWithin(node, this) },
      addEventListener(type, handler) { this._listeners.set(type, handler) },
      removeEventListener(type) { this._listeners.delete(type) },
      dispatchEvent() { return true },
    }
    el.classList = {
      contains: (name) => el._classes.has(name),
      add: (...names) => { for (const name of names) el._classes.add(name); bumpWrite(el) },
      remove: (...names) => { for (const name of names) el._classes.delete(name); bumpWrite(el) },
    }
    return el
  }

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.records = []
      this.targets = []
      state.observers.add(this)
    }
    observe(target, options = {}) { this.targets.push({ target, options }) }
    disconnect() { this.targets = []; this.records = [] }
    takeRecords() { const out = this.records; this.records = []; return out }
    flush() {
      if (this.records.length === 0) return
      const batch = this.records
      this.records = []
      if (this.targets.length === 0) return
      this.callback(batch, this)
    }
  }

  const documentElement = makeElement('html')
  const head = makeElement('head')
  const body = makeElement('body')
  head.parentNode = documentElement
  body.parentNode = documentElement
  documentElement.childNodes.push(head, body)

  const document = {
    nodeType: 9,
    head,
    body,
    documentElement,
    activeElement: null,
    createElement: (tag) => makeElement(tag),
    createTextNode: (data) => ({ nodeType: 3, data: String(data), parentNode: null }),
    querySelector: (selector) => queryAll(documentElement, selector)[0] ?? null,
    querySelectorAll: (selector) => queryAll(documentElement, selector),
    getElementById: (id) => findFirst(documentElement, (el) => el.id === id),
    contains: (node) => node === documentElement || isWithin(node, documentElement),
  }

  return {
    document,
    body,
    head,
    MutationObserver: MockMutationObserver,
    sectionWrites: () => state.sectionWrites,
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('skills-manager bridge re-attaches to a remounted .dssm-section after the host removes it', async () => {
  const dom = createMockDom()
  const { document, body } = dom
  let policyCalls = 0
  let bundleCalls = 0
  const policy = {
    ok: true,
    skills: [
      { name: 'alpha', stableSkillId: 'dsh/alpha', modelInvocable: true, descriptionTokens: 12 },
      { name: 'beta', stableSkillId: 'dsh/beta', modelInvocable: false, descriptionTokens: 30 },
    ],
  }
  const dispose = installSkillsManagerBridge({
    doc: document,
    root: body,
    MutationObserverImpl: dom.MutationObserver,
    fetchPolicy: async () => { policyCalls += 1; return policy },
    fetchBundles: async () => { bundleCalls += 1; return { ok: true, bundles: [] } },
    confirmFn: () => false,
    alertFn: () => {},
  })
  try {
    // 1. The host useEffect installs the bridge once, before Settings opens.
    //    The section is mounted afterwards and must be discovered.
    const sectionA = document.createElement('section')
    sectionA.className = 'dssm-section'
    body.appendChild(sectionA)
    await sleep(90)

    // The double has no isConnected: the bridge must fall back to containment.
    assert.equal(sectionA.isConnected, undefined)
    assert.ok(sectionA.querySelector('[data-dssm-scope-bridge="drawer"]'), 'drawer rendered on first mount')
    assert.equal(policyCalls, 1)
    assert.equal(bundleCalls, 1)

    // 2. Host closes Settings: the parent removes the whole section node.
    sectionA.remove()
    await sleep(60)
    assert.equal(body.querySelector('.dssm-section'), null)

    // 3. Unrelated chat churn while the section is gone must not probe.
    const chat = document.createElement('div')
    chat.className = 'chat-log'
    body.appendChild(chat)
    for (let i = 0; i < 5; i += 1) {
      const msg = document.createElement('div')
      msg.className = 'chat-msg'
      msg.textContent = 'token ' + i
      chat.appendChild(msg)
      await sleep(5)
    }
    await sleep(60)
    assert.equal(policyCalls, 1, 'no probe while the section is unmounted')

    // 4. Host reopens Settings: a brand-new section node is mounted into root.
    const sectionB = document.createElement('section')
    sectionB.className = 'dssm-section'
    body.appendChild(sectionB)
    await sleep(120)

    assert.notEqual(sectionB, sectionA)
    assert.ok(
      sectionB.querySelector('[data-dssm-scope-bridge="drawer"]'),
      'bridge re-attached and rendered the workbench UI on the new section',
    )
    assert.ok(policyCalls > 1, 'remount re-probes the policy')
    assert.equal(bundleCalls, policyCalls)

    // 5. dispose() disconnects BOTH observers: a later mount stays untouched.
    dispose()
    const sectionC = document.createElement('section')
    sectionC.className = 'dssm-section'
    body.appendChild(sectionC)
    await sleep(90)
    assert.equal(sectionC.querySelector('[data-dssm-scope-bridge]'), null)
  } finally {
    dispose()
  }
})

test('skills-manager bridge ignores unrelated chat mutations while .dssm-section stays mounted', async () => {
  const dom = createMockDom()
  const { document, body } = dom
  const section = document.createElement('section')
  section.className = 'dssm-section'
  body.appendChild(section)
  const chat = document.createElement('div')
  chat.className = 'chat-log'
  body.appendChild(chat)

  let policyCalls = 0
  const dispose = installSkillsManagerBridge({
    doc: document,
    root: body,
    MutationObserverImpl: dom.MutationObserver,
    fetchPolicy: async () => {
      policyCalls += 1
      return {
        ok: true,
        skills: [{ name: 'alpha', stableSkillId: 'dsh/alpha', modelInvocable: true, descriptionTokens: 12 }],
      }
    },
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    confirmFn: () => false,
    alertFn: () => {},
  })
  try {
    await sleep(90)
    const drawer = section.querySelector('[data-dssm-scope-bridge="drawer"]')
    assert.ok(drawer)
    const probesAfterMount = policyCalls
    const writesAfterMount = dom.sectionWrites()

    // Streaming chat: unrelated appends on a sibling subtree.
    for (let i = 0; i < 12; i += 1) {
      const msg = document.createElement('div')
      msg.className = 'chat-msg'
      msg.textContent = 'token ' + i
      chat.appendChild(msg)
      await sleep(2)
    }
    await sleep(120)

    assert.equal(policyCalls, probesAfterMount, 'no redundant fetchPolicy while the section is intact')
    assert.equal(dom.sectionWrites(), writesAfterMount, 'no redundant syncSkillsManagerSectionDom writes')
    assert.equal(
      section.querySelector('[data-dssm-scope-bridge="drawer"]'),
      drawer,
      'the drawer node was never rebuilt',
    )

    // The content observer is still live: in-section churn re-syncs from cache.
    drawer.remove()
    await sleep(90)
    assert.ok(section.querySelector('[data-dssm-scope-bridge="drawer"]'), 'in-section mutations still re-sync')
    assert.ok(dom.sectionWrites() > writesAfterMount, 'in-section churn writes the section')
    assert.equal(policyCalls, probesAfterMount, 'in-section churn reuses the cached policy')
  } finally {
    dispose()
  }
})

