import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpStatusSubscription } from '../src/client/mcp-slash-source.js'

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

test('MCP SSE guards initial ready replay and reacts to status/governance events', async () => {
  const created = []
  const docListeners = new Map()
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) { docListeners.set(type, fn) },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type)
    },
  }
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      created.push(this)
    }
    addEventListener(type, fn) { this.listeners.set(type, fn) }
    emit(type, payload) { this.listeners.get(type)?.(payload) }
    close() { this.closed = true }
  }
  let reloads = 0
  const statuses = []
  const sub = createMcpStatusSubscription({
    sessionId: 'sess_ready',
    EventSourceImpl: FakeEventSource,
    doc: fakeDoc,
    onReload: () => { reloads += 1 },
    onStatus: (type, payload) => statuses.push([type, payload.sequence]),
    debounceMs: 5,
    baseBackoffMs: 5,
    maxBackoffMs: 10,
  })
  try {
    assert.equal(created.length, 1)
    assert.equal(typeof created[0].listeners.get('ready'), 'function', 'ready listener must be registered')
    created[0].emit('ready', { data: JSON.stringify({ sequence: 4 }) })
    // Replayed initial snapshots at or below the ready baseline must not reload.
    created[0].emit('status', { data: JSON.stringify({ type: 'status', sequence: 4 }) })
    created[0].emit('status', { data: JSON.stringify({ type: 'governance', sequence: 4 }) })
    created[0].emit('status', { data: JSON.stringify({ type: 'tools', sequence: 3 }) })
    await tick(20)
    assert.equal(reloads, 0)
    assert.deepEqual(statuses, [])

    // New status/governance events beyond the baseline notify and debounce one reload.
    created[0].emit('status', { data: JSON.stringify({ type: 'governance', sequence: 5 }) })
    created[0].emit('status', { data: JSON.stringify({ type: 'status', sequence: 6 }) })
    await tick(20)
    assert.deepEqual(statuses, [['governance', 5], ['status', 6]])
    assert.equal(reloads, 1)

    // Duplicate or older sequence numbers are ignored.
    created[0].emit('status', { data: JSON.stringify({ type: 'catalog', sequence: 6 }) })
    created[0].emit('status', { data: JSON.stringify({ type: 'scope', sequence: 2 }) })
    await tick(20)
    assert.equal(reloads, 1)

    // Legacy payloads without a sequence keep working.
    created[0].emit('status', { data: JSON.stringify({ type: 'connections' }) })
    await tick(20)
    assert.equal(reloads, 2)

    // A new ready baseline resets and guards its own replay.
    created[0].emit('ready', { data: JSON.stringify({ sequence: 9 }) })
    created[0].emit('status', { data: JSON.stringify({ type: 'tools', sequence: 8 }) })
    await tick(20)
    assert.equal(reloads, 2)
    created[0].emit('status', { data: JSON.stringify({ type: 'tools', sequence: 10 }) })
    await tick(20)
    assert.equal(reloads, 3)

    // An explicit null sequence is not a numeric baseline/duplicate marker.
    created[0].emit('status', { data: JSON.stringify({ type: 'status', sequence: null }) })
    await tick(20)
    assert.equal(reloads, 4)
  } finally {
    sub.dispose()
  }
})

test('MCP SSE fallback binds onready and suppresses baseline replay too', async () => {
  const created = []
  const docListeners = new Map()
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) { docListeners.set(type, fn) },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type)
    },
  }
  class FallbackEventSource {
    constructor(url) {
      this.url = url
      this.closed = false
      created.push(this)
    }
    close() { this.closed = true }
  }
  let reloads = 0
  const sub = createMcpStatusSubscription({
    sessionId: 'sess_fallback',
    EventSourceImpl: FallbackEventSource,
    doc: fakeDoc,
    onReload: () => { reloads += 1 },
    debounceMs: 5,
    baseBackoffMs: 5,
    maxBackoffMs: 10,
  })
  try {
    assert.equal(created.length, 1)
    assert.equal(typeof created[0].onready, 'function', 'fallback branch must bind onready')
    assert.equal(typeof created[0].onstatus, 'function', 'fallback branch must bind onstatus')
    created[0].onready({ data: JSON.stringify({ sequence: 2 }) })
    created[0].onstatus({ data: JSON.stringify({ type: 'tools', sequence: 2 }) })
    await tick(20)
    assert.equal(reloads, 0)
    created[0].onstatus({ data: JSON.stringify({ type: 'governance', sequence: 3 }) })
    await tick(20)
    assert.equal(reloads, 1)
    created[0].onstatus({ data: 'not json' })
    await tick(20)
    assert.equal(reloads, 1, 'malformed payloads are ignored')
  } finally {
    sub.dispose()
  }
})
