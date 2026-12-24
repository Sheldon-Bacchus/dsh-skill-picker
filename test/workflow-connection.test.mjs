import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/index.js'
import * as client from '../src/client/workflows.js'
import { fileURLToPath } from 'node:url'

function registerRoute(workflowsDir) {
  let registered
  const scope = {
    connection: { fetch: { register(route) { registered = route; return () => {} } } },
    effect(fn) { fn() },
  }
  apply({ inject(keys, fn) { assert.deepEqual(keys, ['connection']); fn(scope) }, effect() {} }, { workflowsDir })
  return registered
}

test('workflow listing travels through the owner-only Connection route', async () => {
  let transport
  const registered = registerRoute('missing')
  assert.equal(registered?.path, '/api/dsh-skill-picker/workflows')
  assert.deepEqual(registered.methods, ['POST'])
  const signal = new AbortController().signal
  const connection = { rpc: { async call(channel, endpoint, payload, suppliedSignal) {
    assert.equal(this, connection.rpc)
    assert.equal(suppliedSignal, signal)
    assert.equal(`${channel}/${endpoint}`, registered.path)
    transport = new Request(`http://localhost${registered.path}`, { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'workflow-test-1', method: endpoint, payload }) })
    const response = await registered.fetch(transport)
    assert.equal(response.status, 200)
    const envelope = await response.json()
    assert.equal(envelope.type, 'server-response')
    assert.equal(envelope.rpcId, 'workflow-test-1')
    return envelope.result
  } } }
  assert.deepEqual(await client.loadWorkflowList(connection, signal), [])
  const malformed = await registered.fetch(new Request(transport.url, { method: 'POST', body: '{}' }))
  assert.equal(malformed.status, 400)
})

test('host read failure returns a Connection-compatible error envelope', async () => {
  const route = registerRoute(fileURLToPath(import.meta.url))
  const request = new Request(`http://localhost${route.path}`, { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'io-error', method: 'dsh-skill-picker/workflows', payload: {} }) })
  const response = await route.fetch(request)
  assert.deepEqual(await response.json(), { type: 'server-response', rpcId: 'io-error', result: { ok: false, error: { code: 'internal', message: '无法读取工作流列表', details: {} } } })
})

test('list errors are visible without falling back to an unprotected fetch', async () => {
  await assert.rejects(() => client.loadWorkflowList(undefined), /连接/)
  await assert.rejects(() => client.loadWorkflowList({ rpc: { call: async () => ({ ok: false, error: { code: 'forbidden', message: 'not allowed' } }) } }), /not allowed/)
  await assert.rejects(() => client.loadWorkflowList({ rpc: { call: async () => ({ ok: true, value: {} }) } }), /响应格式错误/)
})
