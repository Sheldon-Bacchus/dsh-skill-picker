import test from 'node:test'
import assert from 'node:assert/strict'
import { WF_SMOKE, classifyWorkflowListFailure, isTestWorkflow, selectWorkflows, workflowDraft, workflowListErrorMessage } from '../src/client/workflows.js'

test('workflowDraft builds expected launch prompt', () => {
  assert.equal(
    workflowDraft('科研论文学习工作流'),
    '在当前对话启动已存在的 workflow-lite「科研论文学习工作流」。用 workflow_lite 读取入口，收齐必填项后只编译一次新实例，回报实例号并按原图执行；不另建图，不跳过授权和微停。项目目标：',
  )
  assert.equal(WF_SMOKE, '小闪电工作流跨对话验收')
})

test('isTestWorkflow detects verify prefix, numeric names, and server flag', () => {
  assert.equal(isTestWorkflow({ name: 'verify-smoke' }), true)
  assert.equal(isTestWorkflow({ name: 'VERIFY-Upper' }), true)
  assert.equal(isTestWorkflow({ name: '1' }), true)
  assert.equal(isTestWorkflow({ name: '42' }), true)
  assert.equal(isTestWorkflow({ name: 'custom', isTest: true }), true)
  assert.equal(isTestWorkflow({ name: '科研论文学习工作流', isTest: false }), false)
  assert.equal(isTestWorkflow({ name: '1-draft' }), false)
})

test('selectWorkflows filters test graphs by default, sorts by group/mtime/name, and searches metadata', () => {
  const workflows = [
    { name: 'verify-alpha', mtimeMs: 900, keywords: ['验证节点'] },
    { name: '乙工作流', mtimeMs: 500, description: '论文分析流程', nodeLabels: ['文献检索'] },
    { name: '甲工作流', mtimeMs: 500, keywords: ['图谱'] },
    { name: '最新工作流', mtimeMs: 800, description: '常规模板' },
    { name: '2', mtimeMs: 950, isTest: true },
  ]

  assert.deepEqual(
    selectWorkflows(workflows).map((w) => w.name),
    ['最新工作流', '甲工作流', '乙工作流'],
  )

  assert.deepEqual(
    selectWorkflows(workflows, '', true).map((w) => w.name),
    ['最新工作流', '甲工作流', '乙工作流', '2', 'verify-alpha'],
  )

  assert.deepEqual(
    selectWorkflows(workflows, '文献检索').map((w) => w.name),
    ['乙工作流'],
  )
  assert.deepEqual(
    selectWorkflows(workflows, '图谱').map((w) => w.name),
    ['甲工作流'],
  )
  assert.deepEqual(
    selectWorkflows(workflows, '论文分析').map((w) => w.name),
    ['乙工作流'],
  )
  assert.deepEqual(
    selectWorkflows(workflows, '验证节点', false).map((w) => w.name),
    [],
  )
  assert.deepEqual(
    selectWorkflows(workflows, '验证节点', true).map((w) => w.name),
    ['verify-alpha'],
  )
})

test('workflow list 403 separates host plain-text forbidden from plugin JSON codes', () => {
  assert.deepEqual(classifyWorkflowListFailure(403, 'Forbidden\n'), {
    kind: 'host-forbidden',
    hint: '宿主拒绝了访问',
  })
  assert.equal(workflowListErrorMessage(403, 'forbidden'), 'HTTP 403（宿主拒绝了访问）')

  const plugin = classifyWorkflowListFailure(403, JSON.stringify({
    ok: false,
    code: 'FORBIDDEN',
    error: 'owner token 123 at /internal/path',
  }))
  assert.deepEqual(plugin, { kind: 'plugin-code', hint: '无权访问工作流列表' })
  assert.notEqual(plugin.hint, classifyWorkflowListFailure(403, 'forbidden').hint)
  const message = workflowListErrorMessage(403, JSON.stringify({
    ok: false,
    code: 'FORBIDDEN',
    error: 'owner token 123 at /internal/path',
  }))
  assert.equal(message, 'HTTP 403（无权访问工作流列表）')
  assert.equal(message.includes('owner token'), false)
  assert.equal(message.includes('FORBIDDEN'), false)
})

test('workflow list maps each known plugin code to its own short Chinese hint', () => {
  const cases = [
    ['FORBIDDEN', '无权访问工作流列表'],
    ['OWNER_REQUIRED', '仅宿主所有者可访问工作流列表'],
    ['PEER_INACTIVE', '连接已失效，请刷新页面'],
    ['ADMISSION_FAILED', '宿主身份校验失败'],
    ['CONNECTION_AUTH_UNAVAILABLE', '宿主鉴权服务不可用'],
    ['UNAUTHORIZED', '需要先登录宿主'],
    ['CSRF_ORIGIN_REQUIRED', '请求来源校验失败'],
  ]
  for (const [code, hint] of cases) {
    assert.deepEqual(
      classifyWorkflowListFailure(403, JSON.stringify({ ok: false, code, error: `secret ${code}` })),
      { kind: 'plugin-code', hint },
    )
    const message = workflowListErrorMessage(403, JSON.stringify({ ok: false, code, error: `secret ${code}` }))
    assert.equal(message, `HTTP 403（${hint}）`)
    assert.equal(message.includes('secret'), false)
    assert.equal(message.includes(code), false)
  }
})

test('workflow list ignores unknown codes, malformed JSON, HTML and arbitrary error text', () => {
  const cases = [
    '',
    '   ',
    null,
    undefined,
    '{broken',
    '<html><body>secret stack /srv/internal</body></html>',
    'Forbidden: secret detail',
    JSON.stringify({ ok: false, code: 'UNKNOWN_CODE', error: 'secret detail' }),
    JSON.stringify({ ok: false, error: 'secret detail' }),
    JSON.stringify(['forbidden']),
    JSON.stringify({ ok: true, code: 'FORBIDDEN' }),
  ]
  for (const body of cases) {
    assert.deepEqual(classifyWorkflowListFailure(403, body), {
      kind: 'status',
      hint: '访问工作流列表被拒绝',
    })
    const message = workflowListErrorMessage(403, body)
    assert.equal(message, 'HTTP 403（访问工作流列表被拒绝）')
    assert.equal(message.includes('secret'), false)
    assert.equal(message.includes('UNKNOWN_CODE'), false)
  }
})

test('workflow list keeps the status and uses safe hints for other failures', () => {
  assert.equal(workflowListErrorMessage(401, 'nope'), 'HTTP 401（需要先登录宿主）')
  assert.equal(workflowListErrorMessage(404, 'secret'), 'HTTP 404（工作流接口不存在）')
  assert.equal(workflowListErrorMessage(405, 'secret'), 'HTTP 405（工作流接口不支持该请求）')
  assert.equal(workflowListErrorMessage(429, 'secret'), 'HTTP 429（请求过于频繁，请稍后重试）')
  assert.equal(workflowListErrorMessage(500, 'secret stack'), 'HTTP 500（宿主服务暂时不可用）')
  assert.equal(workflowListErrorMessage(503, '<html>secret</html>'), 'HTTP 503（宿主服务暂时不可用）')
  assert.equal(workflowListErrorMessage(418, 'secret'), 'HTTP 418（加载工作流失败，请稍后重试）')
  assert.equal(workflowListErrorMessage(200, 'not json'), 'HTTP 200（响应格式错误）')
  assert.equal(
    workflowListErrorMessage(200, JSON.stringify({ ok: true, workflows: 'nope' })),
    'HTTP 200（响应格式错误）',
  )
})
