import { WORKFLOW_CHANNEL, WORKFLOW_LIST_METHOD } from '../workflow-connection.js'

export const WF_SMOKE = '小闪电工作流跨对话验收'

export async function loadWorkflowList(connection, signal) {
  const rpc = connection?.rpc
  if (typeof rpc?.call !== 'function') throw new Error('工作流列表所需的宿主连接不可用')
  const result = await rpc.call(WORKFLOW_CHANNEL, WORKFLOW_LIST_METHOD, {}, signal)
  if (result?.ok === false) throw new Error(result.error?.message || '工作流列表请求被拒绝')
  if (result?.ok !== true || !Array.isArray(result.value?.workflows)) throw new Error('响应格式错误')
  return result.value.workflows
}

export function workflowDraft(name) {
  return `在当前对话启动已存在的 workflow-lite「${name}」。用 workflow_lite 读取入口，收齐必填项后只编译一次新实例，回报实例号并按原图执行；不另建图，不跳过授权和微停。项目目标：`
}

export function isTestWorkflow(workflow) {
  return workflow.isTest === true || /^verify-/i.test(workflow.name) || /^\d+$/.test(workflow.name)
}

export function selectWorkflows(workflows, query = '', showTests = false) {
  const keyword = query.trim().toLowerCase()
  return workflows.filter((workflow) => {
    if (!showTests && isTestWorkflow(workflow)) return false
    return [workflow.name, workflow.description, ...(workflow.keywords || []), ...(workflow.nodeLabels || [])]
      .filter(Boolean).join(' ').toLowerCase().includes(keyword)
  }).slice().sort((a, b) => {
    const group = Number(isTestWorkflow(a)) - Number(isTestWorkflow(b))
    const time = b.mtimeMs - a.mtimeMs
    return group || time || a.name.localeCompare(b.name, 'zh-CN')
  })
}
