import assert from 'node:assert/strict'
import test from 'node:test'

import {
  __resetSlashStateForTests,
  fallbackSource,
  installSlashFuzzy,
  slashEnhancementMode,
} from '../src/client/slash-source.js'

test('installSlashFuzzy registers fallbackSource when official ui-skill is absent and forwards sessionId', async () => {
  __resetSlashStateForTests()
  try {
    const registered = []
    let unregistered = 0
    const inputTriggers = {
      live: { sources: [] },
      registerSource(source) {
        registered.push(source)
        return () => {
          unregistered += 1
        }
      },
    }

    const listCalls = []
    const rankCalls = []
    const pickCalls = []

    const dispose = installSlashFuzzy(
      inputTriggers,
      {
        order: -1,
        list: async (session) => {
          listCalls.push(session?.sessionId)
          return [
            { name: 'alpha', description: 'Alpha skill' },
            { name: 'beta', description: 'Beta skill' },
          ]
        },
        rank: (items, query, sid) => {
          rankCalls.push({ query, sid, count: items.length })
          return [...items].reverse()
        },
        onPick: (name, sid) => {
          pickCalls.push({ name, sid })
        },
      },
      { attempts: 0, intervalMs: 1 },
    )

    assert.equal(slashEnhancementMode(), 'fallback')
    assert.equal(registered.length, 1)
    assert.equal(registered[0].trigger, '/')
    assert.equal(registered[0].name, 'skill')
    assert.equal(registered[0].order, -1)

    // 1. session.sessionId path
    const res1 = await registered[0].candidates({ sessionId: 'sess_ws_1' }, { query: 'al' })
    assert.deepEqual(res1.map((i) => i.name), ['beta', 'alpha'])
    assert.deepEqual(listCalls, ['sess_ws_1'])
    assert.deepEqual(rankCalls, [{ query: 'al', sid: 'sess_ws_1', count: 2 }])

    // 2. args.projection.sessionId & args.sessionId fallback paths
    await registered[0].candidates(undefined, { projection: { sessionId: 'sess_ws_2' }, query: '' })
    await registered[0].candidates({}, { sessionId: 'sess_ws_3', query: 'be' })
    assert.deepEqual(listCalls, ['sess_ws_1', 'sess_ws_2', 'sess_ws_3'])
    assert.deepEqual(rankCalls.map((c) => c.sid), ['sess_ws_1', 'sess_ws_2', 'sess_ws_3'])

    // 3. onPick forwards sid from projection/args or falls back to lastSessionId
    const pickedA = registered[0].onPick({ candidate: { name: 'alpha' }, projection: { sessionId: 'sess_ws_1' } })
    const pickedB = registered[0].onPick({ candidate: { name: 'beta' }, sessionId: 'sess_ws_2' })
    const pickedC = registered[0].onPick({ candidate: { name: 'alpha' } })
    assert.deepEqual(pickedA, { text: '/alpha ' })
    assert.deepEqual(pickedB, { text: '/beta ' })
    assert.deepEqual(pickedC, { text: '/alpha ' })
    assert.deepEqual(pickCalls, [
      { name: 'alpha', sid: 'sess_ws_1' },
      { name: 'beta', sid: 'sess_ws_2' },
      { name: 'alpha', sid: 'sess_ws_3' },
    ])

    dispose()
    assert.equal(unregistered, 1)
    assert.equal(slashEnhancementMode(), undefined)
  } finally {
    __resetSlashStateForTests()
  }
})

test('fallbackSource degrades gracefully to [] when list throws or returns non-array', async () => {
  const throwingSource = fallbackSource({
    list: async () => {
      throw new Error('skills RPC unavailable')
    },
    rank: (items) => items,
  })
  assert.deepEqual(await throwingSource.candidates({ sessionId: 'sess_err' }, { query: '' }), [])

  const badReturnSource = fallbackSource({
    list: async () => null,
    rank: (items) => items,
  })
  assert.deepEqual(await badReturnSource.candidates({ sessionId: 'sess_null' }, { query: '' }), [])
})
