import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises'
import path from 'node:path'
import { apply } from '../src/index.js'

function route(workflowsDir, principal, { peer, onAdmit } = {}) {
  let handler
  let admitCalls = 0
  const ctx = {
    effect(fn, name) { if (name === 'dsh-skill-picker: routes') fn() },
    webServer: { register(route) { handler = route.handler } },
    get() { return principal === null ? undefined : { admit: () => { admitCalls += 1; onAdmit?.(); return principal === 'rejected' ? { rejection: 401 } : { peer: { principal: { kind: principal } } } } } },
  }
  apply(ctx, { workflowsDir })
  const request = async (method = 'GET') => {
    let status, headers, body
    const res = { writeHead(s, h) { status = s; headers = h }, end(b) { body = b } }
    await handler({ url: '/dsh-skill-picker/workflows', method, headers: {} }, res, peer)
    return { status, headers, body: body ? JSON.parse(body) : null }
  }
  request.admitCalls = () => admitCalls
  return request
}

test('workflows route enforces owner and read-only methods', async () => {
  assert.equal((await route('missing', 'rejected')()).status, 401)
  assert.equal((await route('missing', 'user')()).status, 403)
  const request = route('missing', 'owner')
  assert.deepEqual((await request()).body, { ok: true, workflows: [] })
  assert.equal((await request('POST')).status, 405)
  const head = await request('HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
})

test('workflows route trusts a live host-verified owner peer without re-admission', async () => {
  const request = route('missing', 'owner', {
    peer: { principal: { kind: 'owner' }, signal: { aborted: false } },
  })
  const response = await request()
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, workflows: [] })
  assert.equal(request.admitCalls(), 0, 'host-admitted owner peer must not be admitted again')
  assert.equal((await request('POST')).status, 405)
  assert.equal(request.admitCalls(), 0)
})

test('workflows route rejects non-owner, aborted, or malformed host peers without fallback', async () => {
  const cases = [
    [{ principal: { kind: 'user' }, signal: { aborted: false } }, 403],
    [{ principal: { kind: 'owner' }, signal: { aborted: true } }, 401],
    [{ principal: { kind: 'owner' } }, 401],
    [null, 403],
  ]
  for (const [peer, status] of cases) {
    // The legacy path would have admitted this connection as owner; the host
    // peer must decide on its own and never fall back to connection.admit.
    const request = route('missing', 'owner', { peer })
    const response = await request()
    assert.equal(response.status, status)
    assert.equal(response.body.ok, false)
    assert.equal(request.admitCalls(), 0)
  }
})

test('workflows route keeps legacy admission when the host passes no peer', async () => {
  const request = route('missing', 'owner')
  assert.equal((await request()).status, 200)
  assert.equal(request.admitCalls(), 1)
  const rejected = route('missing', 'rejected')
  assert.equal((await rejected()).status, 401)
  assert.equal(rejected.admitCalls(), 1)
})

test('workflows scan extracts metadata and skips bad files', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'test', 'workflows-'))
  try {
    await writeFile(path.join(dir, '项目.json'), JSON.stringify({ workflowId: 'wf-1', nodes: [{ data: { label: '搜索节点', description: '分析需求' } }, { data: { label: '搜索节点' } }] }))
    await writeFile(path.join(dir, 'broken.json'), '{')
    for (const name of ['verify-check', 'VERIFY-foo', '1', '2', '3', '4']) await writeFile(path.join(dir, name + '.json'), '{}')
    await mkdir(path.join(dir, 'nested.json'))
    const data = (await route(dir, 'owner')()).body
    assert.equal(data.ok, true)
    assert.equal(data.workflows.length, 7)
    const main = data.workflows[0]
    assert.equal(main.name, '项目')
    assert.equal(main.file, '项目.json')
    assert.equal(main.workflowId, 'wf-1')
    assert.equal(main.nodeCount, 2)
    assert.equal(typeof main.mtimeMs, 'number')
    assert.ok(main.updatedAt)
    assert.deepEqual(main.keywords, ['搜索节点', '分析需求'])
    assert.equal(main.isTest, false)
    assert.ok(data.workflows.slice(1).every(item => item.isTest))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('workflows scan reflects edits, fixes, new files and deletions on the next request', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'test', 'workflows-'))
  try {
    const request = route(dir, 'owner')
    const alpha = path.join(dir, 'alpha.json')
    const beta = path.join(dir, 'beta.json')
    const broken = path.join(dir, 'broken.json')
    await writeFile(alpha, JSON.stringify({ workflowId: 'a1', nodes: [{ data: { label: '旧节点' } }] }))
    await writeFile(beta, JSON.stringify({ workflowId: 'b1', nodes: [] }))
    await writeFile(broken, '{')

    let data = (await request()).body
    assert.deepEqual(data.workflows.map(item => item.name).sort(), ['alpha', 'beta'])
    assert.equal(data.workflows.find(item => item.name === 'alpha').workflowId, 'a1')

    // Rewrite alpha with a changed graph, add a file, remove beta and repair broken.
    await writeFile(alpha, JSON.stringify({ workflowId: 'a2', nodes: [{ data: { label: '新节点', description: '改了' } }, { data: { label: '第二' } }] }))
    const later = new Date(Date.now() + 5000)
    await utimes(alpha, later, later)
    await writeFile(path.join(dir, 'gamma.json'), JSON.stringify({ workflowId: 'c1', nodes: [] }))
    await rm(beta)
    await writeFile(broken, JSON.stringify({ workflowId: 'fix', nodes: [] }))

    data = (await request()).body
    assert.deepEqual(data.workflows.map(item => item.name).sort(), ['alpha', 'broken', 'gamma'])
    const updated = data.workflows.find(item => item.name === 'alpha')
    assert.equal(updated.workflowId, 'a2')
    assert.equal(updated.nodeCount, 2)
    assert.deepEqual(updated.keywords, ['新节点', '改了', '第二'])
    assert.equal(updated.updatedAt, later.toISOString())
    assert.ok(data.workflows.every(item => item.name !== 'beta'))

    // Deleting the directory drops its cache and yields an empty list.
    await rm(dir, { recursive: true, force: true })
    assert.deepEqual((await request()).body, { ok: true, workflows: [] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('workflows scan cache stays isolated per directory', async () => {
  const dirA = await mkdtemp(path.join(process.cwd(), 'test', 'workflows-a-'))
  const dirB = await mkdtemp(path.join(process.cwd(), 'test', 'workflows-b-'))
  try {
    await writeFile(path.join(dirA, 'same.json'), JSON.stringify({ workflowId: 'from-a', nodes: [] }))
    await writeFile(path.join(dirB, 'same.json'), JSON.stringify({ workflowId: 'from-b', nodes: [] }))
    const requestA = route(dirA, 'owner')
    const requestB = route(dirB, 'owner')
    assert.equal((await requestA()).body.workflows[0].workflowId, 'from-a')
    assert.equal((await requestB()).body.workflows[0].workflowId, 'from-b')
    assert.equal((await requestA()).body.workflows[0].workflowId, 'from-a')
  } finally {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
})
