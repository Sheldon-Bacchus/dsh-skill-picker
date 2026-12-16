export const WF_SMOKE = '小闪电工作流跨对话验收'

// Only codes this plugin itself emits are translated; server text is never echoed.
const WORKFLOW_PLUGIN_ERROR_HINTS = {
  FORBIDDEN: '无权访问工作流列表',
  OWNER_REQUIRED: '仅宿主所有者可访问工作流列表',
  PEER_INACTIVE: '连接已失效，请刷新页面',
  ADMISSION_FAILED: '宿主身份校验失败',
  CONNECTION_AUTH_UNAVAILABLE: '宿主鉴权服务不可用',
  UNAUTHORIZED: '需要先登录宿主',
  CSRF_ORIGIN_REQUIRED: '请求来源校验失败',
}

function workflowStatusHint(status) {
  if (status === 401) return '需要先登录宿主'
  if (status === 403) return '访问工作流列表被拒绝'
  if (status === 404) return '工作流接口不存在'
  if (status === 405) return '工作流接口不支持该请求'
  if (status === 429) return '请求过于频繁，请稍后重试'
  if (status >= 500) return '宿主服务暂时不可用'
  return '加载工作流失败，请稍后重试'
}

/** Classify a failed workflow-list response without retaining any of its body text. */
export function classifyWorkflowListFailure(status, body) {
  const trimmed = typeof body === 'string' ? body.trim() : ''
  // The host's admission layer can answer before this plugin sees the request.
  if (trimmed.toLowerCase() === 'forbidden') {
    return { kind: 'host-forbidden', hint: '宿主拒绝了访问' }
  }
  try {
    const data = JSON.parse(trimmed)
    if (data !== null && typeof data === 'object' && !Array.isArray(data) && data.ok !== true) {
      const code = typeof data.code === 'string' ? data.code : ''
      if (Object.hasOwn(WORKFLOW_PLUGIN_ERROR_HINTS, code)) {
        return { kind: 'plugin-code', hint: WORKFLOW_PLUGIN_ERROR_HINTS[code] }
      }
    }
  } catch {}
  if (Number.isInteger(status) && status >= 200 && status < 300) {
    return { kind: 'malformed', hint: '响应格式错误' }
  }
  return { kind: 'status', hint: workflowStatusHint(status) }
}

/** Short Chinese message for the workflow tab; keeps the HTTP status but never the response text. */
export function workflowListErrorMessage(status, body) {
  const { hint } = classifyWorkflowListFailure(status, body)
  return `HTTP ${status}（${hint}）`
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
