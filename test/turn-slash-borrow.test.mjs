import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  classifyMcpServerTools,
  formatMcpToolStatusLabel,
  isMcpToolAvailable,
} from '../src/client/mcp-slash-source.js'
import {
  fetchBorrowableSkills,
  fetchSkillBundles,
  grantBorrowableSkill,
  grantSessionSkill,
} from '../src/client/skill-scope-client.js'
import {
  __resetSlashStateForTests,
  invalidateSlashSkillCache,
  warmSlashSkill,
  wrapSkillSource,
} from '../src/client/slash-source.js'

test('MCP status helpers recognize session_active and always_tool alongside session_ttl', () => {
  assert.equal(isMcpToolAvailable({ status: 'available' }), true)
  assert.equal(isMcpToolAvailable({ status: 'session_granted' }), true)
  assert.equal(isMcpToolAvailable({ status: 'session_active' }), true)
  assert.equal(isMcpToolAvailable({ status: 'session_ttl' }), true)
  assert.equal(isMcpToolAvailable({ status: 'always_tool' }), true)
  assert.equal(isMcpToolAvailable({ status: 'enableable' }), false)

  assert.equal(formatMcpToolStatusLabel('session_active'), '本会话已激活')
  assert.equal(formatMcpToolStatusLabel('always_tool'), '单工具自动注入')
  assert.equal(formatMcpToolStatusLabel('session_ttl'), '本会话临时可用')
  assert.equal(formatMcpToolStatusLabel('session_granted'), '本会话已授权')

  const classified = classifyMcpServerTools({
    serverName: 'gitnexus',
    connectionKey: 'conn_git',
    tools: [
      { publicName: 'mcp__gitnexus__query', toolName: 'query', status: 'session_active' },
      { publicName: 'mcp__gitnexus__impact', toolName: 'impact', status: 'always_tool' },
      { publicName: 'mcp__gitnexus__cypher', toolName: 'cypher', status: 'session_ttl' },
      { publicName: 'mcp__gitnexus__rename', toolName: 'rename', status: 'enableable' },
    ],
  })
  assert.deepEqual(classified.availableTools.map((t) => t.toolName), ['query', 'impact', 'cypher'])
  assert.deepEqual(classified.enableableTools.map((t) => t.toolName), ['rename'])
})

