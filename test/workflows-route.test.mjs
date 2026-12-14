import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { apply } from '../src/index.js'

function route(workflowsDir, principal) {
  let handler
  const ctx = {
    effect(fn, name) { if (name === 'dsh-skill-picker: routes') fn() },
    webServer: { register(route) { handler = route.handler } },
    get() { return principal === null ? undefined : { admit: () => principal === 'rejected' ? { rejection: 401 } : { peer: { principal: { kind: principal } } } } },
  }
  apply(ctx, { workflowsDir })
  return async (method = 'GET') => {
    let status, headers, body
    const res = { writeHead(s, h) { status = s; headers = h }, end(b) { body = b } }
    await handler({ url: '/dsh-skill-picker/workflows', method, headers: {} }, res)
    return { status, headers, body: body ? JSON.parse(body) : null }
  }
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
