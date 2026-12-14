import test from 'node:test'
import assert from 'node:assert/strict'
import { WF_SMOKE, isTestWorkflow, selectWorkflows, workflowDraft } from '../src/client/workflows.js'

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