test('grantSessionSkill and grantBorrowableSkill pass optional grantScope to POST /dsh-skill-scope/grant', async () => {
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null
      calls.push({ url: String(url), method: init?.method ?? 'GET', body })
      return new Response(
        JSON.stringify({ ok: true, grantScope: body?.grantScope ?? 'session' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const turnRes = await grantSessionSkill({
      sessionId: 'sess_turn_1',
      stableSkillId: 'bio-lib:scvi',
      grantScope: 'turn',
      explicitUserAction: true,
      actor: 'user',
      actionSource: 'slash-menu',
    })
    assert.equal(turnRes.ok, true)
    assert.equal(turnRes.grantScope, 'turn')
    assert.deepEqual(calls.at(-1), {
      url: '/dsh-skill-scope/grant',
      method: 'POST',
      body: {
        sessionId: 'sess_turn_1',
        stableSkillId: 'bio-lib:scvi',
        explicitUserAction: true,
        grantScope: 'turn',
        actor: 'user',
        actionSource: 'slash-menu',
      },
    })

    const sessionRes = await grantSessionSkill({
      sessionId: 'sess_turn_1',
      stableSkillId: 'bio-lib:scanpy',
      grantScope: 'session',
    })
    assert.equal(sessionRes.ok, true)
    assert.deepEqual(calls.at(-1).body, {
      sessionId: 'sess_turn_1',
      stableSkillId: 'bio-lib:scanpy',
      explicitUserAction: true,
      grantScope: 'session',
    })

    const borrowTurnRes = await grantBorrowableSkill({
      sessionId: 'sess_turn_1',
      items: [{ stableSkillId: 'cadd-lib:vina', name: 'vina', projectName: 'cadd-lib', ambiguous: false }],
      stableSkillId: 'cadd-lib:vina',
      grantScope: 'turn',
    })
    assert.equal(borrowTurnRes.ok, true)
    assert.deepEqual(calls.at(-1).body, {
      sessionId: 'sess_turn_1',
      stableSkillId: 'cadd-lib:vina',
      explicitUserAction: true,
      grantScope: 'turn',
    })
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('fetchBorrowableSkills and fetchSkillBundles preserve turn grantScope and source metadata', async () => {
  const prevFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('/dsh-skill-scope/bundles')) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'sess_meta',
            bundles: [
              {
                id: 'bio',
                label: '@生信',
                items: [
                  {
                    stableSkillId: 'bio-lib:scvi',
                    name: 'scvi',
                    projectName: 'bio-lib',
                    alreadyGranted: true,
                    grantScope: 'turn',
                    source: 'turn-grant',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          sessionId: 'sess_meta',
          candidates: [
            {
              stableSkillId: 'bio-lib:scvi',
              name: 'scvi',
              projectName: 'bio-lib',
              description: '单细胞工具',
              alreadyGranted: true,
              grantScope: 'turn',
              source: 'turn-grant',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const borrowRes = await fetchBorrowableSkills({ sessionId: 'sess_meta', query: 'scvi' })
    assert.equal(borrowRes.ok, true)
    assert.equal(borrowRes.items[0].grantScope, 'turn')
    assert.equal(borrowRes.items[0].source, 'turn-grant')

    const bundlesRes = await fetchSkillBundles({ sessionId: 'sess_meta' })
    assert.equal(bundlesRes.ok, true)
    assert.equal(bundlesRes.bundles[0].items[0].grantScope, 'turn')
    assert.equal(bundlesRes.bundles[0].items[0].source, 'turn-grant')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('wrapSkillSource keeps zero-await cache hits, appends cross-project borrow section, and triggers onBorrowPick', async () => {
  __resetSlashStateForTests()
  try {
    let originalCallCount = 0
    let borrowFetchCalls = 0
    const borrowPicks = []
    const localPicks = []
    const originalPickedArgs = []

    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates() {
        originalCallCount += 1
        // Simulate real async host RPC latency
        await new Promise((resolve) => setTimeout(resolve, 25))
        return [
          { name: 'local-plan', description: '本地规划' },
          { name: 'shared-collide', description: '本地同名技能' },
        ]
      },
      onPick(args) {
        originalPickedArgs.push(args)
        return { text: `/${args.candidate.name} ` }
      },
    }

    const unwrap = wrapSkillSource(source, {
      rank: (items, q) => {
        const query = String(q ?? '').trim().toLowerCase()
        return query === ''
          ? items
          : items.filter((item) => item.name.toLowerCase().includes(query))
      },
      order: -1,
      onPick: (name, sid) => localPicks.push({ name, sid }),
      borrowSource: async ({ sessionId, query }) => {
        borrowFetchCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 25))
        assert.equal(sessionId, 'sess_race')
        assert.equal(typeof query, 'string')
        return {
          ok: true,
          items: [
            {
              stableSkillId: 'bio-lib:scvi',
              name: 'scvi',
              projectName: 'bio-lib',
              description: '单细胞转录组分析',
              alreadyVisible: false,
              alreadyGranted: false,
              duplicateId: false,
              ambiguous: false,
            },
            {
              stableSkillId: 'manhua:visible-item',
              name: 'visible-item',
              projectName: 'manhua',
              description: '已在本地',
              alreadyVisible: true,
              alreadyGranted: false,
              duplicateId: false,
              ambiguous: false,
            },
            {
              stableSkillId: 'manhua:granted-item',
              name: 'granted-item',
              projectName: 'manhua',
              description: '已授权',
              alreadyVisible: false,
              alreadyGranted: true,
              duplicateId: false,
              ambiguous: false,
            },
            {
              stableSkillId: 'manhua:dup-id',
              name: 'dup-id-skill',
              projectName: 'manhua',
              description: '重复ID',
              alreadyVisible: false,
              alreadyGranted: false,
              duplicateId: true,
              ambiguous: false,
            },
            {
              stableSkillId: 'manhua:ambig',
              name: 'ambig-skill',
              projectName: 'manhua',
              description: '歧义项',
              alreadyVisible: false,
              alreadyGranted: false,
              duplicateId: false,
              ambiguous: true,
            },
            {
              stableSkillId: 'other:shared-collide',
              name: 'shared-collide',
              projectName: 'other-lib',
              description: '与本地同名碰撞',
              alreadyVisible: false,
              alreadyGranted: false,
              duplicateId: false,
              ambiguous: false,
            },
          ],
        }
      },
      onBorrowPick: async (candidate, sessionId) => {
        borrowPicks.push({ candidate, sessionId })
      },
    })

    // Prime both local itemCache and borrowCache via warmSlashSkill
    warmSlashSkill('sess_race')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(originalCallCount, 1)
    assert.equal(borrowFetchCalls, 1)

    // CRITICAL settle-race check (issue #14):
    // 1) Cache-hit candidates() settles synchronously (0 await hops) ahead of an unattached Promise.resolve('sentinel')
    const directWinner = await Promise.race([
      source.candidates({ sessionId: 'sess_race' }, { query: '' }),
      Promise.resolve('sentinel'),
    ])
    assert.ok(Array.isArray(directWinner), 'cache-hit candidates() must settle synchronously before sentinel')

    // 2) Cache-hit candidates() beats a 1-await rival (such as the official command source)
    const winner = await Promise.race([
      source.candidates({ sessionId: 'sess_race' }, { query: '' }).then((items) => ({
        who: 'skill-source',
        items,
      })),
      (async () => {
        await Promise.resolve()
        return { who: 'one-await-rival' }
      })(),
    ])
    assert.equal(winner.who, 'skill-source')

    const allNames = winner.items.map((item) => item.name)
    assert.deepEqual(allNames, ['local-plan', 'shared-collide', 'scvi'])

    const borrowed = winner.items.find((item) => item.name === 'scvi')
    assert.equal(borrowed.section, '跨项目借用（仅本轮生效）')
    assert.equal(borrowed.description, '[跨项目·bio-lib] 单细胞转录组分析')
    assert.equal(borrowed.borrowCandidate, true)
    assert.equal(borrowed.stableSkillId, 'bio-lib:scvi')

    // Querying for 'scvi' also settles synchronously on cache hit and matches borrowed item
    const queryWinner = await Promise.race([
      source.candidates({ sessionId: 'sess_race' }, { query: 'scvi' }),
      Promise.resolve('sentinel'),
    ])
    assert.ok(Array.isArray(queryWinner), 'query cache-hit candidates() must settle synchronously before sentinel')
    assert.deepEqual(queryWinner.map((i) => i.name), ['scvi'])

    // Picking cross-project candidate triggers onBorrowPick and returns { text: '/scvi ' }
    const pickResult = source.onPick({
      candidate: borrowed,
      projection: { sessionId: 'sess_race' },
    })
    assert.deepEqual(pickResult, { text: '/scvi ' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(borrowPicks.length, 1)
    assert.equal(borrowPicks[0].candidate.stableSkillId, 'bio-lib:scvi')
    assert.equal(borrowPicks[0].sessionId, 'sess_race')
    assert.equal(originalPickedArgs.length, 1)

    // Picking a local skill does NOT trigger onBorrowPick
    const localPickResult = source.onPick({
      candidate: winner.items[0],
      projection: { sessionId: 'sess_race' },
    })
    assert.deepEqual(localPickResult, { text: '/local-plan ' })
    assert.equal(borrowPicks.length, 1)
    assert.deepEqual(localPicks.map((p) => p.name), ['scvi', 'local-plan'])

    invalidateSlashSkillCache('sess_race')
    unwrap()
  } finally {
    __resetSlashStateForTests()
  }
})

test('built lib/client.js includes turn-scoped grant, slash borrow section, and panel controls', async () => {
  const clientCode = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const hasLiteralOrEscaped = (text) => {
    const escaped = Array.from(text)
      .map((ch) => (ch.charCodeAt(0) > 0x7f ? `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}` : ch))
      .join('')
    return clientCode.includes(text) || clientCode.includes(escaped)
  }
  assert.ok(hasLiteralOrEscaped('跨项目借用（仅本轮生效）'))
  assert.ok(hasLiteralOrEscaped('仅本轮使用'))
  assert.ok(hasLiteralOrEscaped('本轮临时'))
  assert.ok(clientCode.includes('session_active'))
  assert.ok(clientCode.includes('always_tool'))
  assert.ok(clientCode.includes('slash-menu'))
  assert.ok(clientCode.includes('grantScope'))
})
