/**
 * Option B Companion Extension core logic for `@michengai/dsh-skills-manager`.
 *
 * Pure helpers + DOM bridge controller kept free of JSX so both the browser
 * bundle and `node --test` can import and verify path matching, token
 * calibration, 404 silent fallback, bundle validation, and Observer cleanup.
 *
 * Never modifies `@michengai/dsh-skills-manager` package files or `roots.json`.
 *
 * @module dsh-skill-picker/client/skills-manager-bridge-core
 */

import {
  applyInvocationPolicyWithLockConfirm,
  fetchPolicyBundles,
  fetchSkillCatalog,
  fetchSkillCatalogCompare,
  fetchSkillCatalogDetail,
  fetchSkillScopePolicy,
  grantBorrowableSkill,
  matchCatalogSkill,
  revokeBorrowableSkill,
  scanSkillCatalog,
  setSkillInvocationPolicy,
  submitSkillCatalogFeedback,
  updateSkillBundles,
  drillGitHubSkill as drillGitHubSkillRequest,
  fetchExternalLedger as fetchExternalLedgerRequest,
  installOneGitHubSkill as installOneGitHubSkillRequest,
  searchGitHubSkills as searchGitHubSkillsRequest,
} from './skill-scope-client.js'
import { invalidateSlashSkillCache } from './slash-source.js'

export { matchCatalogSkill }

export const MAX_BUNDLE_SKILLS = 12
export const BRIDGE_ATTR = 'data-dssm-scope-bridge'
export const BRIDGE_STYLE_ID = 'dssm-scope-bridge-styles'

/** Normalize a skill directory or SKILL.md path for cross-platform matching. */
export function normalizeBridgeSkillPath(rawPath) {
  if (typeof rawPath !== 'string') return ''
  let p = rawPath.trim()
  if (p === '') return ''
  const isUnc = p.startsWith('\\\\') || p.startsWith('//')
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (isUnc && !p.startsWith('//')) p = `/${p}`
  p = p.replace(/\/SKILL\.md$/i, '')
  if (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.slice(0, -1)
  }
  if (/^[A-Za-z]:/.test(p)) {
    p = p.toLowerCase()
  }
  return p
}

/** Whether a policy skill entry is effectively model-invocable (`=== true`). */
export function isPolicySkillModelInvocable(skill) {
  if (!skill || typeof skill !== 'object') return false
  if (typeof skill.effectiveModelInvocable === 'boolean') return skill.effectiveModelInvocable
  if (typeof skill.invocation?.modelInvocable === 'boolean') return skill.invocation.modelInvocable
  if (typeof skill.modelInvocable === 'boolean') return skill.modelInvocable
  return false
}

/**
 * Whether a policy skill entry belongs to a read-only borrowable library.
 *
 * `GET /dsh-skill-scope/policy` (see `getPolicyOverview`) reports these as
 * `scopeLayer: 'library'` with `source: 'library'` — not "borrowable". All
 * spellings are accepted so older fixtures/kernels keep working.
 */
export function isPolicySkillBorrowable(skill) {
  if (!skill || typeof skill !== 'object') return false
  const layer = String(skill.scopeLayer ?? skill.layer ?? '').toLowerCase()
  if (layer === 'library' || layer === 'borrowable' || layer === 'borrow') return true
  if (skill.borrowableOnly === true) return true
  return String(skill.source ?? '').toLowerCase() === 'library'
}

/** Map a policy skill's scope layer to its「全局 / 本项目 / 借用」badge descriptor. */
export function formatScopeLayerBadge(skill) {
  if (isPolicySkillBorrowable(skill)) {
    const src = skill?.projectName ? `跨项目 · ${skill.projectName}` : '跨项目'
    return {
      kind: 'borrowable',
      label: '跨项目库',
      title: `跨项目库（只读托管，0 上下文 Token）：${src}`,
    }
  }
  const layer = String(skill?.scopeLayer ?? skill?.layer ?? '').toLowerCase()
  if (layer === 'project' || layer === 'workspace' || layer === 'project-dsh' || layer === 'project-agents') {
    const proj = String(skill?.projectName ?? '').trim()
    return {
      kind: 'project',
      label: '本项目',
      title: proj ? `项目专属技能（${proj}）` : '项目专属技能',
    }
  }
  return {
    kind: 'global',
    label: '全局',
    title: '全局共享技能',
  }
}

function mapRootKeyHints(rootKey) {
  const k = String(rootKey ?? '').trim().toLowerCase()
  if (k === 'dsh') return ['user-dsh', 'dsh', 'global']
  if (k === 'agents') return ['user-agents', 'agents', 'global']
  if (k === 'claude') return ['user-claude', 'claude']
  if (k === 'codex') return ['user-codex', 'codex']
  if (k.startsWith('project-dsh:')) return ['project-dsh', 'project']
  if (k.startsWith('project-agents:')) return ['project-agents', 'project']
  return k ? [k] : []
}

/**
 * Match one rendered `.dssm-skill-row` (`{ rowName, rootKey, rootPath }`) against
 * the `GET /dsh-skill-scope/policy` `skills` array.
 *
 * Priority:
 * 1. Exact normalized `canonicalPath` / `path` match (via `rootPath + '/' + rowName` or suffix match).
 * 2. `rootKey` + case-insensitive `name` match.
 * 3. Unique bare `name` fallback (never guesses when multiple skills share the same name).
 */
export function matchPolicySkill({ rowName, rootKey = '', rootPath = '' } = {}, policySkills = []) {
  const list = Array.isArray(policySkills) ? policySkills : []
  const cleanName = String(rowName ?? '').trim()
  if (cleanName === '' || list.length === 0) return null

  const normRoot = normalizeBridgeSkillPath(rootPath)
  const candidatePath = normRoot ? normalizeBridgeSkillPath(`${normRoot}/${cleanName}`) : ''

  if (candidatePath !== '') {
    for (const skill of list) {
      const skillPath = normalizeBridgeSkillPath(skill?.canonicalPath || skill?.path || '')
      if (skillPath !== '' && skillPath === candidatePath) return skill
    }
  }

  const lowerName = cleanName.toLowerCase()
  const cleanRootKey = String(rootKey ?? '').trim().toLowerCase()
  if (cleanRootKey !== '') {
    const hints = mapRootKeyHints(cleanRootKey)
    const rootMatches = list.filter((skill) => {
      const sName = String(skill?.name ?? '').trim().toLowerCase()
      if (sName !== lowerName) return false
      // The scope service publishes the skills-manager source key as
      // `managerSourceKey` (e.g. "dsh", "agents", "project-dsh:<hash>"); the
      // manager's own DOM rows carry the same value in data-source-key.
      const sRootKey = String(skill?.managerSourceKey ?? skill?.rootKey ?? '').trim().toLowerCase()
      if (sRootKey !== '' && sRootKey === cleanRootKey) return true
      const stableId = String(skill?.stableSkillId ?? '').toLowerCase()
      const layer = String(skill?.scopeLayer ?? '').toLowerCase()
      const source = String(skill?.source ?? '').toLowerCase()
      return hints.some((hint) => (
        stableId.startsWith(`${hint}/`)
        || layer === hint
        || source === hint
        || (sRootKey !== '' && sRootKey.startsWith(hint))
      ))
    })
    if (rootMatches.length === 1) return rootMatches[0]
  }

  const nameMatches = list.filter((skill) => String(skill?.name ?? '').trim().toLowerCase() === lowerName)
  if (nameMatches.length === 1) return nameMatches[0]

  return null
}

/** Parse a token number from a `.dssm-token-badge` string like `≈1,240`. */
export function parseTokenBadgeText(text) {
  const digits = String(text ?? '').replace(/[^0-9]/g, '')
  if (digits === '') return undefined
  const num = Number.parseInt(digits, 10)
  return Number.isFinite(num) ? num : undefined
}

/**
 * Compute true `dsh-skill-scope` always-invocable token total from policy skills
 * (excluding on-demand skills, disabled skills, and borrowable libraries).
 */
export function computeCalibratedTokenSummary({ policy, domTokensByKey = new Map() } = {}) {
  const skills = Array.isArray(policy?.skills) ? policy.skills : []
  let totalTokens = 0
  let alwaysCount = 0
  let activeScopeCount = 0
  let hasPerSkillTokens = false

  for (const skill of skills) {
    if (isPolicySkillBorrowable(skill)) continue
    if (skill?.disabled === true || skill?.enabled === false) continue
    activeScopeCount += 1
    if (!isPolicySkillModelInvocable(skill)) continue
    alwaysCount += 1

    if (typeof skill?.descriptionTokens === 'number' && Number.isFinite(skill.descriptionTokens)) {
      totalTokens += Math.max(0, Math.round(skill.descriptionTokens))
      hasPerSkillTokens = true
      continue
    }
    const normPath = normalizeBridgeSkillPath(skill?.canonicalPath || skill?.path || '')
    const fallbackDom = (normPath && domTokensByKey.get(normPath))
      ?? (skill?.stableSkillId && domTokensByKey.get(skill.stableSkillId))
      ?? domTokensByKey.get(String(skill?.name ?? '').toLowerCase())
    if (typeof fallbackDom === 'number' && Number.isFinite(fallbackDom)) {
      totalTokens += Math.max(0, Math.round(fallbackDom))
      hasPerSkillTokens = true
    }
  }

  if (!hasPerSkillTokens && typeof policy?.summary?.alwaysDescriptionTokens === 'number' && Number.isFinite(policy.summary.alwaysDescriptionTokens)) {
    totalTokens = Math.max(0, Math.round(policy.summary.alwaysDescriptionTokens))
  }

  return {
    totalTokens,
    alwaysCount,
    activeScopeCount,
  }
}

/** Validate a `@工作流包` bundle draft before posting to `/dsh-skill-scope/policy/bundles`. */
export function validateBundleDraft(bundle) {
  const id = String(bundle?.id ?? '').trim()
  const label = String(bundle?.label ?? '').trim()
  const description = String(bundle?.description ?? '').trim()
  const rawSkills = Array.isArray(bundle?.skills)
    ? bundle.skills
    : String(bundle?.skillsText ?? '')
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)

  if (id === '') return { ok: false, error: '工作流包 ID 不能为空' }
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) return { ok: false, error: '工作流包 ID 仅允许字母、数字、点、下划线与连字符' }
  if (rawSkills.length > MAX_BUNDLE_SKILLS) {
    return { ok: false, error: `每个 @工作流包 最多包含 ${MAX_BUNDLE_SKILLS} 个技能（当前 ${rawSkills.length} 个）` }
  }

  const deduped = []
  const seen = new Set()
  for (const sid of rawSkills) {
    if (/[*?[\]{}\s]/.test(sid)) {
      return { ok: false, error: `工作流包禁止通配符或空白："${sid}"` }
    }
    const parts = sid.split('/')
    if (parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..')) {
      return { ok: false, error: `请填写精确 stableSkillId（格式如 project/skill）："${sid}"` }
    }
    if (!seen.has(sid)) {
      seen.add(sid)
      deduped.push(sid)
    }
  }

  return {
    ok: true,
    bundle: {
      id,
      label: label || `@${id}`,
      description,
      skills: deduped,
    },
  }
}

/** Extract rendered skill name (first text node) from `.dssm-name`. */
export function extractRowSkillName(rowEl) {
  const nameEl = rowEl?.querySelector?.('.dssm-name')
  if (!nameEl) return ''
  const children = nameEl.childNodes ?? []
  for (let i = 0; i < children.length; i += 1) {
    const node = children[i]
    if (node && node.nodeType === 3) {
      const text = String(node.nodeValue ?? node.textContent ?? '').trim()
      if (text !== '') return text
    }
  }
  return String(nameEl.textContent ?? '').trim()
}

function summarizeBorrowableLibraries(policy) {
  if (Array.isArray(policy?.borrowableLibraries)) {
    return policy.borrowableLibraries.map((lib) => ({
      name: String(lib?.name ?? lib?.projectName ?? lib?.id ?? ''),
      count: Number.isFinite(lib?.count) ? lib.count : (Array.isArray(lib?.skills) ? lib.skills.length : 0),
      path: String(lib?.path ?? ''),
    })).filter((lib) => lib.name !== '')
  }
  const byProject = new Map()
  for (const skill of Array.isArray(policy?.skills) ? policy.skills : []) {
    if (!isPolicySkillBorrowable(skill)) continue
    const key = String(skill?.projectName || skill?.rootKey || 'borrowable').trim()
    byProject.set(key, (byProject.get(key) ?? 0) + 1)
  }
  return [...byProject.entries()].map(([name, count]) => ({ name, count, path: '' }))
}

/** Map a catalog skill entry's rating into badge text and hover breakdown title. */
export function formatCatalogRatingBadge(catalogEntry) {
  if (!catalogEntry || typeof catalogEntry !== 'object') return null
  const r = catalogEntry.rating ?? {}
  const tier = ['S', 'A', 'B', 'C'].includes(String(r.tier ?? '').toUpperCase())
    ? String(r.tier).toUpperCase()
    : 'B'
  const score = Number.isFinite(r.score) ? Math.round(r.score) : null
  const unverified = r.usageStatus === 'unverified'
  const sourceScore = Number.isFinite(r.sourceScore) ? Math.round(r.sourceScore) : '-'
  const usageLabel = unverified
    ? '未实测'
    : (Number.isFinite(r.usageScore) ? String(Math.round(r.usageScore)) : '-')
  const feedbackLabel = Number.isFinite(r.feedbackScore) ? String(Math.round(r.feedbackScore)) : '-'
  const reasons = Array.isArray(r.reasons) ? r.reasons.filter(Boolean) : []
  const reasonText = reasons.join('；')
  const parts = [
    `综合评级 ${tier}${score !== null ? ` (${score}分)` : ''}`,
    `来源 ${sourceScore} / 使用 ${usageLabel} / 反馈 ${feedbackLabel}`,
  ]
  if (reasonText) parts.push(reasonText)
  if (unverified && !reasonText.includes('未实测')) parts.push('未实测')
  return {
    tier,
    score,
    unverified,
    // 实测 / 未实测 is a SEPARATE事实 from the tier: a feedback-verified C-tier is
    // still 已实测, and a capped B-tier is still 未实测.
    verified: !unverified && !isUnverifiedCapApplied(catalogEntry),
    label: `[${tier}]`,
    title: parts.join(' · '),
  }
}

/**
 * Honest provenance label for a Chinese summary (`summaryZh.distilledBy`).
 * A dictionary hit (词典) must never be presented as a full LLM translation.
 */
export function formatSummaryProvenance(distilledBy) {
  const key = String(distilledBy ?? '').trim().toLowerCase()
  const map = {
    'native-zh': '原生中文',
    'cockpit-dict': '词典',
    'llm': 'LLM 翻译',
    'translate': '机器翻译',
    'heuristic': '规则摘取',
    'user-note': '人工备注',
  }
  return map[key] ?? ''
}

function formatRatingDetailValue(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'object') {
    const label = value.labelZh ?? value.label ?? value.name ?? value.id ?? value.title ?? value.by ?? value.reason
    if (typeof label === 'string' && label.trim() !== '') return label.trim()
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/**
 * Independent 「已实测 / 未实测」 badge descriptor (plus the v2 赛道 label when the
 * rating kernel published one). Kept separate from the tier badge on purpose:
 * the tier answers "how good", this answers "was it measured at all".
 */
export function formatVerifiedBadge(catalogEntry) {
  if (!catalogEntry || typeof catalogEntry !== 'object') return null
  const r = catalogEntry.rating ?? {}
  const explicitlyVerified = r.usageStatus === 'verified' || r.verified === true
  const capped = isUnverifiedCapApplied(catalogEntry)
  const verified = explicitlyVerified && !capped
  const domainLabel = String(
    r.domainRubricLabelZh
    ?? catalogEntry.domainRubricLabelZh
    ?? r.domainLabelZh
    ?? catalogEntry.domainLabelZh
    ?? '',
  ).trim()
  const usageCount = Number.isFinite(r.usageCount) ? Math.max(0, Math.round(r.usageCount)) : 0
  const detail = verified
    ? (usageCount > 0 ? `已实测验证（${usageCount} 次使用）` : '已实测验证')
    : (capped
      ? '未实测验证（评级封顶 B 级）'
      : '未实测：评级仅基于静态信号，未经真实使用验证')
  const parts = [detail]
  if (domainLabel !== '') parts.push('赛道 ' + domainLabel)
  return {
    verified,
    unverified: !verified,
    label: verified ? '已实测' : '未实测',
    domainLabel,
    title: parts.join(' · '),
  }
}

/**
 * Render the standalone 已实测 / 未实测 badge (and the optional 赛道 chip) next to
 * a tier badge. Returns the created badge element, or null when there is no
 * rating to describe.
 */
function appendVerifiedBadge(doc, parent, catalogEntry) {
  const info = formatVerifiedBadge(catalogEntry)
  if (!info || !parent) return null
  const badge = makeTextEl(doc, 'span', 'dssm-verified-badge', info.label)
  badge.setAttribute('data-dssm-verified-badge', info.verified ? 'verified' : 'unverified')
  badge.title = info.title
  parent.appendChild(badge)
  if (info.domainLabel !== '') {
    const domain = makeTextEl(doc, 'span', 'dssm-domain-badge', info.domainLabel)
    domain.setAttribute('data-dssm-domain-label', info.domainLabel)
    domain.title = '赛道评级口径：' + info.domainLabel
    parent.appendChild(domain)
  }
  return badge
}

function classifyBorrowLibGroup(name) {
  const n = String(name ?? '').toLowerCase()
  if (n.startsWith('bio-')) return '生信 / 生物医药'
  if (n.startsWith('cadd-')) return '药学 / CADD'
  if (n.startsWith('research-')) return '学术科研 / 论文'
  if (n.startsWith('film-')) return '影视 / 漫剧剪辑'
  if (n.startsWith('roblox-') || n.startsWith('godot-')) return '游戏开发'
  return '工程 / 通用库'
}

function classifyBundleGroup(bundle) {
  const id = String(bundle?.id ?? '').toLowerCase()
  if (id.endsWith('-baseline')) return '行业基线包'
  if (id.endsWith('-core')) return '领域主流程包'
  return '自定义工作流包'
}

/** Which cross-project library a catalog entry belongs to ('' when unknown). */
export function resolveCatalogLibraryName(catalogEntry) {
  if (!catalogEntry || typeof catalogEntry !== 'object') return ''
  const direct = String(
    catalogEntry.library
    ?? catalogEntry.libraryName
    ?? catalogEntry.projectName
    ?? catalogEntry.source
    ?? '',
  ).trim()
  if (direct !== '' && direct !== 'shared' && direct !== 'user-dsh') return direct
  const id = String(catalogEntry.stableSkillId ?? '').trim()
  const slash = id.indexOf('/')
  if (slash > 0) {
    const prefix = id.slice(0, slash)
    if (prefix !== '' && prefix !== 'user-dsh' && prefix !== 'dsh' && prefix !== 'shared') return prefix
  }
  return direct
}

/**
 * Whether a catalog entry belongs to a read-only cross-project library, i.e. a
 * skill that can only be reached through 借用 (grant) — never through a policy
 * switch. Mirrors the host's own scope layering so the drawer only offers
 * 借用 / 撤销借用 for entries the scope service would accept.
 */
export function isCatalogBorrowableSkill(catalogEntry) {
  if (!catalogEntry || typeof catalogEntry !== 'object') return false
  if (catalogEntry.borrowable === true) return true
  const layer = String(catalogEntry.scopeLayer ?? catalogEntry.scope ?? '').toLowerCase()
  if (layer === 'library' || layer === 'borrowable') return true
  const source = String(catalogEntry.source ?? '').toLowerCase()
  if (source === 'library' || source === 'borrowable') return true
  return false
}

/**
 * Whether a catalog entry passes active bridge drawer filters.
 *
 * Mirrors the server-side filter semantics exactly so a client-side pass over
 * the current page can never contradict `matchedIds`: the library filter is a
 * lowercase exact match (the service compares `projectName` lowercased) and the
 * search box also matches `provenance.ownerRepo`.
 */
export function matchesCatalogFilters(catalogEntry, filters = {}, clusters = {}) {
  const tierFilter = String(filters?.tierFilter ?? '').trim()
  const categoryFilter = String(filters?.categoryFilter ?? '').trim()
  const queryFilter = String(filters?.queryFilter ?? '').trim().toLowerCase()
  const projectFilter = String(filters?.projectFilter ?? filters?.project ?? filters?.library ?? '').trim().toLowerCase()
  const clusterAuditOnly = filters?.clusterAuditOnly === true
  if (!tierFilter && !categoryFilter && !queryFilter && !projectFilter && !clusterAuditOnly) return true
  if (!catalogEntry || typeof catalogEntry !== 'object') return false

  if (projectFilter !== '') {
    const libName = resolveCatalogLibraryName(catalogEntry).toLowerCase()
    const id = String(catalogEntry.stableSkillId ?? '').toLowerCase()
    const projectName = String(catalogEntry.projectName ?? '').trim().toLowerCase()
    const source = String(catalogEntry.source ?? '').trim().toLowerCase()
    const hitsProject = libName === projectFilter
      || projectName === projectFilter
      || source === projectFilter
      || id.startsWith(projectFilter + '/')
      || id.startsWith('library/' + projectFilter + '/')
    if (!hitsProject) return false
  }

  if (tierFilter === 'unverified') {
    if (catalogEntry.rating?.usageStatus !== 'unverified') return false
  } else if (tierFilter === 'verified') {
    const r = catalogEntry.rating ?? {}
    if (!(r.usageStatus === 'verified' || r.verified === true) || isUnverifiedCapApplied(catalogEntry)) return false
  } else if (tierFilter !== '') {
    if (String(catalogEntry.rating?.tier ?? '').toUpperCase() !== tierFilter.toUpperCase()) return false
  }

  if (categoryFilter !== '' && catalogEntry.categoryId !== categoryFilter) {
    return false
  }

  if (queryFilter !== '') {
    const hay = [
      catalogEntry.name,
      catalogEntry.stableSkillId,
      catalogEntry.description,
      catalogEntry.summaryZh?.oneLiner,
      catalogEntry.summaryZh?.corePurpose,
      catalogEntry.categoryZh,
      catalogEntry.projectName,
      catalogEntry.provenance?.ownerRepo,
      catalogEntry.provenance?.url,
    ].filter(Boolean).join(' ').toLowerCase()
    if (!hay.includes(queryFilter)) return false
  }

  if (clusterAuditOnly) {
    const cid = catalogEntry.clusterId
    if (!cid || (clusters?.[cid]?.members?.length ?? 0) <= 1) return false
  }

  return true
}

function ensureBridgeStyles(doc) {
  if (!doc?.head || typeof doc.createElement !== 'function') return
  if (doc.getElementById?.(BRIDGE_STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = BRIDGE_STYLE_ID
  style.textContent = `
.dssm-scope-bridge-row{display:inline-flex;align-items:center;gap:6px;margin-right:4px;flex-wrap:wrap}
.dssm-scope-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:16px;border:0.5px solid var(--dsw-alias-border-l2,#494949);color:var(--dsw-alias-label-secondary,#b9b9b9);white-space:nowrap}
.dssm-scope-badge[data-scope-kind="project"]{color:var(--dsw-alias-brand-primary,#4cc9f0);border-color:rgba(76,201,240,.45)}
.dssm-scope-badge[data-scope-kind="borrowable"]{color:var(--dsw-alias-state-warn-primary,#d49245);border-color:rgba(212,146,69,.45)}
.dssm-catalog-tier{display:inline-flex;align-items:center;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:600;line-height:16px;border:0.5px solid var(--dsw-alias-border-l2,#494949);color:var(--dsw-alias-label-secondary,#c9d2e0);white-space:nowrap}
.dssm-catalog-tier[data-tier="S"]{color:#f5c451;border-color:rgba(245,196,81,.55);background:rgba(245,196,81,.08)}
.dssm-catalog-tier[data-tier="A"]{color:#4cc9f0;border-color:rgba(76,201,240,.5);background:rgba(76,201,240,.08)}
.dssm-catalog-tier[data-tier="B"]{color:#66c2a5;border-color:rgba(102,194,165,.45)}
.dssm-catalog-tier[data-tier="C"]{color:#a0a0a0;border-color:rgba(160,160,160,.4)}
.dssm-catalog-tier[data-unverified="true"]{border-style:dashed}
.dssm-catalog-oneliner{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#aeb8c7);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:560px}
.dssm-scope-seg{display:inline-flex;border:0.5px solid var(--dsw-alias-border-l2,#494949);border-radius:8px;overflow:hidden;background:transparent}
.dssm-scope-seg-btn{padding:2px 8px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#a0a0a0);font-size:11px;line-height:18px;cursor:pointer}
.dssm-scope-seg-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(76,201,240,.16));color:var(--dsw-alias-label-primary,#eee);font-weight:600}
.dssm-scope-seg-btn:disabled{opacity:.5;cursor:not-allowed}
.dssm-scope-token-calibrated{font-size:11px;color:var(--dsw-alias-brand-primary,#4cc9f0);margin-left:4px}
.dssm-scope-drawer{border:0.5px solid var(--dsw-alias-border-l2,#494949);border-radius:14px;padding:10px 14px;background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:8px}
.dssm-scope-drawer-head{display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;background:transparent;border:0;padding:0;color:var(--dsw-alias-label-primary,#eee);font-size:13px;font-weight:600;text-align:left;width:100%}
.dssm-scope-drawer-body{display:flex;flex-direction:column;gap:10px;padding-top:6px;border-top:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);font-size:12px}
.dssm-scope-lib-list{display:flex;flex-wrap:wrap;gap:6px}
.dssm-scope-bundle-card{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a)}
.dssm-scope-input{box-sizing:border-box;padding:5px 8px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2,#494949);background:transparent;color:var(--dsw-alias-label-primary,#eee);font-size:12px;width:100%}
.dssm-scope-btn{padding:3px 10px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2,#494949);background:transparent;color:var(--dsw-alias-label-secondary,#c9d2e0);font-size:12px;cursor:pointer}
.dssm-scope-btn.primary{border-color:rgba(76,201,240,.5);color:var(--dsw-alias-brand-primary,#4cc9f0)}
.dssm-scope-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(76,201,240,.16));border-color:rgba(76,201,240,.5);color:var(--dsw-alias-label-primary,#eee);font-weight:600}
.dssm-scope-btn.danger{color:var(--dsw-alias-state-error-primary,#ef7272)}
.dssm-scope-btn:disabled{opacity:.5;cursor:not-allowed}
.dssm-catalog-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.dssm-catalog-select{padding:3px 8px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2,#494949);background:var(--dsw-alias-bg-layer-2,#1e2533);color:var(--dsw-alias-label-primary,#eee);font-size:12px}
.dssm-catalog-modules-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dssm-catalog-cards-panel{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);background:rgba(255,255,255,.015)}
.dssm-catalog-card-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:6px;max-height:280px;overflow-y:auto}
.dssm-catalog-skill-card{display:flex;flex-direction:column;gap:4px;padding:7px 9px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);background:var(--dsw-alias-bg-layer-2,transparent)}
.dssm-catalog-skill-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dssm-catalog-lib-group{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);width:100%}
.dssm-catalog-inspect{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:0.5px solid rgba(76,201,240,.4);background:var(--dsw-alias-interactive-bg-hover,rgba(76,201,240,.04))}
.dssm-catalog-tabs{display:flex;gap:6px;flex-wrap:wrap}
.dssm-catalog-kv{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:18px}
.dssm-catalog-cluster-item{display:flex;flex-direction:column;gap:3px;padding:6px 8px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a)}
.dssm-lib-filter-btn{cursor:pointer;background:transparent;font:inherit}
.dssm-lib-filter-btn:hover{border-color:rgba(76,201,240,.55);color:var(--dsw-alias-brand-primary,#4cc9f0)}
.dssm-lib-filter-btn.active{background:rgba(76,201,240,.18);border-color:rgba(76,201,240,.75);color:var(--dsw-alias-label-primary,#eee);font-weight:600}
.dssm-rating-panel{display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;border:0.5px solid rgba(76,201,240,.28);background:rgba(76,201,240,.04)}
.dssm-rating-headline{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}
.dssm-rating-bars{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:6px}
.dssm-rating-dim{display:flex;flex-direction:column;gap:2px}
.dssm-rating-dim-head{display:flex;align-items:center;justify-content:space-between;font-size:11px;opacity:.86}
.dssm-rating-bar{height:4px;border-radius:999px;background:rgba(255,255,255,.1);overflow:hidden}
.dssm-rating-bar-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,rgba(76,201,240,.9),rgba(102,194,165,.9))}
.dssm-rating-reasons{display:flex;flex-direction:column;gap:2px;font-size:11px;line-height:16px;opacity:.9}
.dssm-rating-reason::before{content:'· ';opacity:.6}
.dssm-peer-table{display:flex;flex-direction:column;gap:4px}
.dssm-peer-row{display:grid;grid-template-columns:minmax(118px,1.3fr) minmax(78px,.8fr) minmax(96px,1.05fr) 58px minmax(72px,.8fr) minmax(118px,1.6fr);gap:6px;align-items:center;padding:4px 6px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);font-size:11px;text-align:left;background:transparent;color:inherit;font-family:inherit;cursor:pointer}
.dssm-peer-row:hover{border-color:rgba(76,201,240,.55)}
.dssm-peer-row.current{border-color:rgba(76,201,240,.75);background:rgba(76,201,240,.08);cursor:default}
.dssm-peer-head{opacity:.7;border:0;padding:2px 6px;cursor:default;font-weight:600}
.dssm-peer-head:hover{border:0}
.dssm-peer-cell{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dssm-peer-current-tag{display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;font-size:10px;line-height:14px;border:0.5px solid rgba(76,201,240,.55);color:var(--dsw-alias-brand-primary,#4cc9f0);margin-right:4px}
.dssm-catalog-q{min-width:170px;flex:1 1 170px}
.dssm-catalog-pager{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px}
.dssm-catalog-pager-label{font-size:11px;opacity:.82}
.dssm-rating-bar[data-max] .dssm-rating-bar-fill{transition:width .15s ease}
.dssm-catalog-lib-hint{display:inline-flex;align-items:center;gap:6px;font-size:11px;opacity:.9}
.dssm-verified-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;line-height:16px;border:0.5px solid var(--dsw-alias-border-l2,#494949);color:var(--dsw-alias-label-secondary,#b9b9b9);white-space:nowrap}
.dssm-verified-badge[data-dssm-verified-badge="verified"]{color:#66c2a5;border-color:rgba(102,194,165,.5);background:rgba(102,194,165,.08)}
.dssm-verified-badge[data-dssm-verified-badge="unverified"]{color:#d49245;border-color:rgba(212,146,69,.45);border-style:dashed}
.dssm-domain-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;line-height:16px;border:0.5px solid rgba(76,201,240,.4);color:var(--dsw-alias-brand-primary,#4cc9f0);white-space:nowrap}
.dssm-catalog-stats{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.dssm-catalog-stat{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:0.5px solid var(--dsw-alias-border-l2,#494949);background:transparent;color:var(--dsw-alias-label-secondary,#c9d2e0);font-size:11px;line-height:16px;font-family:inherit;cursor:default}
.dssm-catalog-tier-chip{cursor:pointer;background:transparent}
.dssm-catalog-tier-chip:hover{border-color:rgba(76,201,240,.55);color:var(--dsw-alias-brand-primary,#4cc9f0)}
.dssm-catalog-tier-chip.active{background:rgba(76,201,240,.18);border-color:rgba(76,201,240,.75);color:var(--dsw-alias-label-primary,#eee);font-weight:600}
.dssm-catalog-lib-area{display:flex;flex-direction:column;gap:6px;padding:6px 8px;border-radius:10px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);background:rgba(255,255,255,.012)}
.dssm-catalog-lib-title{font-size:11px;line-height:16px;opacity:.78}
.dssm-catalog-bulk-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 8px;border-radius:8px;border:0.5px solid rgba(76,201,240,.4);background:rgba(76,201,240,.06)}
.dssm-catalog-bulk-label{font-size:11px;font-weight:600;color:var(--dsw-alias-brand-primary,#4cc9f0)}
.dssm-catalog-split{display:grid;grid-template-columns:minmax(260px,1fr) minmax(300px,1.12fr);gap:8px;align-items:start}
.dssm-catalog-list-pane{display:flex;flex-direction:column;gap:6px;min-width:0;max-height:400px;overflow-y:auto;padding-right:2px}
.dssm-catalog-detail-pane{display:flex;flex-direction:column;gap:6px;min-width:0;max-height:400px;overflow-y:auto}
.dssm-catalog-empty-detail{font-size:11px;line-height:18px;opacity:.72;padding:10px;border:0.5px dashed var(--dsw-alias-border-l2,#494949);border-radius:10px}
.dssm-catalog-card-select{margin:0 2px 0 0;cursor:pointer;accent-color:#4cc9f0;vertical-align:middle}
.dssm-catalog-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
`
  doc.head.appendChild(style)
}

/** Attribute holding the render signature of a bridge-owned node. */
export const BRIDGE_SIG_ATTR = 'data-dssm-sig'

/** Write text only when it actually differs (avoids observer-visible churn). */
function setTextIfChanged(el, text) {
  if (!el) return false
  const next = String(text ?? '')
  if (String(el.textContent ?? '') === next) return false
  el.textContent = next
  return true
}

/** Set an attribute only when it changes. */
function setAttrIfChanged(el, name, value) {
  if (!el || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return false
  const next = String(value ?? '')
  if (el.getAttribute(name) === next) return false
  el.setAttribute(name, next)
  return true
}

/** Whether `node` is `container` or nested inside it (works without DOM `contains`). */
function isNodeWithin(node, container) {
  if (!node || !container) return false
  if (node === container) return true
  if (typeof container.contains === 'function') {
    try {
      return container.contains(node) === true
    } catch {
      // fall through to the parent walk
    }
  }
  let current = node.parentNode ?? null
  while (current) {
    if (current === container) return true
    current = current.parentNode ?? null
  }
  return false
}

/**
 * Whether the drawer currently holds user state that a rebuild would destroy:
 * a focused field, or any field with a typed value. Rebuilding in that window
 * is what cleared the「@工作流包」form mid-typing.
 */
export function drawerHasUserInput(drawer, doc = globalThis.document) {
  if (!drawer) return false
  const active = doc?.activeElement
  if (isNodeWithin(active, drawer)) {
    // Focus on the drawer HEAD or controlled catalog filter selects is not
    // unsaved typed form input; treating it as such would block filter/tab re-renders.
    const isControlledFilter = active?.getAttribute?.('data-dssm-catalog-filter') !== null
    const tag = String(active?.tagName ?? '').toLowerCase()
    if (!isControlledFilter && (tag === 'input' || tag === 'textarea' || tag === 'select' || active?.isContentEditable === true)) {
      return true
    }
  }
  let fields = []
  try {
    fields = [...(drawer.querySelectorAll?.('.dssm-scope-input') ?? [])]
  } catch {
    fields = []
  }
  for (const field of fields) {
    if (String(field?.value ?? '') !== '') return true
  }
  return false
}

/** Remove all bridge-injected elements and restore calibrated token summary and filtered rows. */
export function cleanupSkillsManagerDom(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return
  for (const el of [...root.querySelectorAll(`[${BRIDGE_ATTR}]`)]) {
    el.remove?.()
  }
  for (const badge of [...root.querySelectorAll('.dssm-token-summary-badge[data-dssm-orig-text]')]) {
    const orig = badge.getAttribute('data-dssm-orig-text')
    if (orig !== null) badge.textContent = orig
    badge.removeAttribute('data-dssm-orig-text')
  }
  for (const row of [...root.querySelectorAll('[data-dssm-catalog-hidden]')]) {
    if (row.style) row.style.display = ''
    row.removeAttribute?.('data-dssm-catalog-hidden')
  }
}

function appendKvRow(doc, parent, label, value) {
  if (!value) return
  const line = doc.createElement('div')
  const strong = doc.createElement('strong')
  strong.textContent = `${label}：`
  const span = doc.createElement('span')
  span.textContent = String(value)
  line.appendChild(strong)
  line.appendChild(span)
  parent.appendChild(line)
}

function resolveClusterMemberScope(member, policySkills = [], catalogSkills = [], policyIndex = null, catalogIndex = null) {
  const memberId = String(member?.stableSkillId ?? '').trim()
  const pIndex = policyIndex ?? buildSkillIndex(Array.isArray(policySkills) ? policySkills : [])
  const cIndex = catalogIndex ?? buildSkillIndex(Array.isArray(catalogSkills) ? catalogSkills : [])
  const policySkill = memberId ? pIndex.byId.get(memberId) ?? null : null
  const catalogSkill = memberId ? cIndex.byId.get(memberId) ?? null : null
  const source = String(policySkill?.source ?? catalogSkill?.source ?? member?.source ?? '').trim()
  const projectName = String(policySkill?.projectName ?? catalogSkill?.projectName ?? member?.projectName ?? '').trim()
  const isGlobalLayer = policySkill?.scopeLayer === 'global'
    || source === 'shared'
    || source === 'user-dsh'
    || source === 'library'
    || !projectName
    || projectName === 'shared'
  if (isGlobalLayer) {
    return { isGlobal: true, projectName: '', scopeLabel: '全局策略' }
  }
  return { isGlobal: false, projectName, scopeLabel: `项目策略(${projectName})` }
}

function summarizeClusterConvergenceScopes(others = [], policySkills = [], catalogSkills = [], policyIndex = null, catalogIndex = null) {
  const pIndex = policyIndex ?? buildSkillIndex(Array.isArray(policySkills) ? policySkills : [])
  const cIndex = catalogIndex ?? buildSkillIndex(Array.isArray(catalogSkills) ? catalogSkills : [])
  const scopes = others.map((m) => resolveClusterMemberScope(m, pIndex.items, cIndex.items, pIndex, cIndex).scopeLabel)
  const unique = [...new Set(scopes)]
  return unique.length > 0 ? unique.join('、') : '全局策略'
}

function formatComparisonSummary(cmp) {
  if (!cmp || typeof cmp !== 'object') return ''
  const targetObj = cmp.target && typeof cmp.target === 'object' ? cmp.target : {}
  const sourceObj = cmp.source && typeof cmp.source === 'object' ? cmp.source : {}
  const targetLabel = targetObj.name || targetObj.stableSkillId || cmp.targetName || cmp.targetId || ''
  const tierPart = targetObj.rating?.tier
    ? `[${targetObj.rating.tier}] ${targetObj.rating.score ?? '-'}分 · ~${targetObj.tokenCost ?? 0} tok`
    : ''

  const sourceRoles = new Set(Array.isArray(sourceObj.presentRoles) ? sourceObj.presentRoles : [])
  const targetRoles = new Set(Array.isArray(targetObj.presentRoles) ? targetObj.presentRoles : [])
  const addedRoles = [...targetRoles].filter((r) => !sourceRoles.has(r))
  const removedRoles = [...sourceRoles].filter((r) => !targetRoles.has(r))
  const roleParts = []
  if (addedRoles.length > 0) roleParts.push(`+${addedRoles.join('/')}`)
  if (removedRoles.length > 0) roleParts.push(`-${removedRoles.join('/')}`)

  const sc = cmp.diff?.structure?.counts
  const cc = cmp.diff?.content?.counts
  const structText = sc && cmp.diff?.structure?.status !== 'unchanged'
    ? `结构(+${sc.added ?? 0}/-${sc.removed ?? 0}/~${sc.modified ?? 0})`
    : ''
  const contentText = cc && cmp.diff?.content?.status !== 'unchanged'
    ? `内容(+${cc.added ?? 0}/-${cc.removed ?? 0}/~${cc.modified ?? 0}节)`
    : ''
  const changedSections = (Array.isArray(cmp.diff?.structure?.sections) ? cmp.diff.structure.sections : [])
    .filter((s) => s && s.status !== 'unchanged' && s.title)
    .slice(0, 3)
    .map((s) => `${s.title}(${s.status === 'added' ? '新增' : s.status === 'removed' ? '缺失' : '变更'})`)
  const sectionsText = changedSections.length > 0 ? `差异小节：${changedSections.join('、')}` : ''
  const statusFallback = cmp.diff?.comparison?.status === 'unchanged' ? '结构与正文一致' : ''

  return [
    targetLabel,
    tierPart,
    roleParts.length > 0 ? `章节角色(${roleParts.join(' ')})` : '',
    structText,
    contentText,
    sectionsText,
    targetObj.summaryZh?.oneLiner || cmp.summary || cmp.diffSummary || statusFallback,
    cmp.recommendation,
  ].filter(Boolean).join(' · ')
}

/* ------------------------------------------------------------------ *
 * O(1) lookup indexes
 *
 * The drawer renders up to 2,700 rows against a policy list of the same size
 * and a catalog of 2,674 entries; a per-row `Array.find` made the whole sync
 * O(R × N). Both lists are indexed once per sync and every row resolves in a
 * handful of Map hits.
 * ------------------------------------------------------------------ */

function buildSkillIndex(list = [], { preferPathFirst = false } = {}) {
  const byId = new Map()
  const byPath = new Map()
  const byName = new Map()
  const items = Array.isArray(list) ? list : []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.stableSkillId ?? '').trim()
    if (id !== '' && !byId.has(id)) byId.set(id, item)
    const primaryRaw = preferPathFirst ? (item.path || item.canonicalPath || '') : (item.canonicalPath || item.path || '')
    const secondaryRaw = preferPathFirst ? (item.canonicalPath || '') : (item.path || '')
    const normPrimary = normalizeBridgeSkillPath(primaryRaw)
    if (normPrimary !== '' && !byPath.has(normPrimary)) byPath.set(normPrimary, item)
    const normSecondary = normalizeBridgeSkillPath(secondaryRaw)
    if (normSecondary !== '' && !byPath.has(normSecondary)) byPath.set(normSecondary, item)
    const name = String(item.name ?? '').trim().toLowerCase()
    if (name !== '') {
      const bucket = byName.get(name)
      if (bucket) bucket.push(item)
      else byName.set(name, [item])
    }
  }
  return { byId, byPath, byName, items, size: items.length }
}

/** Index-backed equivalent of `matchPolicySkill` (same priority, no scan). */
function resolveIndexedPolicySkill(index, target = {}) {
  if (!index || index.size === 0) return null
  const cleanName = String(target?.rowName ?? '').trim()
  if (cleanName === '') return null

  const normRoot = normalizeBridgeSkillPath(target?.rootPath)
  const candidatePath = normRoot ? normalizeBridgeSkillPath(normRoot + '/' + cleanName) : ''
  if (candidatePath !== '') {
    const direct = index.byPath.get(candidatePath)
    if (direct) return direct
  }

  const bucket = index.byName.get(cleanName.toLowerCase())
  if (!bucket || bucket.length === 0) return null

  const cleanRootKey = String(target?.rootKey ?? '').trim().toLowerCase()
  if (cleanRootKey !== '') {
    const hints = mapRootKeyHints(cleanRootKey)
    let found = null
    let matches = 0
    for (const skill of bucket) {
      const sRootKey = String(skill?.managerSourceKey ?? skill?.rootKey ?? '').trim().toLowerCase()
      let hit = sRootKey !== '' && sRootKey === cleanRootKey
      if (!hit) {
        const stableId = String(skill?.stableSkillId ?? '').toLowerCase()
        const layer = String(skill?.scopeLayer ?? '').toLowerCase()
        const source = String(skill?.source ?? '').toLowerCase()
        hit = hints.some((hint) => stableId.startsWith(hint + '/')
          || layer === hint
          || source === hint
          || (sRootKey !== '' && sRootKey.startsWith(hint)))
      }
      if (hit) {
        matches += 1
        found = skill
        if (matches > 1) break
      }
    }
    if (matches === 1) return found
  }

  return bucket.length === 1 ? bucket[0] : null
}

/**
 * Index-backed equivalent of `matchCatalogSkill` (same priority, no scan).
 *
 * `paged` mirrors a server-paginated catalog: only an exact `stableSkillId` or an
 * exact normalized path may hit, because a bare-name bucket in the current page
 * may well be a same-named skill from ANOTHER library. Hiding the row (null) is
 * far safer than enriching it with the wrong library's rating.
 */
function resolveIndexedCatalogSkill(index, target = {}, { paged = false } = {}) {
  if (!index || index.size === 0) return null
  const targetId = String(target?.stableSkillId ?? '').trim()
  if (targetId !== '') {
    const byId = index.byId.get(targetId)
    if (byId) return byId
  }

  const cleanName = String(target?.rowName ?? target?.name ?? '').trim()
  const normRoot = normalizeBridgeSkillPath(target?.rootPath || '')
  const directPath = normalizeBridgeSkillPath(target?.canonicalPath || target?.path || '')
  const joinedPath = normRoot && cleanName ? normalizeBridgeSkillPath(normRoot + '/' + cleanName) : ''
  for (const candidate of [directPath, joinedPath]) {
    if (candidate === '') continue
    const hit = index.byPath.get(candidate)
    if (hit) return hit
  }

  if (cleanName === '' || paged) return null
  const bucket = index.byName.get(cleanName.toLowerCase())
  if (!bucket || bucket.length === 0) return null
  const cleanRootKey = String(target?.rootKey ?? '').trim().toLowerCase()
  if (cleanRootKey !== '') {
    let found = null
    let matches = 0
    for (const entry of bucket) {
      const entryId = String(entry?.stableSkillId ?? '').toLowerCase()
      const entrySrc = String(entry?.source ?? '').toLowerCase()
      const hit = entryId.startsWith(`${cleanRootKey}/`)
        || entrySrc === cleanRootKey
        || (cleanRootKey.startsWith('project-') && entrySrc.startsWith('project-'))
        || (cleanRootKey === 'dsh' && (entryId.startsWith('user-dsh/') || entrySrc === 'shared' || entrySrc === 'user-dsh'))
      if (hit) {
        matches += 1
        found = entry
        if (matches > 1) break
      }
    }
    if (matches === 1) return found
  }
  return bucket.length === 1 ? bucket[0] : null
}

/** Compact scalar signature of an entry's rating (never stringifies the entry). */
function ratingSignature(entry) {
  const r = entry?.rating
  if (!r || typeof r !== 'object') return ''
  return [
    String(r.tier ?? ''),
    String(r.score ?? ''),
    String(r.usageStatus ?? ''),
    String(r.sourceScore ?? ''),
    String(r.usageScore ?? ''),
    String(r.feedbackScore ?? ''),
    Array.isArray(r.reasons) ? r.reasons.length : 0,
  ].join('/')
}

/** Compact scalar signature of an entry's user feedback counters. */
function feedbackSignature(entry) {
  const fb = entry?.userFeedback
  if (!fb || typeof fb !== 'object') return ''
  return [String(fb.upvotes ?? 0), String(fb.downvotes ?? 0), fb.pinned === true ? 'p' : ''].join('/')
}

function makeTextEl(doc, tag, className, value) {
  const el = doc.createElement(tag)
  if (className) el.className = className
  if (value !== undefined && value !== null && value !== '') el.textContent = String(value)
  return el
}

/* ------------------------------------------------------------------ *
 * Four-dimension engineering score (触发 / 可执行 / 精简 / 验收)
 * ------------------------------------------------------------------ */

/**
 * Real maxima of the four engineering dimensions.
 *
 * v2 赛道 kernel: trigger 25 / actionability 35 / concise 20 / verification 20.
 * Legacy kernel:  trigger 30 / actionability 30 / concise 20 / verification 20.
 *
 * A snapshot that publishes `rating.dimensionMax` is scaled by that array; a
 * snapshot WITHOUT it is scaled by the legacy maxima whenever its own scores
 * prove the older kernel produced them (trigger > 25 is impossible under v2,
 * and an actionability <= 30 matches the old 30-point cap). That keeps legacy
 * fixtures precise while a v2 赛道 entry (32/35) never renders against a 30 cap.
 */
const V2_DIMENSION_MAX = [25, 35, 20, 20]
const LEGACY_DIMENSION_MAX = [30, 30, 20, 20]

/**
 * Four engineering dimensions with their REAL maxima from the rating kernel.
 * Bars are scaled per-dimension so a 26/30 never renders as a 26% stub next to
 * a 20/20 full bar.
 */
const RATING_DIMENSION_DEFS = [
  {
    key: 'trigger',
    label: '触发',
    aliases: ['trigger', 'triggerClarity', 'triggerScore', 'discoverability', 'descriptionClarity'],
  },
  {
    key: 'executable',
    label: '可执行',
    aliases: ['executable', 'executability', 'executableScore', 'procedure', 'actionability', 'runnability'],
  },
  {
    key: 'concise',
    label: '精简',
    aliases: ['concise', 'conciseness', 'conciseScore', 'progressive', 'progressiveDisclosure', 'tokenEfficiency'],
  },
  {
    key: 'acceptance',
    label: '验收',
    aliases: ['acceptance', 'acceptanceScore', 'output', 'outputSpec', 'verification', 'deliverable'],
  },
]

function pickDimensionScore(source, aliases) {
  if (!source || typeof source !== 'object') return null
  for (const alias of aliases) {
    const raw = source[alias]
    const num = typeof raw === 'number'
      ? raw
      : (raw && typeof raw === 'object' ? raw.score : null)
    if (typeof num === 'number' && Number.isFinite(num)) {
      return Math.max(0, Math.min(100, Math.round(num)))
    }
  }
  return null
}

/** Read one of several alias keys from a bucket, ignoring null/undefined. */
function pickDimensionField(source, key, aliases) {
  if (!source || typeof source !== 'object') return undefined
  const keys = [key, ...(Array.isArray(aliases) ? aliases : [])]
  for (const candidate of keys) {
    const raw = source[candidate]
    if (raw !== undefined && raw !== null) return raw
  }
  return undefined
}

/**
 * Normalize a positional (array) or keyed (object) dimension descriptor into
 * the four canonical slots, mapping every element through `mapValue`.
 */
function readDimensionList(raw, mapValue) {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    return RATING_DIMENSION_DEFS.map((def, index) => mapValue(raw[index], def, index))
  }
  if (raw && typeof raw === 'object') {
    return RATING_DIMENSION_DEFS.map((def) => mapValue(pickDimensionField(raw, def.key, def.aliases), def, -1))
  }
  return null
}

/** `rating.dimensionMax` (v2 25/35/20/20) — null when the snapshot predates it. */
function readDimensionMaxima(rating) {
  const raw = rating?.dimensionMax ?? rating?.dimensionMaxima ?? rating?.dimensionMaxes ?? rating?.maxScores
  const list = readDimensionList(raw, (value) => {
    const num = Number(value)
    return Number.isFinite(num) && num > 0 ? Math.round(num) : null
  })
  return list && list.every((value) => value !== null) ? list : null
}

/** `rating.dimensionLabels` — localized dimension names for v2 赛道 rubrics. */
function readDimensionLabels(rating) {
  const raw = rating?.dimensionLabels ?? rating?.dimensionLabelZh ?? rating?.dimensionNames
  const list = readDimensionList(raw, (value) => {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (value && typeof value === 'object') {
      const label = value.labelZh ?? value.label ?? value.name ?? value.title
      if (typeof label === 'string' && label.trim() !== '') return label.trim()
    }
    return ''
  })
  return list
}

/**
 * Read the four engineering sub-scores from any of the shapes the catalog
 * service may publish (dimensions / breakdown / engineering / factors), using
 * `rating.dimensionLabels` for names and `rating.dimensionMax` for scale.
 * Returns `[]` when the entry carries no structural score at all so the UI can
 * show an explicit「待评级」hint instead of fake bars.
 */
export function extractRatingDimensions(catalogEntry) {
  if (!catalogEntry || typeof catalogEntry !== 'object') return []
  const r = catalogEntry.rating ?? {}
  const buckets = [
    r.dimensions,
    r.breakdown,
    r.engineering,
    r.factors,
    r.details,
    catalogEntry.dimensions,
    catalogEntry.ratingDimensions,
  ]
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue
    const scores = RATING_DIMENSION_DEFS.map((def) => pickDimensionScore(bucket, def.aliases))
    if (!scores.some((score) => score !== null)) continue
    const labels = readDimensionLabels(r) ?? readDimensionLabels(catalogEntry) ?? []
    const explicitMax = readDimensionMaxima(r) ?? readDimensionMaxima(catalogEntry)
    // v2 default, with a precise fallback to the legacy scale when the snapshot
    // has no dimensionMax AND its scores can only have come from the old kernel.
    const legacySnapshot = explicitMax === null && (
      (scores[0] !== null && scores[0] > V2_DIMENSION_MAX[0])
      || (scores[1] !== null && scores[1] <= LEGACY_DIMENSION_MAX[1])
    )
    const maxima = explicitMax ?? (legacySnapshot ? LEGACY_DIMENSION_MAX : V2_DIMENSION_MAX)
    return RATING_DIMENSION_DEFS.map((def, index) => ({
      key: def.key,
      label: (labels && labels[index]) || def.label,
      max: maxima[index],
      score: scores[index],
    }))
  }
  return []
}

/**
 * Whether the un-verified B-tier cap actually applied to this entry.
 *
 * `capApplied === 'unverified_cap_B'` is the authoritative signal from the
 * rating kernel; the fallback covers older catalog snapshots that capped the
 * tier silently (usage never measured AND the persisted tier is B). User
 * feedback lifts the cap, so a verified entry never shows the hint.
 */
export function isUnverifiedCapApplied(catalogEntry) {
  const r = catalogEntry?.rating ?? {}
  if (Object.hasOwn(r, 'capApplied')) {
    return r.capApplied === 'unverified_cap_B'
  }
  const unverified = r.usageStatus === 'unverified' || r.verified === false
  if (!unverified) return false
  const tier = String(r.tier ?? '').toUpperCase()
  if (tier !== 'B') return false
  // Legacy snapshot without capApplied: only assume the B-tier cap when raw
  // score actually reached A/S (>= 75). Missing score must not fake a cap.
  return Number.isFinite(r.score) && r.score >= 75
}

/** Plain-text 评级依据 lines (states the un-verified cap only when it applied). */
export function extractRatingBasis(catalogEntry) {
  const r = catalogEntry?.rating ?? {}
  const reasons = Array.isArray(r.reasons) ? r.reasons.filter(Boolean).map((x) => String(x)) : []
  if (isUnverifiedCapApplied(catalogEntry) && !reasons.some((line) => line.includes('未实测'))) {
    reasons.unshift('未实测验证（评级封顶 B 级）')
  }
  return reasons
}

/** `[等级] XX分` + four bars + plain 评级依据 list, rendered above the tabs. */
function renderRatingPanel(doc, entry) {
  const panel = doc.createElement('div')
  panel.className = 'dssm-rating-panel'
  panel.setAttribute('data-dssm-rating-panel', String(entry?.stableSkillId ?? ''))

  const badgeDesc = formatCatalogRatingBadge(entry)
  const headline = doc.createElement('div')
  headline.className = 'dssm-rating-headline'
  if (badgeDesc) {
    const tierEl = makeTextEl(doc, 'span', 'dssm-catalog-tier', badgeDesc.label + (badgeDesc.score !== null ? ' ' + badgeDesc.score + '分' : ''))
    tierEl.setAttribute('data-tier', badgeDesc.tier)
    tierEl.setAttribute('data-unverified', badgeDesc.unverified ? 'true' : 'false')
    tierEl.title = badgeDesc.title
    headline.appendChild(tierEl)
    // 已实测 / 未实测 sits right next to the tier: "how good" and "was it ever
    // measured" are two different facts and must not be merged into one chip.
    appendVerifiedBadge(doc, headline, entry)
    // The cap hint belongs to the rating kernel's own verdict, never to a bare
    // "usage unverified" flag: a feedback-verified skill keeps its A/S tier and
    // must not claim it was capped.
    if (isUnverifiedCapApplied(entry)) {
      const capEl = makeTextEl(doc, 'span', 'dssm-rating-cap', '未实测验证（评级封顶 B 级）')
      if (capEl.style) capEl.style.color = 'var(--dsw-alias-state-warn-primary,#d49245)'
      capEl.setAttribute('data-dssm-rating-cap', 'unverified_cap_B')
      headline.appendChild(capEl)
    }
  }
  const r = entry?.rating ?? {}
  const metaParts = []
  if (Number.isFinite(r.sourceScore)) metaParts.push('来源 ' + Math.round(r.sourceScore))
  if (Number.isFinite(r.usageScore)) metaParts.push('使用 ' + Math.round(r.usageScore))
  if (Number.isFinite(r.feedbackScore)) metaParts.push('反馈 ' + Math.round(r.feedbackScore))
  if (metaParts.length > 0) {
    const metaEl = makeTextEl(doc, 'span', '', metaParts.join(' · '))
    if (metaEl.style) metaEl.style.opacity = '0.78'
    headline.appendChild(metaEl)
  }
  panel.appendChild(headline)

  // Honest rating provenance/context fields: rubric benchmark, domain track,
  // who verified the usage and how many grants were issued. Each is rendered
  // only when the catalog actually published it.
  const detailFields = [
    ['rubricBenchmark', '对标基准', 'data-dssm-rating-benchmark'],
    ['domainTrack', '赛道', 'data-dssm-rating-domain-track'],
    ['verifiedBy', '实测来源', 'data-dssm-rating-verified-by'],
    ['grantCount', '借用授权次数', 'data-dssm-rating-grant-count'],
  ]
  const detailParts = []
  for (const [key, label, attr] of detailFields) {
    const raw = key === 'grantCount'
      ? (entry?.usage?.grantCount ?? entry?.rating?.grantCount ?? entry?.grantCount)
      : (r[key] !== undefined && r[key] !== null ? r[key] : entry?.[key])
    const text = formatRatingDetailValue(raw)
    if (text === '') continue
    detailParts.push([label + ' ' + text, attr])
  }
  if (detailParts.length > 0) {
    const detailEl = doc.createElement('div')
    detailEl.className = 'dssm-rating-details'
    detailEl.setAttribute('data-dssm-rating-details', '1')
    for (const [text, attr] of detailParts) {
      const span = makeTextEl(doc, 'span', 'dssm-rating-detail', text)
      span.setAttribute(attr, '1')
      if (span.style) span.style.opacity = '0.82'
      detailEl.appendChild(span)
    }
    panel.appendChild(detailEl)
  }

  const dims = extractRatingDimensions(entry)
  if (dims.length > 0) {
    const bars = doc.createElement('div')
    bars.className = 'dssm-rating-bars'
    bars.setAttribute('data-dssm-rating-scale', dims.map((dim) => dim.max).join('/'))
    for (const dim of dims) {
      const cell = doc.createElement('div')
      cell.className = 'dssm-rating-dim'
      cell.setAttribute('data-dssm-rating-dim', dim.key)
      const dimMax = Number.isFinite(dim.max) && dim.max > 0 ? dim.max : 100
      // Scale each bar against its OWN maximum (30 / 30 / 20 / 20) so a 26/30
      // reads as 87%, not as a 26% stub next to a full 20/20 bar.
      const percent = dim.score === null ? 0 : Math.max(0, Math.min(100, Math.round((dim.score / dimMax) * 100)))
      const head = doc.createElement('div')
      head.className = 'dssm-rating-dim-head'
      head.appendChild(makeTextEl(doc, 'span', '', dim.label))
      head.appendChild(makeTextEl(doc, 'span', '', dim.score === null ? '-' : (dim.score + ' / ' + dimMax)))
      cell.appendChild(head)
      const track = doc.createElement('div')
      track.className = 'dssm-rating-bar'
      track.setAttribute('data-max', String(dimMax))
      const fill = doc.createElement('div')
      fill.className = 'dssm-rating-bar-fill'
      fill.setAttribute('data-score', dim.score === null ? '0' : String(dim.score))
      fill.setAttribute('data-max', String(dimMax))
      fill.setAttribute('data-percent', String(percent))
      if (fill.style) fill.style.width = percent + '%'
      track.appendChild(fill)
      cell.appendChild(track)
      bars.appendChild(cell)
    }
    panel.appendChild(bars)
  } else {
    const hint = makeTextEl(doc, 'div', '', '四维工程分待刷新：点击「扫描评级」生成 触发 / 可执行 / 精简 / 验收 分项')
    if (hint.style) hint.style.opacity = '0.72'
    panel.appendChild(hint)
  }

  const reasons = extractRatingBasis(entry)
  if (reasons.length > 0) {
    const list = doc.createElement('div')
    list.className = 'dssm-rating-reasons'
    list.setAttribute('data-dssm-rating-reasons', '1')
    for (const line of reasons) {
      list.appendChild(makeTextEl(doc, 'div', 'dssm-rating-reason', line))
    }
    panel.appendChild(list)
  }

  return panel
}

/** One-line "core difference" for a横向对比 row. */
function describePeerDiff(peer) {
  if (!peer || typeof peer !== 'object') return ''
  const summaryZh = peer.comparisonSummary?.diffSummaryZh
  if (typeof summaryZh === 'string' && summaryZh.trim() !== '') return summaryZh.trim()
  const direct = peer.coreDiff ?? peer.diffSummaryZh ?? peer.diffVsLeader ?? peer.diffSummary ?? peer.oneLineDiff
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const oneLiner = peer.summaryZh?.corePurpose ?? peer.summaryZh?.oneLiner
  if (typeof oneLiner === 'string' && oneLiner.trim() !== '') return oneLiner.trim()
  const roles = Array.isArray(peer.presentRoles) ? peer.presentRoles : []
  if (roles.length > 0) return '章节：' + roles.join('/')
  return ''
}

function describePeerGates(peer) {
  if (!peer || typeof peer !== 'object') return '—'
  const scripts = Array.isArray(peer.scripts) ? peer.scripts : []
  const gates = Array.isArray(peer.evalGates) ? peer.evalGates : (Array.isArray(peer.gates) ? peer.gates : [])
  const roles = Array.isArray(peer.presentRoles) ? peer.presentRoles : []
  const resCount = Number.isFinite(peer.declaredResourcesCount) ? peer.declaredResourcesCount : 0
  const parts = []
  if (scripts.length > 0) parts.push('脚本 ' + scripts.length)
  else if (peer.hasScripts === true) parts.push('含脚本')
  else if (resCount > 0) parts.push('含资源 ' + resCount)
  if (gates.length > 0) parts.push('门禁 ' + gates.length)
  else if (peer.hasGates === true || roles.includes('verification')) parts.push('含门禁')
  return parts.length > 0 ? parts.join(' · ') : '—'
}

/** Rating + engineering-score cell text for a横向对比 row. */
function describePeerRating(peer) {
  const badge = formatCatalogRatingBadge(peer)
  const r = peer?.rating && typeof peer.rating === 'object' ? peer.rating : {}
  const head = badge ? badge.label + (badge.score !== null ? ' ' + badge.score + '分' : '') : '[?] -'
  const eng = []
  if (Number.isFinite(r.sourceScore)) eng.push('工程 ' + Math.round(r.sourceScore))
  if (Number.isFinite(r.score)) eng.push('总评 ' + Math.round(r.score))
  const text = eng.length > 0 ? head + ' · ' + eng.join(' / ') : head
  const title = '工程分（sourceScore） / 总评：' + (eng.length > 0 ? eng.join(' / ') : '未评级')
  return { text, title }
}

/**
 * Horizontal comparison matrix (技能 / 所属库 / 工程分·总评 / Token / 脚本与门禁 /
 * 核心差异). The first data row is always the currently inspected skill so the
 * deltas read against an explicit baseline. Works for real cluster peers and for
 * `/catalog/detail` `similarPeers` of skills that never got a cluster.
 */
function renderPeerMatrix(doc, { peers = [], currentId = '', currentSkill = null, onSelectPeer } = {}) {
  const box = doc.createElement('div')
  box.className = 'dssm-peer-table'
  box.setAttribute('data-dssm-peer-table', '1')

  const head = doc.createElement('div')
  head.className = 'dssm-peer-row dssm-peer-head'
  for (const label of ['技能', '所属库', '工程分 / 总评', 'Token', '脚本/门禁', '核心差异']) {
    head.appendChild(makeTextEl(doc, 'span', 'dssm-peer-cell', label))
  }
  box.appendChild(head)

  const appendRow = (peer, { isCurrent = false } = {}) => {
    const id = String(peer?.stableSkillId ?? '')
    const row = doc.createElement('button')
    row.type = 'button'
    row.className = 'dssm-peer-row' + (isCurrent ? ' current' : '')
    if (isCurrent) row.setAttribute('data-dssm-peer-current', '1')
    row.setAttribute('data-dssm-catalog-peer', id || '1')

    const nameCell = makeTextEl(doc, 'span', 'dssm-peer-cell')
    if (isCurrent) nameCell.appendChild(makeTextEl(doc, 'span', 'dssm-peer-current-tag', '当前'))
    nameCell.appendChild(makeTextEl(doc, 'span', '', peer?.name ? '/' + peer.name : (id || '-')))
    if (peer?.isRecommended) nameCell.appendChild(makeTextEl(doc, 'span', '', ' ★'))
    nameCell.title = id
    row.appendChild(nameCell)

    const libName = resolveCatalogLibraryName(peer) || String(peer?.projectName ?? peer?.source ?? '').trim() || '—'
    const libCell = makeTextEl(doc, 'span', 'dssm-peer-cell', libName)
    libCell.title = libName
    row.appendChild(libCell)

    const ratingInfo = describePeerRating(peer)
    const ratingCell = makeTextEl(doc, 'span', 'dssm-peer-cell', ratingInfo.text)
    ratingCell.title = ratingInfo.title
    row.appendChild(ratingCell)

    row.appendChild(makeTextEl(doc, 'span', 'dssm-peer-cell', Number.isFinite(peer?.tokenCost) ? '~' + peer.tokenCost : '—'))
    row.appendChild(makeTextEl(doc, 'span', 'dssm-peer-cell', describePeerGates(peer)))
    const diffCell = makeTextEl(doc, 'span', 'dssm-peer-cell', isCurrent ? '本行基线（当前速览技能）' : describePeerDiff(peer))
    diffCell.title = diffCell.textContent
    row.appendChild(diffCell)

    row.addEventListener?.('click', () => {
      if (isCurrent) return
      if (id !== '' && id === currentId) return
      onSelectPeer?.(peer)
    })
    box.appendChild(row)
  }

  if (currentSkill && typeof currentSkill === 'object') appendRow(currentSkill, { isCurrent: true })
  for (const peer of peers) {
    const peerId = String(peer?.stableSkillId ?? '')
    if (peerId !== '' && peerId === currentId) continue
    appendRow(peer)
  }
  return box
}

function renderInspectCard(doc, {
  selectedSkill,
  catalog,
  bundles = [],
  policySkills = [],
  policyIndex = null,
  catalogIndex = null,
  drawerState,
  detailData = null,
  onSelectInspectTab,
  onSelectPeer,
  onCloseInspect,
  onCatalogFeedback,
  onConvergeCluster,
  onTranslateOne,
  onBorrowSkill,
  onRevokeBorrowSkill,
  onAddToBundle,
}) {
  const card = doc.createElement('div')
  card.className = 'dssm-catalog-inspect'
  card.setAttribute('data-dssm-catalog-inspect', selectedSkill.stableSkillId || '')

  const pIndex = policyIndex ?? buildSkillIndex(policySkills)
  const cIndex = catalogIndex ?? buildSkillIndex(Array.isArray(catalog?.skills) ? catalog.skills : [])
  const catalogSkillsList = cIndex.items

  const header = doc.createElement('div')
  header.style && (header.style.display = 'flex', header.style.justifyContent = 'space-between', header.style.alignItems = 'center', header.style.gap = '8px')

  const titleWrap = doc.createElement('div')
  titleWrap.style && (titleWrap.style.display = 'flex', titleWrap.style.alignItems = 'center', titleWrap.style.gap = '6px', titleWrap.style.flexWrap = 'wrap')

  titleWrap.appendChild(makeTextEl(doc, 'strong', '', '/' + selectedSkill.name))

  const badgeDesc = formatCatalogRatingBadge(selectedSkill)
  if (badgeDesc) {
    const tierEl = makeTextEl(doc, 'span', 'dssm-catalog-tier', badgeDesc.label + (badgeDesc.score !== null ? ' ' + badgeDesc.score + '分' : ''))
    tierEl.setAttribute('data-tier', badgeDesc.tier)
    tierEl.setAttribute('data-unverified', badgeDesc.unverified ? 'true' : 'false')
    tierEl.title = badgeDesc.title
    titleWrap.appendChild(tierEl)
  }

  const metaEl = doc.createElement('span')
  metaEl.style && (metaEl.style.opacity = '0.78')
  const metaParts = [selectedSkill.stableSkillId, selectedSkill.categoryZh]
  if (Number.isFinite(selectedSkill.tokenCost)) metaParts.push('~' + selectedSkill.tokenCost + ' tok')
  metaEl.textContent = metaParts.filter(Boolean).join(' · ')
  titleWrap.appendChild(metaEl)

  const closeBtn = doc.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'dssm-scope-btn'
  closeBtn.textContent = '关闭速览'
  closeBtn.addEventListener?.('click', () => onCloseInspect?.())

  header.appendChild(titleWrap)
  header.appendChild(closeBtn)
  card.appendChild(header)

  // Rating is a first-class visible block, never hidden behind a tab or a hover title.
  card.appendChild(renderRatingPanel(doc, selectedSkill))

  // 操作区：按需翻译 / 借用（Manager ↔ 小闪电 ⚡）/ 加入 @工作流包，全部落在当前卡片上。
  const actions = doc.createElement('div')
  actions.className = 'dssm-catalog-actions'
  actions.setAttribute('data-dssm-catalog-actions', selectedSkill.stableSkillId || '1')

  const translateBtn = doc.createElement('button')
  translateBtn.type = 'button'
  translateBtn.className = 'dssm-scope-btn'
  translateBtn.setAttribute('data-dssm-catalog-translate-one', '1')
  translateBtn.disabled = drawerState?.distilling === true
  translateBtn.title = '只翻译这一张卡片的中文速览（forceDistill，不刷新 GitHub，不扫描全库）'
  translateBtn.textContent = drawerState?.distilling === true ? '翻译中…' : '翻译此卡'
  translateBtn.addEventListener?.('click', () => onTranslateOne?.(selectedSkill))
  actions.appendChild(translateBtn)

  if (isCatalogBorrowableSkill(selectedSkill)) {
    const mode = drawerState?.borrowState?.[selectedSkill.stableSkillId] ?? ''
    const mkBorrowBtn = (scope, text) => {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'dssm-scope-btn' + (mode === scope ? ' active' : '')
      btn.setAttribute('data-dssm-catalog-borrow', scope)
      btn.disabled = drawerState?.borrowing === true
      btn.title = scope === 'turn'
        ? '为本轮对话借用该跨项目库技能（小闪电 ⚡ 也可立即看到）'
        : '为当前会话借用该跨项目库技能（换一轮仍可用）'
      btn.textContent = text
      btn.addEventListener?.('click', () => onBorrowSkill?.(selectedSkill, scope))
      return btn
    }
    actions.appendChild(mkBorrowBtn('turn', '本轮借用', 'turn'))
    actions.appendChild(mkBorrowBtn('session', '会话借用', 'session'))
    const revokeBtn = doc.createElement('button')
    revokeBtn.type = 'button'
    revokeBtn.className = 'dssm-scope-btn danger'
    revokeBtn.setAttribute('data-dssm-catalog-revoke-borrow', '1')
    revokeBtn.disabled = drawerState?.borrowing === true
    revokeBtn.title = '撤销当前会话对该技能的借用'
    revokeBtn.textContent = '撤销借用'
    revokeBtn.addEventListener?.('click', () => onRevokeBorrowSkill?.(selectedSkill))
    actions.appendChild(revokeBtn)
  }

  if (Array.isArray(bundles) && bundles.length > 0) {
    const detailBundleSel = doc.createElement('select')
    detailBundleSel.className = 'dssm-catalog-select'
    detailBundleSel.setAttribute('data-dssm-catalog-bundle-target-detail', '1')
    detailBundleSel.setAttribute('aria-label', '选择目标 @工作流包')
    const optNew = doc.createElement('option')
    optNew.value = ''
    optNew.textContent = '新建 @工作流包'
    detailBundleSel.appendChild(optNew)
    for (const bundle of bundles) {
      const ids = Array.isArray(bundle?.skills)
        ? bundle.skills
        : (Array.isArray(bundle?.items) ? bundle.items.map((it) => it?.stableSkillId).filter(Boolean) : [])
      const opt = doc.createElement('option')
      opt.value = String(bundle?.id ?? '')
      opt.textContent = (bundle?.label || ('@' + bundle?.id)) + ' (' + ids.length + '/' + MAX_BUNDLE_SKILLS + ')'
      detailBundleSel.appendChild(opt)
    }
    detailBundleSel.value = String(drawerState?.bundleTargetId ?? '')
    detailBundleSel.addEventListener?.('change', () => {
      if (drawerState && typeof drawerState === 'object') {
        drawerState.bundleTargetId = String(detailBundleSel.value ?? '')
      }
    })
    actions.appendChild(detailBundleSel)
  }

  const bundleBtn = doc.createElement('button')
  bundleBtn.type = 'button'
  bundleBtn.className = 'dssm-scope-btn'
  bundleBtn.setAttribute('data-dssm-catalog-bundle-add', '1')
  bundleBtn.title = `加入 @工作流包（每包上限 ${MAX_BUNDLE_SKILLS} 项）`
  bundleBtn.textContent = '加入 @工作流包'
  bundleBtn.addEventListener?.('click', () => onAddToBundle?.([selectedSkill]))
  actions.appendChild(bundleBtn)

  card.appendChild(actions)

  const tabs = doc.createElement('div')
  tabs.className = 'dssm-catalog-tabs'
  tabs.setAttribute('role', 'tablist')
  const activeTab = drawerState.inspectTab || 'overview'
  const tabDefs = [
    ['overview', '10秒中文速览'],
    ['compare', '同类对比'],
    ['signals', '来源与过程信号'],
  ]
  for (const [tabId, tabLabel] of tabDefs) {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'dssm-scope-btn' + (activeTab === tabId ? ' active' : '')
    btn.setAttribute('role', 'tab')
    btn.setAttribute('data-dssm-catalog-tab', tabId)
    btn.setAttribute('aria-selected', activeTab === tabId ? 'true' : 'false')
    btn.textContent = tabLabel
    btn.addEventListener?.('click', () => onSelectInspectTab?.(tabId, selectedSkill))
    tabs.appendChild(btn)
  }
  card.appendChild(tabs)

  const tabBody = doc.createElement('div')
  tabBody.className = 'dssm-catalog-kv'

  if (activeTab === 'overview') {
    const s = selectedSkill.summaryZh ?? {}
    const corePurpose = s.corePurpose || s.oneLiner
    const provenanceLabel = formatSummaryProvenance(s.distilledBy ?? selectedSkill.summaryZhDistilledBy)
    if (provenanceLabel !== '') {
      const provTag = makeTextEl(doc, 'span', 'dssm-summary-provenance', '速览来源：' + provenanceLabel)
      provTag.setAttribute('data-dssm-summary-provenance', String(s.distilledBy ?? selectedSkill.summaryZhDistilledBy))
      if (provTag.style) provTag.style.opacity = '0.82'
      tabBody.appendChild(provTag)
    }
    // 「一句话定位」was pure noise once skills are grouped by library/category:
    // it re-printed the English description. Only the five actionable fields stay.
    appendKvRow(doc, tabBody, '核心用途', corePurpose || '暂无中文速览，可点击「翻译此卡」生成')
    appendKvRow(doc, tabBody, '适用与慎用边界', s.usageBoundary || [s.whenToUse, s.whenNotToUse].filter(Boolean).join('；'))
    appendKvRow(doc, tabBody, '预期产出', s.expectedOutput)
    appendKvRow(doc, tabBody, '前置与消耗', s.prereqsAndCost || s.constraints)
    appendKvRow(doc, tabBody, '设计流派', s.philosophyTag)

    const fb = selectedSkill.userFeedback ?? {}
    const fbRow = doc.createElement('div')
    fbRow.style && (fbRow.style.display = 'flex', fbRow.style.gap = '6px', fbRow.style.flexWrap = 'wrap', fbRow.style.marginTop = '4px')

    const mkFbBtn = (action, text, active = false) => {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'dssm-scope-btn' + (active ? ' active' : '')
      btn.setAttribute('data-dssm-catalog-feedback', action)
      btn.textContent = text
      btn.addEventListener?.('click', () => onCatalogFeedback?.(selectedSkill, action))
      return btn
    }

    fbRow.appendChild(mkFbBtn('upvote', '👍 赞 (' + (fb.upvotes ?? 0) + ')'))
    fbRow.appendChild(mkFbBtn('downvote', '👎 踩 (' + (fb.downvotes ?? 0) + ')'))
    const pinned = fb.pinned === true
    fbRow.appendChild(mkFbBtn(pinned ? 'unpin' : 'pin', pinned ? '📌 已置顶' : '📌 置顶', pinned))
    tabBody.appendChild(fbRow)
  } else if (activeTab === 'compare') {
    const detailPeers = Array.isArray(detailData?.similarPeers) ? detailData.similarPeers : []
    const cmpData = drawerState.compareData
    // Keyed on the SKILL, not the cluster: a non-recommended baseline must not
    // have its peer list replaced by the cluster leader's list.
    const cmpForCurrent = cmpData && (
      (!cmpData._forSkillId && !cmpData._forClusterId)
      || (cmpData._forSkillId === selectedSkill.stableSkillId)
    )
    const detailForCurrent = detailData && detailData.id === selectedSkill.stableSkillId
    const cluster = (detailForCurrent && detailData?.cluster)
      ?? (cmpForCurrent && cmpData?.cluster)
      ?? (selectedSkill.clusterId ? catalog?.clusters?.[selectedSkill.clusterId] : null)
    if (cluster && Array.isArray(cluster.members) && cluster.members.length > 0) {
      const clusterTitle = makeTextEl(doc, 'div', '', (cluster.titleZh || cluster.clusterId) + ' · 主推：' + (cluster.recommendedId || '-'))
      tabBody.appendChild(clusterTitle)

      for (const m of cluster.members) {
        const mRow = doc.createElement('div')
        mRow.className = 'dssm-catalog-cluster-item'
        const isLeader = m.stableSkillId === cluster.recommendedId
        const scopeInfo = resolveClusterMemberScope(m, pIndex.items, cIndex.items, pIndex, cIndex)
        const head = doc.createElement('div')
        head.textContent = (isLeader ? '★ 主推 ' : '') + m.name + ' (' + m.stableSkillId + ') · [' + (m.tier ?? '-') + '] ' + (m.score ?? '-') + '分 · ~' + (m.tokenCost ?? 0) + ' tok · ' + scopeInfo.scopeLabel
        mRow.appendChild(head)

        const sub = doc.createElement('div')
        sub.style && (sub.style.opacity = '0.82')
        sub.textContent = [m.role, m.styleTag, m.diffVsLeader, m.verdict].filter(Boolean).join(' · ')
        if (sub.textContent) mRow.appendChild(sub)
        tabBody.appendChild(mRow)
      }
    }

    const comparisons = cmpForCurrent && Array.isArray(cmpData?.comparisons) ? cmpData.comparisons : []

    const peerSource = detailPeers.length > 0
      ? detailPeers
      : comparisons.map((cmp) => {
          if (!cmp?.target || typeof cmp.target !== 'object') return null
          return {
            ...cmp.target,
            ...(cmp.comparisonSummary ? { comparisonSummary: cmp.comparisonSummary } : {}),
            ...(cmp.similarity !== undefined ? { similarity: cmp.similarity } : {}),
          }
        }).filter(Boolean)

    if (peerSource.length > 0) {
      const matrixTitle = makeTextEl(doc, 'div', '', '横向对比（点击任一行可直接切换查看）：')
      if (matrixTitle.style) matrixTitle.style.opacity = '0.85'
      tabBody.appendChild(matrixTitle)
      tabBody.appendChild(renderPeerMatrix(doc, {
        peers: peerSource,
        currentId: selectedSkill.stableSkillId ?? '',
        currentSkill: selectedSkill,
        onSelectPeer,
      }))
    } else if (!cluster) {
      const emptyCmp = makeTextEl(doc, 'div', '', '该技能暂无同类候选（可点击「扫描评级」重建同类簇与横向对比）')
      emptyCmp.style && (emptyCmp.style.opacity = '0.75')
      tabBody.appendChild(emptyCmp)
    }

    for (const cmp of comparisons) {
      const cmpText = formatComparisonSummary(cmp)
      if (cmpText) {
        const cmpEl = doc.createElement('div')
        cmpEl.setAttribute('data-dssm-catalog-compare-item', cmp?.target?.stableSkillId || '1')
        cmpEl.style && (cmpEl.style.opacity = '0.85')
        cmpEl.textContent = cmpText
        tabBody.appendChild(cmpEl)
      }
    }

    const others = Array.isArray(cluster?.members)
      ? cluster.members.filter((m) => m.stableSkillId !== cluster.recommendedId)
      : []
    if (others.length > 0) {
      const scopeSummary = summarizeClusterConvergenceScopes(others, pIndex.items, cIndex.items, pIndex, cIndex)
      const isConverging = drawerState.convergingClusterId === (cluster.clusterId || '1')
      const scopeNote = makeTextEl(doc, 'div', '', '收敛范围：将对 ' + others.length + ' 项非主推技能写入 ' + scopeSummary + ' 按需模式')
      scopeNote.style && (scopeNote.style.opacity = '0.78')
      tabBody.appendChild(scopeNote)

      const convergeBtn = doc.createElement('button')
      convergeBtn.type = 'button'
      convergeBtn.className = 'dssm-scope-btn primary'
      convergeBtn.setAttribute('data-dssm-catalog-converge', cluster.clusterId || '1')
      convergeBtn.disabled = isConverging
      convergeBtn.textContent = isConverging ? '正在收敛…' : '保留主推，其余退回按需'
      convergeBtn.addEventListener?.('click', () => onConvergeCluster?.(cluster))
      tabBody.appendChild(convergeBtn)
    }
  } else {
    const prov = selectedSkill.provenance
    if (prov?.ownerRepo || prov?.sourceType || prov?.url) {
      appendKvRow(doc, tabBody, '来源归属', [prov.sourceType, prov.ownerRepo, prov.url].filter(Boolean).join(' · '))
    }
    const gh = selectedSkill.github
    if (gh) {
      const ghLine = (gh.ownerRepo || '-') + ' · ' + (gh.stars ?? 0) + ' ★ · ' + (gh.openIssuesCount ?? 0) + ' Open Issues' + (gh.archived ? ' · 已归档' : '')
      appendKvRow(doc, tabBody, 'GitHub 信号', ghLine)
      const issues = Array.isArray(gh.topIssues) ? gh.topIssues.slice(0, 5) : []
      for (const issue of issues) {
        const issueEl = doc.createElement('div')
        issueEl.style && (issueEl.style.opacity = '0.82')
        issueEl.textContent = typeof issue === 'string'
          ? 'Issue: ' + issue
          : ('#' + (issue?.number ?? '') + ' ' + (issue?.title ?? '')).trim()
        if (issueEl.textContent) tabBody.appendChild(issueEl)
      }
    } else {
      appendKvRow(doc, tabBody, 'GitHub 信号', '本地技能（未关联公开 GitHub 仓库）')
    }

    const r = selectedSkill.rating ?? {}
    const mn = selectedSkill.mnemon
    const sig = mn?.signals ?? {}
    const mnParts = [
      r.usageStatus === 'unverified' ? '未实测' : ('已实测（' + (r.usageCount ?? 0) + ' 次）'),
      Number.isFinite(mn?.trajectoryCount) ? 'Mnemon 轨迹 ' + mn.trajectoryCount : '',
      Number.isFinite(mn?.evalScore) ? '回测 ' + mn.evalScore + ' 分' : '',
      (sig.success ?? 0) > 0 ? '成功 +' + sig.success : '',
      (sig.correction ?? 0) > 0 ? '纠正 -' + sig.correction : '',
      (sig.skillMisleading ?? 0) > 0 ? '误导 -' + sig.skillMisleading : '',
      (sig.toolFailure ?? 0) > 0 ? '失败 -' + sig.toolFailure : '',
    ].filter(Boolean)
    appendKvRow(doc, tabBody, '过程与使用信号', mnParts.join(' · '))

    const basis = extractRatingBasis(selectedSkill)
    if (basis.length > 0) appendKvRow(doc, tabBody, '评级依据', basis.join('；'))
  }

  card.appendChild(tabBody)
  return card
}

function normalizeExternalCandidate(raw) {
  const item = raw && typeof raw === 'object' ? raw : {}
  const firstString = (...vals) => {
    for (const value of vals) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }
  return {
    repo: firstString(item.repo, item.repoFullName, item.fullName, item.full_name, item.ownerRepo, item.owner_repo),
    path: firstString(item.path, item.skillPath, item.skill_path, item.dir, item.directory),
    name: firstString(item.skillName, item.skill_name, item.name, item.skill, item.id),
    description: firstString(item.description, item.summary, item.desc),
  }
}

function extractExternalList(res) {
  if (!res || typeof res !== 'object') return []
  const keys = ['items', 'entries', 'ledger', 'skills', 'results', 'matches', 'repositories']
  for (const key of keys) {
    if (Array.isArray(res[key])) return res[key]
  }
  for (const nestedKey of ['data', 'ledger', 'result']) {
    const nested = res[nestedKey]
    if (nested && typeof nested === 'object') {
      for (const key of keys) {
        if (Array.isArray(nested[key])) return nested[key]
      }
    }
  }
  return []
}

function describeExternalPreview(res) {
  if (!res || typeof res !== 'object') return ''
  const nested = (res.preview && typeof res.preview === 'object') ? res.preview : res
  const lines = []
  const add = (label, value) => {
    if (typeof value === 'string' && value.trim() !== '') {
      lines.push(label + '：' + value.trim().slice(0, 1200))
    }
  }
  const candidate = normalizeExternalCandidate({ ...res, ...nested })
  if (candidate.name) add('技能', candidate.name)
  if (candidate.repo) add('仓库', candidate.repo)
  if (candidate.path) add('路径', candidate.path)
  if (candidate.description) add('说明', candidate.description)
  add('SKILL.md', nested.skillMd ?? nested.skill_md ?? nested.content ?? nested.body ?? res.skillMd)
  const files = Array.isArray(nested.files) ? nested.files : (Array.isArray(res.files) ? res.files : null)
  if (files) {
    const paths = files.map((file) => (
      typeof file === 'string' ? file : (file?.path ?? file?.name ?? '')
    )).filter(Boolean)
    if (paths.length > 0) add('文件', paths.slice(0, 30).join(', '))
  }
  if (lines.length === 0) {
    try {
      lines.push(JSON.stringify(nested).slice(0, 1200))
    } catch {
      lines.push('已获取只读预览')
    }
  }
  return '只读预览（尚未安装）\n' + lines.join('\n')
}

/**
 * Decorate a mounted `.dssm-section` element with policy badges, segmented controls,
 * calibrated token summary, catalog ratings/cards, and the「领域借用库 & `@工作流包`」drawer.
 * Exported for unit tests with lightweight DOM implementations.
 */
export function syncSkillsManagerSectionDom(sectionEl, {
  doc = globalThis.document,
  policy,
  bundles = [],
  catalog = null,
  drawerState = { open: false, editingId: null, statusText: '', statusKind: 'info' },
  onToggleInvocation,
  onSaveBundle,
  onDeleteBundle,
  onToggleDrawer,
  onRefresh,
  onSelectSkill,
  onCloseInspect,
  onSelectInspectTab,
  onCatalogFeedback,
  onConvergeCluster,
  onScanCatalog,
  onDistillCatalog,
  onSelectPeer,
  onFilterChange,
  onToggleClusterAudit,
  onToggleSelect,
  onSelectAllVisible,
  onClearSelection,
  onTranslateOne,
  onTranslateSelected,
  onBorrowSkill,
  onRevokeBorrowSkill,
  onBorrowSelected,
  onRevokeBorrowSelected,
  onAddSelectionToBundle,
  onToggleExternalTab,
  onExternalSearch,
  onExternalDrill,
  onExternalInstall,
  onExternalLedgerRefresh,
} = {}) {
  if (!sectionEl || !policy || policy.ok !== true) {
    cleanupSkillsManagerDom(sectionEl)
    return { matchedCount: 0, calibratedTokens: null }
  }

  ensureBridgeStyles(doc)

  const policySkills = Array.isArray(policy.skills) ? policy.skills : []
  const hasCatalog = Boolean(catalog && catalog.ok === true && Array.isArray(catalog.skills))
  const catalogSkills = hasCatalog ? catalog.skills : []
  const catalogClusters = hasCatalog && catalog.clusters && typeof catalog.clusters === 'object' ? catalog.clusters : {}
  const tierFilter = hasCatalog ? String(drawerState.tierFilter ?? '') : ''
  const categoryFilter = hasCatalog ? String(drawerState.categoryFilter ?? '') : ''
  const queryFilter = hasCatalog ? String(drawerState.queryFilter ?? '') : ''
  const projectFilter = hasCatalog ? String(drawerState.projectFilter ?? '') : ''
  const clusterAuditOpen = hasCatalog && drawerState.clusterAuditOpen === true
  const hasActiveFilter = hasCatalog && (
    tierFilter !== '' || categoryFilter !== '' || queryFilter !== '' || projectFilter !== '' || clusterAuditOpen
  )
  // One pass over each list instead of one linear scan per rendered row.
  const policyIndex = buildSkillIndex(policySkills)
  const catalogIndex = buildSkillIndex(catalogSkills, { preferPathFirst: true })
  const filterState = { tierFilter, categoryFilter, queryFilter, projectFilter, clusterAuditOnly: clusterAuditOpen }

  // ---- server paging / server-authoritative match set -------------------
  // The catalog service returns a PAGE plus `matchedIds` (the full filtered id
  // list). Both are derived once here so the row loop and the card panel can
  // never disagree about what "current page" means.
  const catalogTotalCount = hasCatalog
    ? (Number.isFinite(catalog.totalCount) ? catalog.totalCount : catalogSkills.length)
    : 0
  const rawMatchedIds = hasCatalog && Array.isArray(catalog.matchedIds) ? catalog.matchedIds : null
  const catalogMatchedIds = rawMatchedIds
    ? rawMatchedIds.map((id) => String(id ?? '').trim()).filter((id) => id !== '')
    : null
  const catalogMatchedIdSet = catalogMatchedIds ? new Set(catalogMatchedIds) : null
  const catalogPaged = hasCatalog && (
    catalog?.paging?.paged === true || catalogTotalCount > catalogSkills.length
  )
  const catalogPageOffset = (() => {
    const fromPaging = Number(catalog?.paging?.offset)
    if (Number.isFinite(fromPaging) && fromPaging >= 0) return Math.floor(fromPaging)
    const fromTop = Number(catalog?.offset)
    if (Number.isFinite(fromTop) && fromTop >= 0) return Math.floor(fromTop)
    const requested = Number(drawerState.pageOffset)
    return Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0
  })()
  const catalogPageLimit = (() => {
    const fromPaging = Number(catalog?.paging?.limit)
    if (Number.isFinite(fromPaging) && fromPaging > 0) return Math.floor(fromPaging)
    const fromTop = Number(catalog?.limit)
    if (Number.isFinite(fromTop) && fromTop > 0) return Math.floor(fromTop)
    const requested = Number(drawerState.pageLimit)
    return Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 60
  })()
  const catalogGeneratedAt = String(catalog?.generatedAt ?? '')

  const domTokensByKey = new Map()
  const rows = [...(sectionEl.querySelectorAll?.('.dssm-skill-row') ?? [])]
  let matchedCount = 0

  // Root key / root path are per-source, not per-row: reading them per row made
  // the sync O(R²) because `.dssm-source-path` was re-queried inside a 2,700-row
  // subtree for every single row.
  const sourceMetaCache = new Map()
  const readSourceMeta = (sourceSection) => {
    if (!sourceSection) return { rootKey: '', rootPath: '' }
    const cached = sourceMetaCache.get(sourceSection)
    if (cached) return cached
    const meta = {
      rootKey: sourceSection.getAttribute?.('data-source-key') ?? '',
      rootPath: String(sourceSection.querySelector?.('.dssm-source-path')?.textContent ?? '').trim(),
    }
    sourceMetaCache.set(sourceSection, meta)
    return meta
  }

  for (const row of rows) {
    const sourceSection = row.closest?.('.dssm-source')
    const rootMeta = readSourceMeta(sourceSection)
    const rootKey = rootMeta.rootKey
    const rootPath = rootMeta.rootPath
    const rowName = extractRowSkillName(row)
    const matched = resolveIndexedPolicySkill(policyIndex, { rowName, rootKey, rootPath })
    const catalogEntry = hasCatalog
      ? resolveIndexedCatalogSkill(catalogIndex, {
          stableSkillId: matched?.stableSkillId,
          canonicalPath: matched?.canonicalPath,
          path: matched?.path,
          rowName,
          rootKey,
          rootPath,
        }, { paged: catalogPaged })
      : null

    if (hasActiveFilter) {
      // 1) `matchedIds` (server, full catalog) wins: an id present in the set is
      //    a match even when its card lives on another page, and an id absent
      //    from it is a proven non-match even when a same-named entry from
      //    another library sits on this page.
      // 2) Without `matchedIds`, a paged/truncated catalog must never hide a
      //    policy row that simply has no catalog entry in this page — only
      //    entries we actually hold and that fail the filter are hidden.
      const policyId = String(matched?.stableSkillId ?? '').trim()
      let pass
      if (catalogMatchedIdSet) {
        pass = policyId !== ''
          ? catalogMatchedIdSet.has(policyId)
          : (!catalogEntry ? catalogPaged : matchesCatalogFilters(catalogEntry, filterState, catalogClusters))
      } else if (catalogEntry) {
        pass = matchesCatalogFilters(catalogEntry, filterState, catalogClusters)
      } else {
        pass = catalogPaged
      }
      if (!pass) {
        if (row.getAttribute?.('data-dssm-catalog-hidden') !== '1') {
          row.setAttribute?.('data-dssm-catalog-hidden', '1')
          if (row.style) row.style.display = 'none'
        }
      } else if (row.getAttribute?.('data-dssm-catalog-hidden') === '1') {
        row.removeAttribute?.('data-dssm-catalog-hidden')
        if (row.style) row.style.display = ''
      }
    } else if (row.getAttribute?.('data-dssm-catalog-hidden') === '1') {
      row.removeAttribute?.('data-dssm-catalog-hidden')
      if (row.style) row.style.display = ''
    }

    const tokenBadge = row.querySelector?.('.dssm-token-badge')
    const parsedDomToken = parseTokenBadgeText(tokenBadge?.textContent)
    if (parsedDomToken !== undefined && matched) {
      const normPath = normalizeBridgeSkillPath(matched.canonicalPath || matched.path || '')
      if (normPath) domTokensByKey.set(normPath, parsedDomToken)
      if (matched.stableSkillId) domTokensByKey.set(matched.stableSkillId, parsedDomToken)
      if (matched.name) domTokensByKey.set(matched.name.toLowerCase(), parsedDomToken)
    }

    let container = row.querySelector?.(`[${BRIDGE_ATTR}="row"]`)
    let onelinerEl = row.querySelector?.(`[${BRIDGE_ATTR}="oneliner"]`)
    if (!matched && !catalogEntry) {
      container?.remove?.()
      onelinerEl?.remove?.()
      continue
    }
    if (matched) matchedCount += 1

    const badgeInfo = matched ? formatScopeLayerBadge(matched) : null
    const isAlways = matched ? isPolicySkillModelInvocable(matched) : false
    const isBorrowable = matched ? isPolicySkillBorrowable(matched) : false
    const isFileLocked = matched?.invocation?.fileLocked === true
    const ratingBadge = formatCatalogRatingBadge(catalogEntry)
    const oneLiner = String(catalogEntry?.summaryZh?.oneLiner ?? '').trim()

    // Skip the rebuild entirely when the rendered state is already correct.
    // Rebuilding identical DOM on every mutation is what fed the observer loop.
    const rowSignature = [
      matched?.stableSkillId ?? '',
      matched?.name ?? '',
      badgeInfo?.kind ?? '',
      badgeInfo?.label ?? '',
      badgeInfo?.title ?? '',
      isAlways ? '1' : '0',
      isBorrowable ? '1' : '0',
      isFileLocked ? '1' : '0',
      catalogEntry?.stableSkillId ?? '',
      ratingBadge?.tier ?? '',
      String(ratingBadge?.score ?? ''),
      ratingBadge?.unverified ? '1' : '0',
      oneLiner,
      feedbackSignature(catalogEntry),
      drawerState.selectedSkillId === catalogEntry?.stableSkillId ? '1' : '0',
    ].join('|')
    if (container && container.getAttribute?.(BRIDGE_SIG_ATTR) === rowSignature) {
      continue
    }

    if (oneLiner !== '') {
      if (!onelinerEl) {
        onelinerEl = doc.createElement('div')
        onelinerEl.className = 'dssm-catalog-oneliner'
        onelinerEl.setAttribute(BRIDGE_ATTR, 'oneliner')
        const copyEl = row.querySelector?.('.dssm-skill-copy')
        const nameEl = row.querySelector?.('.dssm-name')
        const actionsAnchor = row.querySelector?.('.dssm-skill-actions')
        if (copyEl) {
          copyEl.appendChild(onelinerEl)
        } else if (nameEl && nameEl.parentNode === row) {
          row.insertBefore(onelinerEl, actionsAnchor ?? nameEl.nextSibling)
        } else {
          row.appendChild(onelinerEl)
        }
      }
      setTextIfChanged(onelinerEl, oneLiner)
      onelinerEl.title = oneLiner
    } else if (onelinerEl) {
      onelinerEl.remove?.()
    }

    const actionsEl = row.querySelector?.('.dssm-skill-actions') ?? row
    if (!container) {
      container = doc.createElement('span')
      container.className = 'dssm-scope-bridge-row'
      container.setAttribute(BRIDGE_ATTR, 'row')
      if (actionsEl.firstChild) {
        actionsEl.insertBefore(container, actionsEl.firstChild)
      } else {
        actionsEl.appendChild(container)
      }
    }

    container.textContent = ''

    if (ratingBadge) {
      const tierEl = doc.createElement('span')
      tierEl.className = 'dssm-catalog-tier'
      tierEl.setAttribute('data-tier', ratingBadge.tier)
      tierEl.setAttribute('data-unverified', ratingBadge.unverified ? 'true' : 'false')
      tierEl.title = ratingBadge.title
      tierEl.textContent = ratingBadge.label
      container.appendChild(tierEl)
    }

    if (matched && badgeInfo) {
      const scopeBadge = doc.createElement('span')
      scopeBadge.className = 'dssm-scope-badge'
      scopeBadge.setAttribute('data-scope-kind', badgeInfo.kind)
      scopeBadge.title = badgeInfo.title
      scopeBadge.textContent = badgeInfo.label
      container.appendChild(scopeBadge)

      const seg = doc.createElement('span')
      seg.className = 'dssm-scope-seg'
      seg.setAttribute('role', 'group')
      seg.setAttribute('aria-label', `${matched.name} 模型调用策略`)

      const mkSegBtn = (label, active, targetMode) => {
        const btn = doc.createElement('button')
        btn.type = 'button'
        btn.className = `dssm-scope-seg-btn${active ? ' active' : ''}`
        btn.setAttribute('data-dssm-scope-toggle', targetMode)
        btn.disabled = isBorrowable
        btn.title = isBorrowable
          ? '只读跨项目库不支持切换，请在对话中用 / 临时借用'
          : isFileLocked && targetMode === 'always'
            ? '该技能 SKILL.md 含 disable-model-invocation: true，点击将提示确认解锁'
            : `切换为${label}`
        btn.textContent = label
        btn.addEventListener?.('click', (ev) => {
          ev.stopPropagation?.()
          onToggleInvocation?.(matched, targetMode)
        })
        return btn
      }

      const alwaysTarget = badgeInfo.kind === 'project' ? 'project-always' : 'global-always'
      seg.appendChild(mkSegBtn('自动注入', isAlways, alwaysTarget))
      seg.appendChild(mkSegBtn('指令触发', !isAlways, 'on-demand'))
      container.appendChild(seg)
    }

    if (catalogEntry) {
      const inspectBtn = doc.createElement('button')
      inspectBtn.type = 'button'
      const isSelected = drawerState.selectedSkillId === catalogEntry.stableSkillId
      inspectBtn.className = `dssm-scope-btn dssm-catalog-inspect-btn${isSelected ? ' active' : ''}`
      inspectBtn.setAttribute('data-dssm-catalog-inspect-btn', catalogEntry.stableSkillId || '')
      inspectBtn.textContent = '速览/对比'
      inspectBtn.addEventListener?.('click', (ev) => {
        ev.stopPropagation?.()
        onSelectSkill?.(catalogEntry)
      })
      container.appendChild(inspectBtn)
    }

    setAttrIfChanged(container, BRIDGE_SIG_ATTR, rowSignature)
  }

  // Calibrate `.dssm-token-summary` / `.dssm-token-summary-badge`
  const summary = computeCalibratedTokenSummary({ policy, domTokensByKey })
  const tokenSummaryEl = sectionEl.querySelector?.('.dssm-token-summary')
  if (tokenSummaryEl) {
    const badgeEl = tokenSummaryEl.querySelector?.('.dssm-token-summary-badge')
    if (badgeEl) {
      if (badgeEl.getAttribute?.('data-dssm-orig-text') === null) {
        badgeEl.setAttribute?.('data-dssm-orig-text', String(badgeEl.textContent ?? ''))
      }
      setTextIfChanged(badgeEl, `≈${summary.totalTokens.toLocaleString()}`)
    }
    let noteEl = tokenSummaryEl.querySelector?.(`[${BRIDGE_ATTR}="token-note"]`)
    if (!noteEl) {
      noteEl = doc.createElement('span')
      noteEl.className = 'dssm-scope-token-calibrated'
      noteEl.setAttribute(BRIDGE_ATTR, 'token-note')
      tokenSummaryEl.appendChild(noteEl)
    }
    setTextIfChanged(noteEl, `已按 dsh-skill-scope 校准（自动注入 ${summary.alwaysCount} 项，不含指令触发与跨项目库）`)
  }

  // Render/update「领域借用库 & `@工作流包`」drawer inside `.dssm-section`
  const libs = summarizeBorrowableLibraries(policy)
  let drawer = sectionEl.querySelector?.(`[${BRIDGE_ATTR}="drawer"]`)
  if (!drawer) {
    drawer = doc.createElement('div')
    drawer.className = 'dssm-scope-drawer'
    drawer.setAttribute(BRIDGE_ATTR, 'drawer')
    const anchor = sectionEl.querySelector?.('.dssm-filters') ?? sectionEl.querySelector?.('.dssm-section-card')?.nextSibling ?? null
    if (anchor && anchor.parentNode === sectionEl) {
      sectionEl.insertBefore(drawer, anchor)
    } else {
      sectionEl.appendChild(drawer)
    }
  }
  // The drawer head is created ONCE and only its text is updated afterwards:
  // replacing it on every sync would drop focus from a field the user is in.
  let headBtn = drawer.querySelector?.('.dssm-scope-drawer-head')
  if (!headBtn) {
    headBtn = doc.createElement('button')
    headBtn.type = 'button'
    headBtn.className = 'dssm-scope-drawer-head'
    const left = doc.createElement('span')
    left.className = 'dssm-scope-drawer-head-left'
    const right = doc.createElement('span')
    right.className = 'dssm-scope-drawer-head-right'
    headBtn.appendChild(left)
    headBtn.appendChild(right)
    headBtn.addEventListener?.('click', () => drawer.__dssmHandlers?.onToggleDrawer?.())
    drawer.appendChild(headBtn)
  }
  // Keep the newest callbacks reachable from the stable head/status listeners.
  drawer.__dssmHandlers = { onToggleDrawer, onRefresh }
  const totalBorrowCount = libs.reduce((acc, lib) => acc + lib.count, 0)
  const catalogHeadSuffix = hasCatalog ? ` · 评级目录 ${catalogTotalCount} 项` : ''
  setTextIfChanged(
    headBtn.querySelector?.('.dssm-scope-drawer-head-left'),
    `跨项目库 & @工作流包（跨项目库 ${libs.length} 个 / ${totalBorrowCount} 项 · 工作流包 ${bundles.length} 个${catalogHeadSuffix}）`,
  )
  setTextIfChanged(headBtn.querySelector?.('.dssm-scope-drawer-head-right'), drawerState.open ? '▾ 收起' : '▸ 展开')

  const selectedSkillId = String(drawerState.selectedSkillId ?? '')
  const peerCache = drawerState.peerCache && typeof drawerState.peerCache === 'object' ? drawerState.peerCache : {}
  const detailData = drawerState.detailData && typeof drawerState.detailData === 'object' ? drawerState.detailData : null
  const detailSkill = detailData && detailData.id === selectedSkillId && detailData.skill
    ? detailData.skill
    : null
  const selectedSkill = hasCatalog && selectedSkillId !== ''
    ? (detailSkill ?? catalogIndex.byId.get(selectedSkillId) ?? peerCache[selectedSkillId] ?? null)
    : null
  const compareData = drawerState.compareData && typeof drawerState.compareData === 'object' ? drawerState.compareData : null
  const drawerSel = (name) => '[' + BRIDGE_ATTR + '="' + name + '"]'

  // Lightweight scalar signature only: never stringify `clusters` (330 entries,
  // megabytes of JSON) and never fold it into the drawer-body signature —
  // that coupling is exactly what rebuilt the whole drawer on every click.
  const catalogTopSig = [
    hasCatalog ? '1' : '0',
    String(catalog?.version ?? ''),
    catalogGeneratedAt,
    String(catalogTotalCount),
    String(hasCatalog && Number.isFinite(catalog.filteredCount) ? catalog.filteredCount : catalogSkills.length),
    String(catalogSkills.length),
    String(hasCatalog && Array.isArray(catalog.categories) ? catalog.categories.length : 0),
    tierFilter,
    categoryFilter,
    queryFilter,
    projectFilter,
    drawerState.cardsExpanded === true ? '1' : '0',
    clusterAuditOpen ? '1' : '0',
    drawerState.scanning === true ? '1' : '0',
    drawerState.distilling === true ? '1' : '0',
    String(drawerState.pageOffset ?? 0),
    String(drawerState.sortBy ?? 'score'),
    drawerState.libsExpanded === true ? '1' : '0',
    libs.map((lib) => lib.name + ':' + lib.count).join(','),
  ].join('|')

  const catalogListSig = [
    catalogTopSig,
    (Array.isArray(drawerState.selectedSkillIds) ? drawerState.selectedSkillIds.join(',') : ''),
    drawerState.borrowing === true ? '1' : '0',
    String(drawerState.bundleTargetId ?? ''),
    bundles.map((b) => String(b?.id ?? '')).join(','),
  ].join('||')

  const catalogDetailSig = [
    hasCatalog ? '1' : '0',
    selectedSkill ? String(selectedSkill.stableSkillId ?? '') : '',
    selectedSkill ? ratingSignature(selectedSkill) : '',
    selectedSkill ? feedbackSignature(selectedSkill) : '',
    String(drawerState.inspectTab ?? 'overview'),
    String(drawerState.detailSeq ?? 0) + ':' + (detailData ? String(detailData.id ?? 'detail') : ''),
    String(drawerState.compareSeq ?? 0) + ':' + (compareData
      ? String(compareData._forSkillId ?? '') + '#' + String(compareData._forClusterId ?? '')
      : ''),
    String(drawerState.feedbackSeq ?? 0),
    String(drawerState.convergingClusterId ?? ''),
    String(drawerState.bundleTargetId ?? ''),
    bundles.map((b) => String(b?.id ?? '') + ':' + String((b?.skills ?? []).length)).join(','),
    drawerState.borrowing === true ? '1' : '0',
    drawerState.distilling === true ? '1' : '0',
    selectedSkill ? String(drawerState.borrowState?.[selectedSkill.stableSkillId] ?? '') : '',
  ].join('|')

  const catalogSlotSig = `${catalogListSig}###${catalogDetailSig}`

  // When the server returned `matchedIds`, the current page is already filtered
  // authoritatively on the server; skip redundant client filtering that could
  // hide matches on fields omitted from slim entries.
  const clientFilterNeeded = hasActiveFilter && (!catalogMatchedIds || tierFilter === 'verified')
  const filteredCatalogRaw = clientFilterNeeded
    ? catalogSkills.filter((entry) => matchesCatalogFilters(entry, filterState, catalogClusters))
    : catalogSkills
  const sortBy = String(drawerState.sortBy ?? 'score')
  const tierRank = (entry) => {
    const idx = ['S', 'A', 'B', 'C'].indexOf(String(entry?.rating?.tier ?? '').toUpperCase())
    return idx === -1 ? 99 : idx
  }
  const numOrNull = (v) => (Number.isFinite(v) ? Number(v) : null)
  const filteredCatalog = sortBy === 'name' || sortBy === 'tokens' || sortBy === 'tier' || sortBy === 'score'
    ? [...filteredCatalogRaw].sort((a, b) => {
        if (sortBy === 'name') return String(a?.name ?? '').localeCompare(String(b?.name ?? ''))
        if (sortBy === 'tokens') {
          const av = numOrNull(a?.tokenCost)
          const bv = numOrNull(b?.tokenCost)
          if (av === null && bv === null) return 0
          if (av === null) return 1
          if (bv === null) return -1
          return av - bv
        }
        if (sortBy === 'tier') {
          const diff = tierRank(a) - tierRank(b)
          if (diff !== 0) return diff
          return (numOrNull(b?.rating?.score) ?? -1) - (numOrNull(a?.rating?.score) ?? -1)
        }
        const av = numOrNull(a?.rating?.score)
        const bv = numOrNull(b?.rating?.score)
        if (av === null && bv === null) return 0
        if (av === null) return 1
        if (bv === null) return -1
        return bv - av
      })
    : filteredCatalogRaw

  const captureSlotFocus = (slot) => {
    const active = doc?.activeElement
    if (!active || !isNodeWithin(active, slot)) return null
    const attrs = [
      'data-dssm-catalog-filter',
      'data-dssm-catalog-tab',
      'data-dssm-catalog-cluster-toggle',
      'data-dssm-catalog-prev-page',
      'data-dssm-catalog-next-page',
      'data-dssm-catalog-reset',
      'data-dssm-catalog-project-clear',
      'data-dssm-catalog-scan',
      'data-dssm-catalog-distill',
    ]
    for (const attr of attrs) {
      const val = active.getAttribute?.(attr)
      if (val !== null && val !== undefined) {
        return {
          selector: `[${attr}="${String(val)}"]`,
          selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
          selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
        }
      }
    }
    return null
  }

  const restoreSlotFocus = (slot, focusInfo) => {
    if (!focusInfo?.selector || typeof slot?.querySelector !== 'function') return
    const target = slot.querySelector(focusInfo.selector)
    if (!target || typeof target.focus !== 'function') return
    try {
      target.focus({ preventScroll: true })
    } catch {
      target.focus()
    }
    if (focusInfo.selectionStart !== null && typeof target.setSelectionRange === 'function') {
      try {
        target.setSelectionRange(focusInfo.selectionStart, focusInfo.selectionEnd ?? focusInfo.selectionStart)
      } catch {
        // non-text input
      }
    }
  }

  /**
   * Cross-project library chips (26+ groups).
   *
   * They live at the TOP of the catalog slot now, not in the drawer footer: a
   * 26-library list pushed the @工作流包 editor below the fold, and the chips are
   * a navigation control, not a footnote. Every chip keeps
   * `data-dssm-lib-filter` + `.dssm-lib-filter-btn` so tests and the in-place
   * active-state sync keep working unchanged.
   */
  const buildLibrarySection = () => {
    const area = doc.createElement('div')
    area.className = 'dssm-catalog-lib-area'
    area.setAttribute('data-dssm-catalog-lib-area', '1')
    // Collapsible chip strip; auto-expands while a library filter is active so
    // the selected chip (synced via syncLibraryFilterState) stays visible.
    const libsExpanded = drawerState.libsExpanded === true || projectFilter !== ''
    const libHeader = doc.createElement('div')
    libHeader.className = 'dssm-catalog-lib-header'
    const libToggle = doc.createElement('button')
    libToggle.type = 'button'
    libToggle.className = 'dssm-catalog-lib-toggle dssm-scope-btn' + (libsExpanded ? ' active' : '')
    libToggle.setAttribute('data-dssm-lib-toggle', '1')
    libToggle.setAttribute('aria-expanded', libsExpanded ? 'true' : 'false')
    libToggle.setAttribute('data-dssm-lib-expanded', libsExpanded ? '1' : '0')
    libToggle.title = '展开 / 收起跨项目库筛选（只读托管 · 0 上下文 Token · 不写入 roots.json）'
    libToggle.textContent = (libsExpanded ? '▾ ' : '▸ ') + '跨项目库（' + libs.length + ' 库' + (projectFilter !== '' ? ' · 当前 ' + projectFilter : '') + '）'
    libToggle.addEventListener?.('click', () => {
      const liveExpanded = String(libToggle.getAttribute?.('aria-expanded') ?? '') === 'true'
      onFilterChange?.({ libsExpanded: !liveExpanded })
    })
    libHeader.appendChild(libToggle)
    area.appendChild(libHeader)
    const libList = doc.createElement('div')
    libList.className = 'dssm-scope-lib-list'
    libList.setAttribute('data-dssm-lib-list', '1')
    libList.setAttribute('data-dssm-lib-collapsed', libsExpanded ? '0' : '1')
    if (!libsExpanded && libList.style) libList.style.display = 'none'
    if (libs.length === 0) {
      const emptyLib = doc.createElement('span')
      emptyLib.style && (emptyLib.style.opacity = '0.7')
      emptyLib.textContent = '当前未配置额外借用库'
      libList.appendChild(emptyLib)
      area.appendChild(libList)
      return area
    }
    const groupedLibs = new Map()
    for (const lib of libs) {
      const grpName = classifyBorrowLibGroup(lib.name)
      const arr = groupedLibs.get(grpName) ?? []
      arr.push(lib)
      groupedLibs.set(grpName, arr)
    }
    for (const [grpName, grpLibs] of groupedLibs) {
      const grpCard = doc.createElement('div')
      grpCard.className = 'dssm-catalog-lib-group'
      const grpTitle = doc.createElement('div')
      grpTitle.style && (grpTitle.style.fontSize = '11px', grpTitle.style.opacity = '0.78')
      const grpTotal = grpLibs.reduce((sum, l) => sum + l.count, 0)
      grpTitle.textContent = grpName + '（' + grpLibs.length + ' 库 / ' + grpTotal + ' 项）'
      grpCard.appendChild(grpTitle)

      const grpRow = doc.createElement('div')
      grpRow.className = 'dssm-scope-lib-list'
      for (const lib of grpLibs) {
        // Every cross-project library badge is a real button: clicking it filters
        // the skill cards below by that library (click again to clear).
        const active = projectFilter === lib.name
        const chip = doc.createElement('button')
        chip.type = 'button'
        chip.className = 'dssm-scope-badge dssm-lib-filter-btn' + (active ? ' active' : '')
        chip.setAttribute('data-scope-kind', 'borrowable')
        chip.setAttribute('data-dssm-lib-filter', lib.name)
        chip.setAttribute('aria-pressed', active ? 'true' : 'false')
        chip.title = (lib.path || (lib.name + '（只读借用库）')) + ' · 点击按该库过滤技能卡片'
        chip.textContent = lib.name + ' (' + lib.count + ')'
        chip.addEventListener?.('click', () => {
          // Read the live selected state from the DOM: the badge outlives the
          // render that created it, so a captured `active` would go stale and
          // the second click would never clear the filter.
          const isActive = String(chip.className ?? '').split(/\s+/).includes('active')
          onFilterChange?.({ projectFilter: isActive ? '' : lib.name })
        })
        grpRow.appendChild(chip)
      }
      grpCard.appendChild(grpRow)
      libList.appendChild(grpCard)
    }
    area.appendChild(libList)
    return area
  }

  const populateCatalogSlot = (slot) => {
    const focusSnapshot = captureSlotFocus(slot)
    const prevSplit = slot.querySelector?.('[data-dssm-catalog-split="1"]') ?? null
    const prevListPane = prevSplit?.querySelector?.('[data-dssm-catalog-list-pane="1"]') ?? null
    const prevDetailPane = prevSplit?.querySelector?.('[data-dssm-catalog-detail-pane="1"]') ?? null
    const prevListScroll = Number(prevListPane?.scrollTop ?? 0)
    const canReuseChrome = hasCatalog
      && prevSplit !== null
      && prevListPane !== null
      && prevDetailPane !== null
      && slot.getAttribute?.('data-dssm-top-sig') === catalogTopSig

    const syncListSelectionState = (targetListPane) => {
      const selId = selectedSkill ? String(selectedSkill.stableSkillId ?? '') : ''
      for (const card of targetListPane?.querySelectorAll?.('[data-dssm-catalog-card]') ?? []) {
        const cid = String(card.getAttribute?.('data-dssm-catalog-card') ?? '')
        const active = selId !== '' && cid === selId
        if (active) card.setAttribute('data-dssm-catalog-card-selected', '1')
        else card.removeAttribute?.('data-dssm-catalog-card-selected')
        const openBtn = card.querySelector?.('[data-dssm-catalog-open]')
        if (openBtn) {
          const nextCls = 'dssm-scope-btn' + (active ? ' active' : '')
          if (openBtn.className !== nextCls) openBtn.className = nextCls
        }
      }
    }

    const fillDetailPane = (targetDetailPane) => {
      while (targetDetailPane.firstChild) targetDetailPane.removeChild(targetDetailPane.firstChild)
      if (selectedSkill) {
        targetDetailPane.appendChild(renderInspectCard(doc, {
          selectedSkill,
          catalog,
          bundles,
          policySkills,
          policyIndex,
          catalogIndex,
          drawerState,
          detailData,
          onSelectInspectTab,
          onSelectPeer,
          onCloseInspect,
          onCatalogFeedback,
          onConvergeCluster,
          onTranslateOne,
          onBorrowSkill,
          onRevokeBorrowSkill,
          onAddToBundle: (skills) => onAddSelectionToBundle?.(
            (Array.isArray(skills) ? skills : [skills]).map((skill) => String(skill?.stableSkillId ?? '')).filter(Boolean),
            Array.isArray(skills) ? skills : [skills],
            String(drawerState.bundleTargetId ?? ''),
          ),
        }))
      } else {
        const emptyDetail = makeTextEl(doc, 'div', 'dssm-catalog-empty-detail', '从左侧列表选择一张技能卡片，这里固定显示「[S/A/B/C] 分数 · 已实测/未实测」、四维工程分、中文速览、同类对比，以及翻译 / 借用 / 加入 @工作流包 操作。')
        emptyDetail.setAttribute('data-dssm-catalog-detail-empty', '1')
        targetDetailPane.appendChild(emptyDetail)
      }
      setAttrIfChanged(targetDetailPane, 'data-dssm-detail-sig', catalogDetailSig)
    }

    if (canReuseChrome) {
      if (prevListPane.getAttribute?.('data-dssm-list-sig') === catalogListSig) {
        syncListSelectionState(prevListPane)
        if (prevDetailPane.getAttribute?.('data-dssm-detail-sig') !== catalogDetailSig) {
          fillDetailPane(prevDetailPane)
        }
        setAttrIfChanged(slot, BRIDGE_SIG_ATTR, catalogSlotSig)
        restoreSlotFocus(slot, focusSnapshot)
        return
      }
      const prevChildren = [...prevListPane.childNodes]
      for (const ch of prevChildren) prevListPane.removeChild(ch)
    } else {
      while (slot.firstChild) slot.removeChild(slot.firstChild)
    }

    if (!hasCatalog) {
      slot.removeAttribute?.('data-dssm-top-sig')
      setAttrIfChanged(slot, BRIDGE_SIG_ATTR, catalogSlotSig)
      return
    }

    const facetTotal = Number.isFinite(catalog.totalCount) ? catalog.totalCount : catalogSkills.length
    const facetFiltered = Number.isFinite(catalog.filteredCount) ? catalog.filteredCount : filteredCatalog.length
    const facetTiers = catalog.facets?.tiers
    const verifiedCount = (facetTiers && Number.isFinite(facetTiers.unverified))
      ? Math.max(0, facetFiltered - facetTiers.unverified)
      : catalogSkills.filter((s) => s?.rating?.usageStatus === 'verified').length
    const tierCountOf = (tier) => {
      if (facetTiers && Number.isFinite(facetTiers[tier])) return Math.max(0, facetTiers[tier])
      return catalogSkills.filter((s) => String(s?.rating?.tier ?? '').toUpperCase() === tier).length
    }

    // ---- user-facing statistics (replaces the four internal module debug chips) ----
    const statsBar = doc.createElement('div')
    statsBar.className = 'dssm-catalog-stats'
    statsBar.setAttribute('data-dssm-catalog-stats', '1')
    const mkStat = (key, text, title) => {
      const el = makeTextEl(doc, 'span', 'dssm-catalog-stat', text)
      el.setAttribute('data-dssm-catalog-stat', key)
      if (title) el.title = title
      return el
    }
    statsBar.appendChild(mkStat('total', '总技能 ' + facetTotal, '评级目录中的技能总数'))
    const unverifiedCount = (facetTiers && Number.isFinite(facetTiers.unverified))
      ? Math.max(0, facetTiers.unverified)
      : catalogSkills.filter((s) => s?.rating?.usageStatus === 'unverified').length
    const mkVerifiedChip = (key, value, text, title) => {
      const active = tierFilter === value
      const chip = doc.createElement('button')
      chip.type = 'button'
      chip.className = 'dssm-catalog-stat dssm-catalog-verified-chip' + (active ? ' active' : '')
      chip.setAttribute('data-dssm-catalog-stat', key)
      chip.setAttribute('data-dssm-catalog-verified-chip', value)
      chip.setAttribute('aria-pressed', active ? 'true' : 'false')
      chip.title = title
      chip.textContent = text
      chip.addEventListener?.('click', () => onFilterChange?.({ tierFilter: active ? '' : value }))
      return chip
    }
    statsBar.appendChild(mkVerifiedChip(
      'verified',
      'verified',
      '已实测 ' + Math.max(0, verifiedCount),
      '只看已通过实测验证的技能（再次点击取消）',
    ))
    statsBar.appendChild(mkVerifiedChip(
      'unverified',
      'unverified',
      '未实测 ' + unverifiedCount,
      '只看未实测的技能（再次点击取消）',
    ))
    for (const tier of ['S', 'A', 'B', 'C']) {
      const active = tierFilter === tier
      const chip = doc.createElement('button')
      chip.type = 'button'
      chip.className = 'dssm-catalog-stat dssm-catalog-tier-chip' + (active ? ' active' : '')
      chip.setAttribute('data-dssm-catalog-stat', 'tier-' + tier)
      chip.setAttribute('data-dssm-catalog-tier-chip', tier)
      chip.setAttribute('aria-pressed', active ? 'true' : 'false')
      chip.title = '只看 ' + tier + ' 级技能（再次点击取消）'
      chip.textContent = tier + ' ' + tierCountOf(tier)
      chip.addEventListener?.('click', () => onFilterChange?.({ tierFilter: active ? '' : tier }))
      statsBar.appendChild(chip)
    }
    slot.appendChild(statsBar)

    // ---- 26+ cross-project libraries: now at the top, right above the toolbar ----
    slot.appendChild(buildLibrarySection())

    const toolbar = doc.createElement('div')
    toolbar.className = 'dssm-catalog-toolbar'

    const tierSelect = doc.createElement('select')
    tierSelect.className = 'dssm-catalog-select'
    tierSelect.setAttribute('data-dssm-catalog-filter', 'tier')
    tierSelect.setAttribute('aria-label', '评级筛选')
    const tierOptions = [
      ['', '全部评级'],
      ['S', 'S 级'],
      ['A', 'A 级'],
      ['B', 'B 级'],
      ['C', 'C 级'],
      ['verified', '已实测'],
      ['unverified', '未实测'],
    ]
    for (const [val, text] of tierOptions) {
      const opt = doc.createElement('option')
      opt.value = val
      opt.textContent = text
      tierSelect.appendChild(opt)
    }
    tierSelect.value = tierFilter
    tierSelect.addEventListener?.('change', () => {
      onFilterChange?.({ tierFilter: tierSelect.value })
    })
    toolbar.appendChild(tierSelect)

    const sortSelect = doc.createElement('select')
    sortSelect.className = 'dssm-catalog-select'
    sortSelect.setAttribute('data-dssm-catalog-sort', '1')
    sortSelect.setAttribute('aria-label', '排序方式')
    const sortOptions = [
      ['score', '按评分'],
      ['tier', '按等级'],
      ['name', '按名称'],
      ['tokens', '按 Token 数'],
    ]
    for (const [val, text] of sortOptions) {
      const opt = doc.createElement('option')
      opt.value = val
      opt.textContent = text
      sortSelect.appendChild(opt)
    }
    sortSelect.value = String(drawerState.sortBy ?? 'score')
    sortSelect.addEventListener?.('change', () => {
      onFilterChange?.({ sortBy: sortSelect.value })
    })
    toolbar.appendChild(sortSelect)

    const catSelect = doc.createElement('select')
    catSelect.className = 'dssm-catalog-select'
    catSelect.setAttribute('data-dssm-catalog-filter', 'category')
    catSelect.setAttribute('aria-label', '能力分类筛选')
    const allCatOpt = doc.createElement('option')
    allCatOpt.value = ''
    allCatOpt.textContent = '全部分类'
    catSelect.appendChild(allCatOpt)
    for (const cat of Array.isArray(catalog.categories) ? catalog.categories : []) {
      if (!cat?.id) continue
      const opt = doc.createElement('option')
      opt.value = cat.id
      opt.textContent = cat.labelZh || cat.id
      catSelect.appendChild(opt)
    }
    catSelect.value = categoryFilter
    catSelect.addEventListener?.('change', () => {
      onFilterChange?.({ categoryFilter: catSelect.value })
    })
    toolbar.appendChild(catSelect)

    const queryInput = doc.createElement('input')
    queryInput.type = 'search'
    queryInput.className = 'dssm-catalog-input dssm-catalog-q dssm-catalog-select'
    queryInput.setAttribute('data-dssm-catalog-filter', 'q')
    queryInput.setAttribute('aria-label', '搜索技能名称、摘要或仓库')
    queryInput.placeholder = '搜索技能/描述/仓库…'
    queryInput.value = queryFilter
    // Debounced live filtering: typing narrows the list without waiting for
    // blur/Enter, while one short quiet period collapses keystrokes into a
    // single filter update.
    let queryDebounceTimer = 0
    const scheduleQueryFilter = () => {
      clearTimeout(queryDebounceTimer)
      queryDebounceTimer = setTimeout(() => {
        onFilterChange?.({ queryFilter: queryInput.value })
      }, 180)
    }
    queryInput.addEventListener?.('input', scheduleQueryFilter)
    queryInput.addEventListener?.('change', () => {
      clearTimeout(queryDebounceTimer)
      onFilterChange?.({ queryFilter: queryInput.value })
    })
    queryInput.addEventListener?.('keydown', (ev) => {
      if (ev?.key === 'Enter') {
        clearTimeout(queryDebounceTimer)
        onFilterChange?.({ queryFilter: queryInput.value })
      }
    })
    toolbar.appendChild(queryInput)

    // 仅看重复簇: filters the LEFT LIST only — the comparison matrix and the
    // 「保留主推，其余退回按需」action live in the right-hand 同类对比 tab.
    const clusterBtn = doc.createElement('button')
    clusterBtn.type = 'button'
    clusterBtn.className = 'dssm-scope-btn' + (clusterAuditOpen ? ' active' : '')
    clusterBtn.setAttribute('data-dssm-catalog-cluster-toggle', '1')
    clusterBtn.setAttribute('aria-pressed', clusterAuditOpen ? 'true' : 'false')
    clusterBtn.title = '只在左侧列表保留重复/相似簇成员；对比矩阵在右侧「同类对比」'
    clusterBtn.textContent = '仅看重复簇'
    clusterBtn.addEventListener?.('click', () => onToggleClusterAudit?.())
    toolbar.appendChild(clusterBtn)

    if (projectFilter !== '') {
      const libHint = doc.createElement('span')
      libHint.className = 'dssm-catalog-lib-hint'
      libHint.setAttribute('data-dssm-catalog-project-hint', '1')
      libHint.appendChild(makeTextEl(doc, 'span', '', '当前库: ' + projectFilter))
      const clearLibBtn = doc.createElement('button')
      clearLibBtn.type = 'button'
      clearLibBtn.className = 'dssm-scope-btn'
      clearLibBtn.setAttribute('data-dssm-catalog-project-clear', '1')
      clearLibBtn.textContent = '清除'
      clearLibBtn.addEventListener?.('click', () => onFilterChange?.({ projectFilter: '' }))
      libHint.appendChild(clearLibBtn)
      toolbar.appendChild(libHint)
    }

    if (hasActiveFilter) {
      const resetBtn = doc.createElement('button')
      resetBtn.type = 'button'
      resetBtn.className = 'dssm-scope-btn'
      resetBtn.setAttribute('data-dssm-catalog-reset', '1')
      resetBtn.textContent = '重置筛选'
      resetBtn.addEventListener?.('click', () => {
        onFilterChange?.({ resetFilters: true })
      })
      toolbar.appendChild(resetBtn)
    }

    const scanBtn = doc.createElement('button')
    scanBtn.type = 'button'
    scanBtn.className = 'dssm-scope-btn primary'
    scanBtn.setAttribute('data-dssm-catalog-scan', '1')
    scanBtn.disabled = drawerState.scanning === true
    scanBtn.textContent = drawerState.scanning === true ? '扫描中…' : '扫描评级'
    scanBtn.addEventListener?.('click', () => onScanCatalog?.())
    toolbar.appendChild(scanBtn)

    // 中文翻译 (was 中文补全): batch Chinese translation through the LLM channel.
    // Separate from 扫描评级 so a long translation never blocks the rating scan.
    const distillBtn = doc.createElement('button')
    distillBtn.type = 'button'
    distillBtn.className = 'dssm-scope-btn'
    distillBtn.setAttribute('data-dssm-catalog-distill', '1')
    distillBtn.disabled = drawerState.distilling === true
    distillBtn.title = '调用 deepseek-v4.1-flash 批量翻译中文速览（无 Key 时回退有界翻译，与扫描评级互不阻塞）'
    distillBtn.textContent = drawerState.distilling === true ? '中文翻译中…' : '中文翻译'
    distillBtn.addEventListener?.('click', () => {
      // Translate only the slice matching the current drawer filters instead of
      // blindly translating the whole catalog.
      const activeFilters = {}
      if (categoryFilter !== '') activeFilters.category = categoryFilter
      if (tierFilter === 'unverified') activeFilters.unverified = true
      else if (tierFilter === 'verified') activeFilters.verified = true
      else if (tierFilter !== '') activeFilters.tier = tierFilter
      if (projectFilter !== '') activeFilters.project = projectFilter
      if (queryFilter !== '') activeFilters.q = queryFilter
      onDistillCatalog?.(activeFilters)
    })
    toolbar.appendChild(distillBtn)

    slot.appendChild(toolbar)

    if (drawerState.statusText) {
      const topStatus = doc.createElement('div')
      topStatus.setAttribute('data-dssm-catalog-top-status', '1')
      topStatus.style && (topStatus.style.fontSize = '12px', topStatus.style.color = drawerState.statusKind === 'err'
        ? 'var(--dsw-alias-state-error-primary,#ef7272)'
        : 'var(--dsw-alias-brand-primary,#4cc9f0)')
      topStatus.textContent = drawerState.statusText
      slot.appendChild(topStatus)
    }

    const selectedIds = (Array.isArray(drawerState.selectedSkillIds) ? drawerState.selectedSkillIds : [])
      .map((id) => String(id ?? '').trim())
      .filter((id) => id !== '')
    const selectedSet = new Set(selectedIds)
    const selectedSkills = selectedIds
      .map((id) => catalogIndex.byId.get(id) ?? drawerState.peerCache?.[id] ?? null)
      .filter((skill) => skill && typeof skill === 'object')

    const cardsPanel = doc.createElement('div')
    cardsPanel.className = 'dssm-catalog-cards-panel'
    cardsPanel.setAttribute('data-dssm-catalog-cards-panel', '1')

    const panelHead = doc.createElement('div')
    panelHead.style && (panelHead.style.display = 'flex', panelHead.style.justifyContent = 'space-between', panelHead.style.alignItems = 'center', panelHead.style.gap = '8px', panelHead.style.flexWrap = 'wrap')
    const panelTitle = doc.createElement('span')
    panelTitle.textContent = catalogSkills.length === 0
      ? '技能评级卡片列表（未生成目录）'
      : (facetTotal > catalogSkills.length
        ? '技能评级卡片列表（当前页 ' + filteredCatalog.length + ' / 命中 ' + facetFiltered + ' · 全库 ' + facetTotal + ' 项）'
        : '技能评级卡片列表（显示 ' + filteredCatalog.length + ' / ' + catalogSkills.length + ' 项）')
    panelHead.appendChild(panelTitle)
    cardsPanel.appendChild(panelHead)

    if (catalogSkills.length === 0) {
      const emptyHint = doc.createElement('div')
      emptyHint.style && (emptyHint.style.opacity = '0.82')
      emptyHint.textContent = '尚未生成本地评级目录（skill-catalog.json）。请点击上方「扫描评级」生成评级、中文速览与同类对比（不修改任何 SKILL.md）。'
      cardsPanel.appendChild(emptyHint)
    } else if (filteredCatalog.length === 0) {
      const zeroHint = doc.createElement('div')
      zeroHint.style && (zeroHint.style.display = 'flex', zeroHint.style.alignItems = 'center', zeroHint.style.gap = '8px', zeroHint.style.opacity = '0.85')
      const zeroText = doc.createElement('span')
      zeroText.textContent = '当前筛选条件命中 0 项（全库共 ' + facetTotal + ' 项已评级）'
      zeroHint.appendChild(zeroText)
      const zeroReset = doc.createElement('button')
      zeroReset.type = 'button'
      zeroReset.className = 'dssm-scope-btn primary'
      zeroReset.textContent = '重置筛选'
      zeroReset.addEventListener?.('click', () => onFilterChange?.({ resetFilters: true }))
      zeroHint.appendChild(zeroReset)
      cardsPanel.appendChild(zeroHint)
    } else {
      const limit = drawerState.cardsExpanded === true ? filteredCatalog.length : 18
      const shown = filteredCatalog.slice(0, limit)
      const grid = doc.createElement('div')
      grid.className = 'dssm-catalog-card-grid'
      for (const entry of shown) {
        const entryId = String(entry.stableSkillId ?? '')
        const isSelected = selectedSet.has(entryId)
        const skCard = doc.createElement('div')
        skCard.className = 'dssm-catalog-skill-card' + (isSelected ? ' selected' : '')
        skCard.setAttribute('data-dssm-catalog-card', entryId || '')
        if (isSelected) skCard.setAttribute('data-dssm-catalog-card-selected', '1')

        const skHead = doc.createElement('div')
        skHead.className = 'dssm-catalog-skill-card-head'
        const titleRow = doc.createElement('span')
        titleRow.style && (titleRow.style.display = 'inline-flex', titleRow.style.alignItems = 'center', titleRow.style.gap = '5px', titleRow.style.minWidth = '0')
        // Multi-select for batch 翻译 / 借用 / 加入 @工作流包. A checkbox (not a
        // button) so the card's first <button> stays 速览/对比 for existing tests.
        const selectBox = doc.createElement('input')
        selectBox.type = 'checkbox'
        selectBox.className = 'dssm-catalog-card-select'
        selectBox.setAttribute('data-dssm-catalog-select', entryId)
        selectBox.setAttribute('aria-label', '选择 /' + String(entry.name ?? entryId))
        selectBox.checked = isSelected
        const toggle = (next) => onToggleSelect?.(entryId, next)
        selectBox.addEventListener?.('change', () => toggle(selectBox.checked === true))
        selectBox.addEventListener?.('click', (ev) => {
          ev.stopPropagation?.()
          // The mini DOM used by the tests does not always flip `checked` before
          // dispatching click, so treat a click as a toggle of the live state.
          toggle(!isSelected)
        })
        titleRow.appendChild(selectBox)
        const badge = formatCatalogRatingBadge(entry)
        if (badge) {
          const bEl = makeTextEl(doc, 'span', 'dssm-catalog-tier', badge.label + (badge.score !== null ? ' ' + badge.score + '分' : ''))
          bEl.setAttribute('data-tier', badge.tier)
          bEl.setAttribute('data-unverified', badge.unverified ? 'true' : 'false')
          bEl.title = badge.title
          titleRow.appendChild(bEl)
          appendVerifiedBadge(doc, titleRow, entry)
        }
        titleRow.appendChild(makeTextEl(doc, 'strong', '', '/' + entry.name))
        skHead.appendChild(titleRow)

        const openBtn = doc.createElement('button')
        openBtn.type = 'button'
        openBtn.className = 'dssm-scope-btn' + (drawerState.selectedSkillId === entry.stableSkillId ? ' active' : '')
        openBtn.setAttribute('data-dssm-catalog-open', entryId || '')
        openBtn.textContent = '速览/对比'
        openBtn.addEventListener?.('click', () => onSelectSkill?.(entry))
        skHead.appendChild(openBtn)
        skCard.appendChild(skHead)

        const metaLine = doc.createElement('div')
        metaLine.style && (metaLine.style.fontSize = '11px', metaLine.style.opacity = '0.72')
        metaLine.textContent = [
          entry.categoryZh,
          resolveCatalogLibraryName(entry) || entry.source,
          Number.isFinite(entry.tokenCost) ? '~' + entry.tokenCost + ' tok' : '',
        ].filter(Boolean).join(' · ')
        skCard.appendChild(metaLine)

        const oneLinerText = String(entry.summaryZh?.corePurpose || entry.summaryZh?.oneLiner || entry.description || '').trim()
        if (oneLinerText) {
          const descEl = doc.createElement('div')
          descEl.style && (descEl.style.fontSize = '11px', descEl.style.opacity = '0.88')
          descEl.textContent = oneLinerText
          skCard.appendChild(descEl)
        }

        grid.appendChild(skCard)
      }
      cardsPanel.appendChild(grid)

      if (filteredCatalog.length > 18) {
        const moreBtn = doc.createElement('button')
        moreBtn.type = 'button'
        moreBtn.className = 'dssm-scope-btn'
        moreBtn.textContent = drawerState.cardsExpanded === true
          ? '收起卡片列表'
          : '展开全部 ' + filteredCatalog.length + ' 项卡片'
        moreBtn.addEventListener?.('click', () => {
          onFilterChange?.({ cardsExpanded: !(drawerState.cardsExpanded === true) })
        })
        cardsPanel.appendChild(moreBtn)
      }
    }

    const serverHasMore = Boolean(catalog.hasMore ?? catalog.paging?.hasMore)
    const showPager = catalogPageOffset > 0 || serverHasMore || facetFiltered > catalogSkills.length
    if (showPager && catalogPageLimit > 0) {
      const pager = doc.createElement('div')
      pager.className = 'dssm-catalog-pager'
      pager.setAttribute('data-dssm-catalog-pager', '1')

      const prevBtn = doc.createElement('button')
      prevBtn.type = 'button'
      prevBtn.className = 'dssm-scope-btn'
      prevBtn.setAttribute('data-dssm-catalog-prev-page', '1')
      prevBtn.disabled = catalogPageOffset <= 0
      prevBtn.textContent = '上一页'
      prevBtn.addEventListener?.('click', () => {
        onFilterChange?.({ pageOffset: Math.max(0, catalogPageOffset - catalogPageLimit) })
      })
      pager.appendChild(prevBtn)

      const pageNum = Math.floor(catalogPageOffset / catalogPageLimit) + 1
      const totalPages = Math.max(1, Math.ceil(Math.max(facetFiltered, catalogSkills.length) / catalogPageLimit))
      const pageLabel = makeTextEl(
        doc,
        'span',
        'dssm-catalog-pager-label',
        '第 ' + pageNum + ' / ' + totalPages + ' 页（当前 ' + catalogSkills.length + ' / 共 ' + facetFiltered + ' 项）',
      )
      pager.appendChild(pageLabel)

      const nextBtn = doc.createElement('button')
      nextBtn.type = 'button'
      nextBtn.className = 'dssm-scope-btn'
      nextBtn.setAttribute('data-dssm-catalog-next-page', '1')
      nextBtn.disabled = !serverHasMore
      nextBtn.textContent = '下一页'
      nextBtn.addEventListener?.('click', () => {
        onFilterChange?.({ pageOffset: catalogPageOffset + catalogPageLimit })
      })
      pager.appendChild(nextBtn)

      cardsPanel.appendChild(pager)
    }

    // ---- 左列表 / 右详情 分栏：卡片再多也不会把页面撑爆 ----
    if (canReuseChrome) {
      // Wait: when listPane needs rebuild (canReuseChrome is true because topSig matched),
      // skip re-creating top-level chrome nodes (`statsBar`, `toolbar`, `libNav`).
    }
    const split = (canReuseChrome && prevSplit) ? prevSplit : doc.createElement('div')
    if (!canReuseChrome) {
      split.className = 'dssm-catalog-split'
      split.setAttribute('data-dssm-catalog-split', '1')
    }

    const listPane = (canReuseChrome && prevListPane) ? prevListPane : doc.createElement('div')
    if (!canReuseChrome) {
      listPane.className = 'dssm-catalog-list-pane'
      listPane.setAttribute('data-dssm-catalog-list-pane', '1')
    }

    {
      const bulk = doc.createElement('div')
      bulk.className = 'dssm-catalog-bulk-bar'
      bulk.setAttribute('data-dssm-catalog-bulk-bar', '1')
      bulk.appendChild(makeTextEl(doc, 'span', 'dssm-catalog-bulk-label', '已选 ' + selectedIds.length + ' 项'))

      const mkBulkBtn = (attr, value, text, title, handler, className) => {
        const btn = doc.createElement('button')
        btn.type = 'button'
        btn.className = className || 'dssm-scope-btn'
        if (value === null) btn.setAttribute(attr, '1')
        else btn.setAttribute(attr, value)
        if (title) btn.title = title
        btn.textContent = text
        btn.addEventListener?.('click', handler)
        return btn
      }

      const visibleIds = filteredCatalog.map((entry) => String(entry.stableSkillId ?? '')).filter(Boolean)
      bulk.appendChild(mkBulkBtn('data-dssm-catalog-select-all', null, '全选本页', '勾选当前页全部技能卡片', () => onSelectAllVisible?.(visibleIds)))
      if (selectedIds.length > 0) {
      bulk.appendChild(mkBulkBtn('data-dssm-catalog-select-clear', null, '取消', '清空多选', () => onClearSelection?.()))
      bulk.appendChild(mkBulkBtn(
        'data-dssm-catalog-translate-selected',
        null,
        '翻译所选 (' + selectedIds.length + ')',
        '只翻译选中的技能卡片（forceDistill，不刷新 GitHub）',
        () => onTranslateSelected?.(selectedIds, selectedSkills),
        'dssm-scope-btn primary',
      ))
      bulk.appendChild(mkBulkBtn(
        'data-dssm-catalog-borrow-selected',
        'turn',
        '本轮借用',
        '为本轮对话借用所选跨项目库技能',
        () => onBorrowSelected?.(selectedIds, selectedSkills, 'turn'),
      ))
      bulk.appendChild(mkBulkBtn(
        'data-dssm-catalog-borrow-selected',
        'session',
        '会话借用',
        '为当前会话借用所选跨项目库技能',
        () => onBorrowSelected?.(selectedIds, selectedSkills, 'session'),
      ))
      bulk.appendChild(mkBulkBtn(
        'data-dssm-catalog-revoke-borrow-selected',
        null,
        '撤销借用',
        '撤销所选技能在当前会话中的借用',
        () => onRevokeBorrowSelected?.(selectedIds, selectedSkills),
        'dssm-scope-btn danger',
      ))

      if (bundles.length > 0) {
        const targetSel = doc.createElement('select')
        targetSel.className = 'dssm-catalog-select'
        targetSel.setAttribute('data-dssm-catalog-bundle-target', '1')
        targetSel.setAttribute('aria-label', '目标 @工作流包')
        const optNew = doc.createElement('option')
        optNew.value = ''
        optNew.textContent = '新建 @工作流包'
        targetSel.appendChild(optNew)
        for (const bundle of bundles) {
          const ids = Array.isArray(bundle?.skills)
            ? bundle.skills
            : (Array.isArray(bundle?.items) ? bundle.items.map((it) => it?.stableSkillId).filter(Boolean) : [])
          const opt = doc.createElement('option')
          opt.value = String(bundle?.id ?? '')
          opt.textContent = (bundle?.label || ('@' + bundle?.id)) + ' (' + ids.length + '/' + MAX_BUNDLE_SKILLS + ')'
          targetSel.appendChild(opt)
        }
        targetSel.value = String(drawerState.bundleTargetId ?? '')
        targetSel.addEventListener?.('change', () => {
          drawerState.bundleTargetId = String(targetSel.value ?? '')
        })
        bulk.appendChild(targetSel)
      }

      bulk.appendChild(mkBulkBtn(
        'data-dssm-catalog-bundle-add-selected',
        null,
        '加入 @工作流包',
        '把所选技能加入目标 @工作流包（每包上限 ' + MAX_BUNDLE_SKILLS + ' 项，未选择目标时一键新建）',
        () => onAddSelectionToBundle?.(selectedIds, selectedSkills, String(drawerState.bundleTargetId ?? '')),
        'dssm-scope-btn primary',
      ))
      }
      listPane.appendChild(bulk)
    }

    listPane.appendChild(cardsPanel)
    setAttrIfChanged(listPane, 'data-dssm-list-sig', catalogListSig)
    if (prevListScroll > 0) listPane.scrollTop = prevListScroll

    const detailPane = (canReuseChrome && prevDetailPane) ? prevDetailPane : doc.createElement('div')
    if (!canReuseChrome) {
      detailPane.className = 'dssm-catalog-detail-pane'
      detailPane.setAttribute('data-dssm-catalog-detail-pane', '1')
    }
    if (!canReuseChrome || detailPane.getAttribute?.('data-dssm-detail-sig') !== catalogDetailSig) {
      fillDetailPane(detailPane)
    }

    if (!canReuseChrome) {
      split.appendChild(listPane)
      split.appendChild(detailPane)
      slot.appendChild(split)
    }

    setAttrIfChanged(slot, 'data-dssm-top-sig', catalogTopSig)
    setAttrIfChanged(slot, BRIDGE_SIG_ATTR, catalogSlotSig)
    restoreSlotFocus(slot, focusSnapshot)
  }
  /**
   * Keep the 27 library badges' selected state in sync with `projectFilter`
   * without rebuilding the drawer body (they live in the body shell, not the
   * catalog slot).
   */
  const syncLibraryFilterState = (hostBody) => {
    if (!hostBody || typeof hostBody.querySelectorAll !== 'function') return
    let badges = []
    try {
      badges = [...(hostBody.querySelectorAll('.dssm-lib-filter-btn') ?? [])]
    } catch {
      badges = []
    }
    for (const badge of badges) {
      const name = String(badge.getAttribute?.('data-dssm-lib-filter') ?? '')
      const active = projectFilter !== '' && name === projectFilter
      const nextClass = 'dssm-scope-badge dssm-lib-filter-btn' + (active ? ' active' : '')
      if (badge.className !== nextClass) badge.className = nextClass
      setAttrIfChanged(badge, 'aria-pressed', active ? 'true' : 'false')
      setAttrIfChanged(badge, 'data-dssm-lib-active', active ? '1' : '0')
    }
  }

  const refreshCatalogSlot = (hostBody) => {
    if (!hostBody) return
    const slot = hostBody.querySelector?.(drawerSel('drawer-catalog-slot'))
    if (!slot) return
    if (slot.getAttribute?.(BRIDGE_SIG_ATTR) !== catalogSlotSig) populateCatalogSlot(slot)
  }

  const syncDrawerStatus = (hostBody) => {
    if (!hostBody) return
    let statusEl = hostBody.querySelector?.(drawerSel('drawer-status'))
    if (String(drawerState.statusText ?? '') === '') {
      statusEl?.remove?.()
      return
    }
    if (!statusEl) {
      statusEl = doc.createElement('div')
      statusEl.setAttribute(BRIDGE_ATTR, 'drawer-status')
      hostBody.appendChild(statusEl)
    }
    setTextIfChanged(statusEl, drawerState.statusText)
    if (statusEl.style) {
      statusEl.style.color = drawerState.statusKind === 'err'
        ? 'var(--dsw-alias-state-error-primary,#ef7272)'
        : 'var(--dsw-alias-brand-primary,#4cc9f0)'
    }
  }

  const syncExternalPanel = (hostBody) => {
    if (!hostBody) return
    let host = hostBody.querySelector?.('[data-dssm-external-panel]') ?? null
    if (!host) {
      host = doc.createElement('div')
      host.className = 'dssm-external-panel'
      host.setAttribute('data-dssm-external-panel', '1')
      hostBody.appendChild(host)
    }
    const open = drawerState.externalTabOpen === true
    const sig = JSON.stringify({
      open,
      results: drawerState.externalResults,
      status: drawerState.externalStatus,
      error: drawerState.externalError,
      unavailable: drawerState.externalUnavailable === true,
      loading: drawerState.externalLoading === true,
      drillLoadingKey: drawerState.externalDrillLoadingKey,
      drillPreview: drawerState.externalDrillPreview,
      drillError: drawerState.externalDrillError,
      installing: drawerState.externalInstalling === true,
      installError: drawerState.externalInstallError,
      ledger: drawerState.externalLedger,
      ledgerLoaded: drawerState.externalLedgerLoaded === true,
      ledgerLoading: drawerState.externalLedgerLoading === true,
      ledgerError: drawerState.externalLedgerError,
      ledgerUnavailable: drawerState.externalLedgerUnavailable === true,
    })
    if (host.getAttribute('data-dssm-external-sig') === sig && host.firstChild) return
    while (host.firstChild) host.removeChild(host.firstChild)
    host.setAttribute('data-dssm-external-sig', sig)

    const toggleBtn = doc.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.className = 'dssm-scope-btn' + (open ? ' active' : '')
    toggleBtn.setAttribute('data-dssm-external-tab', '1')
    toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    toggleBtn.textContent = (open ? '▾ ' : '▸ ') + '外部搜索 / 账本'
    toggleBtn.addEventListener?.('click', () => onToggleExternalTab?.())
    host.appendChild(toggleBtn)
    if (!open) return

    const card = doc.createElement('div')
    card.className = 'dssm-scope-bundle-card'
    card.setAttribute('data-dssm-external-body', '1')
    card.style && (card.style.display = 'flex', card.style.flexDirection = 'column', card.style.gap = '6px')
    host.appendChild(card)

    const searchRow = doc.createElement('div')
    searchRow.style && (searchRow.style.display = 'flex', searchRow.style.gap = '6px', searchRow.style.alignItems = 'center')
    const searchInput = doc.createElement('input')
    searchInput.className = 'dssm-scope-input'
    searchInput.placeholder = '搜索 GitHub 技能（关键词 / owner/repo）'
    searchInput.value = String(drawerState.externalQuery ?? '')
    searchInput.setAttribute('data-dssm-external-search-input', '1')
    searchInput.addEventListener?.('input', () => {
      drawerState.externalQuery = String(searchInput.value ?? '')
    })
    searchInput.addEventListener?.('keydown', (ev) => {
      if (ev?.key === 'Enter') onExternalSearch?.(String(searchInput.value ?? ''))
    })
    const searchBtn = doc.createElement('button')
    searchBtn.type = 'button'
    searchBtn.className = 'dssm-scope-btn primary'
    searchBtn.textContent = drawerState.externalLoading === true ? '搜索中…' : '搜索 GitHub'
    searchBtn.disabled = drawerState.externalLoading === true
    searchBtn.setAttribute('data-dssm-external-search', '1')
    searchBtn.setAttribute('data-dssm-external-search-btn', '1')
    searchBtn.addEventListener?.('click', () => onExternalSearch?.(String(searchInput.value ?? '')))
    searchRow.appendChild(searchInput)
    searchRow.appendChild(searchBtn)
    card.appendChild(searchRow)

    if (drawerState.externalError) {
      const errEl = makeTextEl(doc, 'div', '', String(drawerState.externalError))
      errEl.setAttribute('data-dssm-external-error', '1')
      if (errEl.style) errEl.style.color = 'var(--dsw-alias-state-error-primary,#ef7272)'
      card.appendChild(errEl)
    }
    if (drawerState.externalLoading === true || drawerState.externalStatus) {
      const statusEl = makeTextEl(doc, 'div', '', drawerState.externalLoading === true
        ? '正在搜索 GitHub 技能…'
        : String(drawerState.externalStatus ?? ''))
      statusEl.setAttribute('data-dssm-external-status', '1')
      card.appendChild(statusEl)
    }

    const results = Array.isArray(drawerState.externalResults) ? drawerState.externalResults : []
    if (results.length > 0) {
      const list = doc.createElement('div')
      list.setAttribute('data-dssm-external-results', '1')
      for (const raw of results) {
        const candidate = normalizeExternalCandidate(raw)
        const row = doc.createElement('div')
        row.className = 'dssm-external-result'
        row.setAttribute('data-dssm-external-result', '1')
        row.setAttribute('data-external-repo', candidate.repo)
        row.setAttribute('data-external-path', candidate.path)
        if (row.style) row.style.display = 'flex', row.style.flexWrap = 'wrap', row.style.gap = '6px', row.style.alignItems = 'center'
        const label = [candidate.name || '(未命名技能)', candidate.repo, candidate.path].filter(Boolean).join(' · ')
        row.appendChild(makeTextEl(doc, 'span', '', label))
        if (candidate.description) row.appendChild(makeTextEl(doc, 'span', '', '— ' + candidate.description))
        const previewBtn = doc.createElement('button')
        previewBtn.type = 'button'
        previewBtn.className = 'dssm-scope-btn'
        previewBtn.textContent = drawerState.externalDrillLoadingKey === (candidate.repo + '|' + candidate.path)
          ? '读取中…'
          : '只读预览'
        previewBtn.setAttribute('data-dssm-external-preview', '1')
        previewBtn.setAttribute('data-external-repo', candidate.repo)
        previewBtn.setAttribute('data-external-path', candidate.path)
        previewBtn.addEventListener?.('click', () => onExternalDrill?.({
          repo: candidate.repo,
          path: candidate.path,
          q: String(drawerState.externalQuery ?? ''),
        }))
        row.appendChild(previewBtn)
        list.appendChild(row)
      }
      card.appendChild(list)
    }

    if (drawerState.externalDrillLoadingKey) {
      card.appendChild(makeTextEl(doc, 'div', '', '正在获取只读预览…'))
    } else if (drawerState.externalDrillPreview) {
      const previewEl = doc.createElement('pre')
      previewEl.className = 'dssm-external-preview'
      previewEl.setAttribute('data-dssm-external-preview-box', '1')
      previewEl.textContent = String(drawerState.externalDrillPreview)
      if (previewEl.style) previewEl.style.whiteSpace = 'pre-wrap', previewEl.style.maxHeight = '180px', previewEl.style.overflow = 'auto'
      card.appendChild(previewEl)
    }
    if (drawerState.externalDrillError) {
      const drillErrEl = makeTextEl(doc, 'div', '', String(drawerState.externalDrillError))
      drillErrEl.setAttribute('data-dssm-external-drill-error', '1')
      if (drillErrEl.style) drillErrEl.style.color = 'var(--dsw-alias-state-error-primary,#ef7272)'
      card.appendChild(drillErrEl)
    }

    const installBox = doc.createElement('div')
    installBox.className = 'dssm-external-install'
    installBox.setAttribute('data-dssm-external-install', '1')
    installBox.style && (installBox.style.display = 'flex', installBox.style.flexWrap = 'wrap', installBox.style.gap = '6px', installBox.style.alignItems = 'center')
    const makeInstallInput = (attr, value, placeholder) => {
      const input = doc.createElement('input')
      input.className = 'dssm-scope-input'
      input.placeholder = placeholder
      input.value = String(value ?? '')
      input.setAttribute(attr, '1')
      return input
    }
    const repoInput = makeInstallInput('data-dssm-external-install-repo', drawerState.externalInstallRepo, '仓库 owner/repo')
    const pathInput = makeInstallInput('data-dssm-external-install-path', drawerState.externalInstallPath, '技能路径 skills/foo')
    const pinInput = makeInstallInput('data-dssm-external-install-pin', drawerState.externalInstallPin, '不可变 commit SHA（7–40 位十六进制）')
    const targetInput = makeInstallInput('data-dssm-external-install-target', drawerState.externalInstallTargetDir, 'targetDir（如 managed/skill）')
    repoInput.addEventListener?.('input', () => { drawerState.externalInstallRepo = String(repoInput.value ?? '') })
    pathInput.addEventListener?.('input', () => { drawerState.externalInstallPath = String(pathInput.value ?? '') })
    pinInput.addEventListener?.('input', () => { drawerState.externalInstallPin = String(pinInput.value ?? '') })
    targetInput.addEventListener?.('input', () => { drawerState.externalInstallTargetDir = String(targetInput.value ?? '') })
    const installBtn = doc.createElement('button')
    installBtn.type = 'button'
    installBtn.className = 'dssm-scope-btn primary'
    installBtn.textContent = drawerState.externalInstalling === true ? '安装中…' : '按 SHA 安装'
    installBtn.disabled = drawerState.externalInstalling === true
    installBtn.setAttribute('data-dssm-external-install-btn', '1')
    installBtn.addEventListener?.('click', () => onExternalInstall?.({
      repo: String(repoInput.value ?? ''),
      path: String(pathInput.value ?? ''),
      pin: String(pinInput.value ?? ''),
      targetDir: String(targetInput.value ?? ''),
    }))
    installBox.appendChild(repoInput)
    installBox.appendChild(pathInput)
    installBox.appendChild(pinInput)
    installBox.appendChild(targetInput)
    installBox.appendChild(installBtn)
    card.appendChild(installBox)
    card.appendChild(makeTextEl(doc, 'div', '', '安装需显式确认（confirm: true）并锁定不可变 commit SHA（不会跟随分支移动）。'))
    if (drawerState.externalInstallError) {
      const installErrEl = makeTextEl(doc, 'div', '', String(drawerState.externalInstallError))
      installErrEl.setAttribute('data-dssm-external-install-error', '1')
      if (installErrEl.style) installErrEl.style.color = 'var(--dsw-alias-state-error-primary,#ef7272)'
      card.appendChild(installErrEl)
    }

    const ledgerHead = doc.createElement('div')
    ledgerHead.style && (ledgerHead.style.display = 'flex', ledgerHead.style.justifyContent = 'space-between', ledgerHead.style.alignItems = 'center')
    ledgerHead.appendChild(makeTextEl(doc, 'span', '', '外部安装账本'))
    const ledgerRefreshBtn = doc.createElement('button')
    ledgerRefreshBtn.type = 'button'
    ledgerRefreshBtn.className = 'dssm-scope-btn'
    ledgerRefreshBtn.textContent = drawerState.externalLedgerLoading === true ? '刷新中…' : '刷新账本'
    ledgerRefreshBtn.disabled = drawerState.externalLedgerLoading === true
    ledgerRefreshBtn.setAttribute('data-dssm-external-ledger-refresh', '1')
    ledgerRefreshBtn.addEventListener?.('click', () => onExternalLedgerRefresh?.())
    ledgerHead.appendChild(ledgerRefreshBtn)
    card.appendChild(ledgerHead)
    if (drawerState.externalLedgerError) {
      const ledgerErrEl = makeTextEl(doc, 'div', '', String(drawerState.externalLedgerError))
      ledgerErrEl.setAttribute('data-dssm-external-ledger-error', '1')
      if (ledgerErrEl.style) ledgerErrEl.style.color = 'var(--dsw-alias-state-error-primary,#ef7272)'
      card.appendChild(ledgerErrEl)
    }
    const ledgerList = doc.createElement('div')
    ledgerList.setAttribute('data-dssm-external-ledger', '1')
    const ledger = Array.isArray(drawerState.externalLedger) ? drawerState.externalLedger : []
    if (drawerState.externalLedgerLoading === true) {
      ledgerList.appendChild(makeTextEl(doc, 'div', '', '正在加载外部账本…'))
    } else if (ledger.length > 0) {
      for (const raw of ledger) {
        const item = raw && typeof raw === 'object' ? raw : {}
        const repo = String(item.repo ?? item.repoFullName ?? item.full_name ?? item.ownerRepo ?? '')
        const path = String(item.path ?? item.skillPath ?? item.skill_path ?? '')
        const name = String(item.skillName ?? item.skill_name ?? item.name ?? '')
        const uses = item.uses ?? item.useCount ?? item.usage?.uses ?? 0
        const promoteSuggested = item.promoteSuggested === true || item.promoteSuggested === 'true' || item.promoteSuggested === 1
        const itemEl = doc.createElement('div')
        itemEl.setAttribute('data-dssm-external-ledger-item', '1')
        itemEl.setAttribute('data-external-uses', String(uses))
        itemEl.setAttribute('data-promote-suggested', promoteSuggested ? 'true' : 'false')
        itemEl.appendChild(makeTextEl(doc, 'span', '', [name, repo, path].filter(Boolean).join(' · ') + ' · uses ' + uses))
        if (promoteSuggested) {
          const badge = makeTextEl(doc, 'span', '', '建议转本地')
          badge.className = 'dssm-external-promote-badge'
          badge.setAttribute('data-dssm-external-promote-suggested', '1')
          itemEl.appendChild(badge)
        }
        ledgerList.appendChild(itemEl)
      }
    } else if (drawerState.externalLedgerLoaded === true && drawerState.externalLedgerUnavailable !== true) {
      ledgerList.appendChild(makeTextEl(doc, 'div', '', '暂无外部安装账本记录'))
    }
    if (drawerState.externalLedgerUnavailable === true) {
      ledgerList.appendChild(makeTextEl(doc, 'div', '', '外部账本当前不可用（404），其余功能不受影响'))
    }
    card.appendChild(ledgerList)
  }

  const appendBundleSection = (hostBody) => {
    const bundleHeader = doc.createElement('div')
    bundleHeader.style && (bundleHeader.style.display = 'flex', bundleHeader.style.justifyContent = 'space-between', bundleHeader.style.alignItems = 'center')
    const bundleTitle = makeTextEl(doc, 'span', '', '@工作流包 编排（每包上限 ' + MAX_BUNDLE_SKILLS + ' 个技能，仅存精确 stableSkillId）：')
    const refreshBtn = doc.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'dssm-scope-btn'
    refreshBtn.textContent = '刷新策略'
    refreshBtn.addEventListener?.('click', () => onRefresh?.())
    bundleHeader.appendChild(bundleTitle)
    bundleHeader.appendChild(refreshBtn)
    hostBody.appendChild(bundleHeader)

    const bundleGroups = new Map()
    for (const bundle of bundles) {
      const grpName = classifyBundleGroup(bundle)
      const arr = bundleGroups.get(grpName) ?? []
      arr.push(bundle)
      bundleGroups.set(grpName, arr)
    }

    for (const [grpName, grpBundles] of bundleGroups) {
      if (bundles.length > 2) {
        const grpHead = doc.createElement('div')
        grpHead.style && (grpHead.style.fontSize = '11px', grpHead.style.opacity = '0.78', grpHead.style.marginTop = '2px')
        grpHead.textContent = grpName + '（' + grpBundles.length + ' 个）'
        hostBody.appendChild(grpHead)
      }
      for (const bundle of grpBundles) {
        const card = doc.createElement('div')
        card.className = 'dssm-scope-bundle-card'
        card.appendChild(makeTextEl(doc, 'div', '', (bundle.label || ('@' + bundle.id)) + ' (' + bundle.id + ') · ' + ((bundle.skills || bundle.items || []).length) + '/' + MAX_BUNDLE_SKILLS))

        if (bundle.description) {
          const desc = doc.createElement('div')
          desc.style && (desc.style.opacity = '0.75')
          desc.textContent = bundle.description
          card.appendChild(desc)
        }

        const skillIds = Array.isArray(bundle.skills)
          ? bundle.skills
          : (Array.isArray(bundle.items) ? bundle.items.map((it) => it?.stableSkillId).filter(Boolean) : [])
        if (skillIds.length > 0) {
          const listText = doc.createElement('div')
          listText.style && (listText.style.opacity = '0.85')
          listText.textContent = skillIds.join(', ')
          card.appendChild(listText)
        }

        const rowActions = doc.createElement('div')
        rowActions.style && (rowActions.style.display = 'flex', rowActions.style.gap = '6px')
        const delBtn = doc.createElement('button')
        delBtn.type = 'button'
        delBtn.className = 'dssm-scope-btn danger'
        delBtn.textContent = '删除工作流包'
        delBtn.addEventListener?.('click', () => onDeleteBundle?.(bundle))
        rowActions.appendChild(delBtn)
        card.appendChild(rowActions)
        hostBody.appendChild(card)
      }
    }

    const form = doc.createElement('div')
    form.className = 'dssm-scope-bundle-card'
    const idInput = doc.createElement('input')
    idInput.className = 'dssm-scope-input'
    idInput.placeholder = '工作流包 ID（如 research-pack）'
    const labelInput = doc.createElement('input')
    labelInput.className = 'dssm-scope-input'
    labelInput.placeholder = '显示名称（如 @科研常用）'
    const skillsInput = doc.createElement('input')
    skillsInput.className = 'dssm-scope-input'
    skillsInput.placeholder = '精确 stableSkillId，逗号分隔（最多 ' + MAX_BUNDLE_SKILLS + ' 个，如 research-lib/pubmed, dsh/review）'
    const saveBtn = doc.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'dssm-scope-btn primary'
    saveBtn.textContent = '保存 @工作流包'
    saveBtn.addEventListener?.('click', () => {
      onSaveBundle?.({
        id: idInput.value,
        label: labelInput.value,
        skillsText: skillsInput.value,
      })
    })
    form.appendChild(idInput)
    form.appendChild(labelInput)
    form.appendChild(skillsInput)
    form.appendChild(saveBtn)
    hostBody.appendChild(form)
  }

  const buildDrawerBody = () => {
    const nextBody = doc.createElement('div')
    nextBody.className = 'dssm-scope-drawer-body'
    nextBody.setAttribute(BRIDGE_ATTR, 'drawer-body')

    const catalogSlot = doc.createElement('div')
    catalogSlot.setAttribute(BRIDGE_ATTR, 'drawer-catalog-slot')
    populateCatalogSlot(catalogSlot)
    nextBody.appendChild(catalogSlot)
    syncExternalPanel(nextBody)

    // The 26+ cross-project library chips moved to the TOP of the catalog slot:
    // the drawer footer keeps only the @工作流包 editor so it never sinks below
    // a 26-library wall of chips.
    appendBundleSection(nextBody)
    syncDrawerStatus(nextBody)
    return nextBody
  }

  // The drawer shell is keyed on open / libraries / bundles ONLY. Filters, page
  // switches, inspect cards and compare tabs never reach this signature, so they
  // can never destroy (body.remove()) and rebuild the whole drawer again.
  const bodySig = [
    drawerState.open === true ? '1' : '0',
    libs.map((lib) => lib.name + ':' + lib.count + ':' + lib.path).join(','),
    bundles.map((bundle) => {
      const ids = Array.isArray(bundle?.skills) ? bundle.skills : (Array.isArray(bundle?.items) ? bundle.items : [])
      return String(bundle?.id ?? '') + ':' + String(bundle?.label ?? '') + ':' + String(bundle?.description ?? '') + ':' + ids.join('+')
    }).join(';'),
  ].join('||')

  let body = drawer.querySelector?.(drawerSel('drawer-body')) ?? null
  const bodyMatches = Boolean(body && body.getAttribute?.(BRIDGE_SIG_ATTR) === bodySig)
  const canRebuildBody = !drawerHasUserInput(drawer, doc)

  if (!drawerState.open) {
    if (body && canRebuildBody) {
      body.remove?.()
      body = null
    } else if (body?.style) {
      // Collapsed mid-edit: hide, but keep the typed draft in the DOM.
      body.style.display = 'none'
    }
  } else if (!body || !bodyMatches) {
    if (canRebuildBody) {
      body?.remove?.()
      body = buildDrawerBody()
      drawer.appendChild(body)
      setAttrIfChanged(body, BRIDGE_SIG_ATTR, bodySig)
    } else {
      // Mid-edit: keep the form alive, refresh only the live catalog slot + status.
      if (body?.style) body.style.display = ''
      refreshCatalogSlot(body)
      syncLibraryFilterState(body)
      syncExternalPanel(body)
      syncDrawerStatus(body)
    }
  } else {
    if (body?.style) body.style.display = ''
    refreshCatalogSlot(body)
    syncLibraryFilterState(body)
    syncExternalPanel(body)
    syncDrawerStatus(body)
  }

  return { matchedCount, calibratedTokens: summary.totalTokens }
}

/**
 * Install the resilient MutationObserver bridge on `root` (defaults to `document.body`).
 * Probes `GET /dsh-skill-scope/policy` and gracefully NO-OPs on 404/unavailable.
 * Returns a `dispose()` function that disconnects the observer and cleans up DOM.
 */
export function installSkillsManagerBridge({
  doc = globalThis.document,
  root = globalThis.document?.body,
  MutationObserverImpl = globalThis.MutationObserver,
  confirmFn = globalThis.confirm?.bind(globalThis),
  alertFn = globalThis.alert?.bind(globalThis),
  fetchPolicy = fetchSkillScopePolicy,
  fetchBundles = fetchPolicyBundles,
  fetchCatalog = fetchSkillCatalog,
  fetchCatalogCompare = fetchSkillCatalogCompare,
  fetchCatalogDetail = fetchSkillCatalogDetail,
  submitCatalogFeedback = submitSkillCatalogFeedback,
  scanCatalog = scanSkillCatalog,
  setPolicy = setSkillInvocationPolicy,
  saveBundles = updateSkillBundles,
  onPolicyChanged = () => invalidateSlashSkillCache(),
  // Current chat session, read lazily on every borrow / revoke so the Manager
  // window always acts on the session the composer picker last saw.
  getSessionId,
} = {}) {
  if (!doc || !root || typeof MutationObserverImpl !== 'function') {
    return () => {}
  }

  let disposed = false
  let mutatingDom = false
  let policyCache = null
  let bundlesCache = []
  const pendingNewBundleIds = new Set()
  let bundleSaveSeq = 0
  let latestAppliedBundleSeq = 0
  let catalogCache = null
  let catalogCacheFilterKey = ''
  let catalogGeneration = 0
  let mutationEpoch = 0
  let bundleEpoch = 0
  let probeInFlight = null
  let probeInFlightEpoch = -1
  let probeInFlightFilterKey = ''
  let probeAbortController = null
  // Monotonic probe sequence: every NEW catalog probe claims the next number,
  // and a response may only publish when it still owns the latest number.
  // `probeInFlight` already de-dupes concurrent probes, but the epoch-driven
  // re-probe can have an older request still resolving, and a stale page/filter
  // payload must never overwrite the fresh one.
  let catalogProbeSeq = 0
  // One-shot guard for the v1 -> v2 rating-schema migration (see
  // maybeAutoRescanCatalogSchema). Never reset: a catalog that keeps reporting
  // schema 1 after a failed rescan must not trigger a scan loop.
  let autoSchemaRescanned = false
  let syncTimer = 0
  let observer = null
  let lifecycleObserver = null
  let observedNode = null
  let syncForceProbe = false
  const drawerState = {
    open: false,
    statusText: '',
    statusKind: 'info',
    selectedSkillId: '',
    inspectTab: 'overview',
    tierFilter: '',
    verifiedFilter: '',
    categoryFilter: '',
    queryFilter: '',
    projectFilter: '',
    cardsExpanded: false,
    clusterAuditOpen: false,
    scanning: false,
    distilling: false,
    convergingClusterId: '',
    compareSeq: 0,
    compareData: null,
    detailSeq: 0,
    detailData: null,
    feedbackSeq: 0,
    peerCache: Object.create(null),
    pageOffset: 0,
    pageLimit: 60,
    // Batch cursor for 「中文翻译」: each click translates the next slice and
    // advances this until the server reports nothing left.
    distillCursor: 0,
    // Which filter set the current distillCursor belongs to; changing filters
    // restarts translation from the first matching item.
    lastDistillFilterKey: '',
    // Client-side sort order for the cards list: score | tier | name | tokens.
    sortBy: 'score',
    // Whether the top cross-project library chip strip is expanded.
    libsExpanded: false,
    // Multi-select in the LEFT list (stable ids, never DOM refs) driving the
    // batch 翻译 / 借用 / 加入 @工作流包 bar.
    selectedSkillIds: [],
    // Target @工作流包 for「加入 @工作流包」; '' means 一键新建.
    bundleTargetId: '',
    borrowing: false,
    // stableSkillId -> 'turn' | 'session' (which scope the Manager granted).
    borrowState: Object.create(null),
    // 「外部搜索 / 账本」drawer tab (GitHub funnel + external install ledger).
    externalTabOpen: false,
    externalQuery: '',
    externalResults: [],
    externalStatus: '',
    externalError: '',
    externalUnavailable: false,
    externalLoading: false,
    externalDrillLoadingKey: '',
    externalDrillPreview: '',
    externalDrillError: '',
    externalInstallRepo: '',
    externalInstallPath: '',
    externalInstallPin: '',
    externalInstallTargetDir: '',
    externalInstalling: false,
    externalInstallError: '',
    externalLedger: [],
    externalLedgerLoaded: false,
    externalLedgerLoading: false,
    externalLedgerError: '',
    externalLedgerUnavailable: false,
  }

  const findSection = () => root.querySelector?.('.dssm-section') ?? doc.querySelector?.('.dssm-section') ?? null

  /**
   * Whether `node` is still attached to the observed tree.
   *
   * Test doubles (and older jsdom builds) do not implement `isConnected`, so a
   * missing property must never be read as "still mounted": fall back to a
   * parent walk and treat an unrooted node as disconnected.
   */
  const isNodeConnected = (node) => {
    if (!node) return false
    if (node.isConnected === false) return false
    if (node.isConnected === true) return true
    let current = node
    for (let hops = 0; current && hops < 10000; hops += 1) {
      if (current === root) return true
      current = current.parentNode ?? null
    }
    return false
  }

  /**
   * Discard mutation records produced by our own DOM writes. MutationObserver
   * callbacks are delivered asynchronously, so the `mutatingDom` flag alone is
   * already false by then — takeRecords() is what actually breaks the loop.
   * Both observers are drained: the lifecycle observer watches `root`, which
   * contains the section we decorate.
   */
  const discardOwnRecords = () => {
    for (const activeObserver of [observer, lifecycleObserver]) {
      try {
        activeObserver?.takeRecords?.()
      } catch {
        // non-DOM test doubles may not implement takeRecords
      }
    }
  }

  const runWithGuard = (fn) => {
    mutatingDom = true
    try {
      return fn()
    } finally {
      mutatingDom = false
      discardOwnRecords()
    }
  }

  /**
   * Point the content observer at the live Skills Manager section (or at `root`
   * while the section is absent), never at the whole document: a global subtree
   * observer re-ran the full sync for every chat token, which is the
   * "self-triggering loop" the review flagged.
   *
   * Re-mounts are handled by `lifecycleObserver`, which watches `root` for the
   * section appearing / disappearing / being replaced and calls this again.
   */
  const attachObserver = () => {
    if (!observer || disposed) return
    const target = findSection() ?? root
    if (observedNode === target) return
    try {
      observer.disconnect()
    } catch {
      // ignore
    }
    try {
      observer.observe(target, { childList: true, subtree: true })
      observedNode = target
    } catch {
      // A double that rejects observe() must not wedge the bridge: retry later.
      observedNode = null
    }
  }

  const makeConfirmUnlock = (skillLabel, fallbackPath) => (lockInfo) => {
    if (typeof confirmFn !== 'function') return false
    return confirmFn(
      `/${skillLabel} 的 SKILL.md 包含强制指令触发锁定（disable-model-invocation: true）。\n\n`
      + `是否解锁该文件并切换策略？\n文件：${lockInfo.filePath || fallbackPath || skillLabel}`,
    )
  }

  const getCurrentFilterKey = () => [
    String(drawerState.pageOffset || 0),
    String(drawerState.pageLimit || 60),
    String(drawerState.projectFilter || ''),
    String(drawerState.tierFilter || ''),
    String(drawerState.verifiedFilter || ''),
    String(drawerState.sortBy || 'score'),
    String(drawerState.categoryFilter || ''),
    String(drawerState.queryFilter || ''),
    drawerState.clusterAuditOpen === true ? '1' : '0',
  ].join('\u0000')

  /**
   * Rating-schema migration (v1 -> v2 赛道).
   *
   * A catalog that still reports schema v1 was scored by the legacy kernel
   * (30/30/20/20), so its tiers and dimension bars are stale. On the FIRST
   * probe that carries an EXPLICIT `ratingSchemaVersion === 1` we kick off one
   * silent background rescan, then re-probe once.
   *
   * Deliberately narrow: a missing field (older servers, 404 downgrades and
   * every test double that does not publish it) never costs an extra scan, so
   * existing fetch-count assertions and the silent 404 fallback stay intact.
   */
  const maybeAutoRescanCatalogSchema = () => {
    if (autoSchemaRescanned || disposed) return
    const catalog = catalogCache
    if (!catalog || catalog.ok !== true) return
    if (!Array.isArray(catalog.skills) || catalog.skills.length === 0) return
    const rawVersion = catalog.ratingSchemaVersion
    if (rawVersion === undefined || rawVersion === null) return
    const versionNum = Number(rawVersion)
    if (!Number.isFinite(versionNum)) return
    const missingDomainTrack = catalog.skills.some((s) => (
      s && typeof s === 'object'
      && s.rating && typeof s.rating === 'object'
      && String(s.rating.domainTrack ?? '').trim() === ''
    ))
    if (!(versionNum < 2 || missingDomainTrack)) return
    autoSchemaRescanned = true
    void (async () => {
      try {
        const res = await scanCatalog({ refreshGitHub: false, translate: false, distillLlm: false })
        if (disposed || !res?.ok) return
        catalogGeneration += 1
        mutationEpoch += 1
        await refreshAndRender({ forceProbe: true })
      } catch {
        // Silent by design: a background migration never surfaces an error.
      }
    })()
  }

  const refreshAndRender = async ({ forceProbe = false } = {}) => {
    if (disposed) return
    const section = root.querySelector?.('.dssm-section') ?? doc.querySelector?.('.dssm-section')
    if (!section) return

    const currentFilterKey = getCurrentFilterKey()

    if (forceProbe || policyCache === null) {
      if (
        forceProbe
        && probeInFlight
        && (probeInFlightEpoch !== mutationEpoch || probeInFlightFilterKey !== currentFilterKey)
      ) {
        try {
          probeAbortController?.abort?.()
        } catch {
          // ignore abort errors on custom polyfills
        }
        probeInFlight = null
      }
      if (!probeInFlight) {
        const genAtStart = catalogGeneration
        const epochAtStart = mutationEpoch
        const bundleEpochAtStart = bundleEpoch
        const probeSeq = ++catalogProbeSeq
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        probeInFlightEpoch = epochAtStart
        probeInFlightFilterKey = currentFilterKey
        probeAbortController = controller
        let currentProbe = null
        currentProbe = (async () => {
          const policyRes = await fetchPolicy()
          if (disposed) return null
          if (!policyRes || policyRes.unavailable || !policyRes.ok) {
            return { unavailable: true, probeSeq }
          }
          const catalogFilters = { slim: true, limit: drawerState.pageLimit || 60, offset: drawerState.pageOffset || 0 }
          if (drawerState.projectFilter) catalogFilters.project = drawerState.projectFilter
          if (drawerState.tierFilter === 'verified' || drawerState.verifiedFilter === 'verified') catalogFilters.verified = true
          else if (drawerState.tierFilter === 'unverified') catalogFilters.unverified = true
          else if (drawerState.tierFilter) catalogFilters.tier = drawerState.tierFilter
          catalogFilters.sort = ['score', 'tier', 'name', 'tokens'].includes(drawerState.sortBy)
            ? drawerState.sortBy
            : 'score'
          if (drawerState.categoryFilter) catalogFilters.category = drawerState.categoryFilter
          if (drawerState.queryFilter) catalogFilters.q = drawerState.queryFilter
          // 重复簇体检 is a server-side scope: the drawer must ask the catalog
          // service for the SAME cluster audit the counters are rendered from,
          // otherwise「体检 N 组」and the converged set disagree.
          if (drawerState.clusterAuditOpen) {
            catalogFilters.clusterAudit = true
            catalogFilters.includeClusters = true
          }
          const fetchOpts = controller ? { signal: controller.signal } : undefined
          const [bundlesRes, catalogRes] = await Promise.all([
            fetchBundles().catch(() => ({ ok: false, bundles: [] })),
            fetchCatalog(catalogFilters, fetchOpts).catch(() => ({ ok: false, unavailable: true, skills: [] })),
          ])
          const hasAuthoritativeBundles = Boolean(bundlesRes?.ok && Array.isArray(bundlesRes.bundles))
          const hasPolicyBundles = Array.isArray(policyRes.bundles)
          return {
            unavailable: false,
            genAtStart,
            epochAtStart,
            bundleEpochAtStart,
            probeSeq,
            filterKey: currentFilterKey,
            policy: policyRes,
            // Failed GET /policy/bundles must return null (not []) when policyRes omits
            // bundles, so an error refresh never wipes already-confirmed packs from cache.
            bundles: hasAuthoritativeBundles
              ? bundlesRes.bundles
              : (hasPolicyBundles ? policyRes.bundles : null),
            catalog: catalogRes?.ok ? catalogRes : null,
          }
        })().finally(() => {
          if (probeInFlight === currentProbe) {
            probeInFlight = null
            probeAbortController = null
          }
        })
        probeInFlight = currentProbe
      }
      const probed = await probeInFlight
      if (disposed || !probed) return
      // A newer probe (filter/page change, epoch bump) owns the truth now:
      // publishing this one would flash the previous page back into view.
      if (Number.isFinite(probed.probeSeq) && probed.probeSeq !== catalogProbeSeq) return
      if (probed.unavailable) {
        policyCache = { unavailable: true }
        catalogCache = null
        catalogCacheFilterKey = ''
        drawerState.compareData = null
        runWithGuard(() => cleanupSkillsManagerDom(section))
        return
      }
      policyCache = probed.policy
      if (Array.isArray(probed.bundles) && bundleEpoch === probed.bundleEpochAtStart) {
        bundlesCache = probed.bundles
      }
      if (probed.catalog === null) {
        // Confirmed unavailable/error -> drop any stale catalog enrichment & compare card.
        catalogCache = null
        catalogCacheFilterKey = ''
        drawerState.compareData = null
        drawerState.selectedSkillId = ''
      } else if (catalogGeneration === probed.genAtStart && mutationEpoch === probed.epochAtStart) {
        catalogCache = probed.catalog
        catalogCacheFilterKey = probed.filterKey ?? currentFilterKey
      }
      // First sight of a v1 catalog schedules the one-shot silent rescan.
      maybeAutoRescanCatalogSchema()
    }

    if (!policyCache || policyCache.unavailable || policyCache.ok !== true) {
      runWithGuard(() => cleanupSkillsManagerDom(section))
      return
    }

    const handleToggleInvocation = async (skill, target) => {
      const payload = {
        stableSkillId: skill.stableSkillId,
        name: skill.name,
        target,
        ...(skill.projectName ? { projectName: skill.projectName } : {}),
      }
      const res = await applyInvocationPolicyWithLockConfirm({
        payload,
        setPolicy,
        confirmUnlock: makeConfirmUnlock(skill.name, skill.canonicalPath),
      })
      if (disposed) return
      if (res.cancelled) return
      if (!res.ok) {
        const msg = res.readOnly || res.status === 403
          ? (res.error || '只读技能或借用库不允许修改')
          : (res.error || '切换失败')
        drawerState.statusKind = 'err'
        drawerState.statusText = msg
        if (typeof alertFn === 'function') alertFn(msg)
        return
      }
      mutationEpoch += 1
      drawerState.statusKind = 'info'
      drawerState.statusText = `/${skill.name} 策略已更新`
      onPolicyChanged?.()
      await refreshAndRender({ forceProbe: true })
    }

    const handleToggleExternalTab = () => {
      drawerState.externalTabOpen = drawerState.externalTabOpen !== true
      void refreshAndRender()
      if (drawerState.externalTabOpen && !drawerState.externalLedgerLoaded && !drawerState.externalLedgerLoading) {
        void handleExternalLedgerRefresh()
      }
    }

    const handleExternalSearch = async (draftQuery) => {
      const q = String(draftQuery ?? '').trim()
      drawerState.externalQuery = q
      if (q === '') {
        drawerState.externalError = '请输入 GitHub 技能关键词'
        drawerState.externalStatus = ''
        void refreshAndRender()
        return
      }
      drawerState.externalLoading = true
      drawerState.externalError = ''
      drawerState.externalStatus = '正在搜索 GitHub 技能…'
      void refreshAndRender()
      let res = null
      try {
        res = await searchGitHubSkillsRequest(q)
      } catch {
        res = { ok: false, error: 'GitHub 搜索失败' }
      }
      if (disposed) return
      drawerState.externalLoading = false
      if (!res || res.ok !== true) {
        drawerState.externalResults = []
        drawerState.externalUnavailable = res?.unavailable === true
        drawerState.externalError = res?.unavailable
          ? 'GitHub 外部搜索当前不可用（404）'
          : (res?.error || 'GitHub 搜索失败')
        drawerState.externalStatus = ''
        void refreshAndRender()
        return
      }
      drawerState.externalUnavailable = false
      drawerState.externalResults = extractExternalList(res)
      drawerState.externalStatus = `已找到 ${drawerState.externalResults.length} 项 GitHub 技能`
      void refreshAndRender()
    }

    const handleExternalDrill = async (request) => {
      const repo = String(request?.repo ?? '').trim()
      const path = String(request?.path ?? '').trim()
      const q = String(request?.q ?? drawerState.externalQuery ?? '').trim()
      if (repo === '') {
        drawerState.externalDrillError = '请先选择要预览的 GitHub 技能'
        void refreshAndRender()
        return
      }
      const drillKey = repo + '|' + path
      drawerState.externalDrillLoadingKey = drillKey
      drawerState.externalDrillPreview = ''
      drawerState.externalDrillError = ''
      void refreshAndRender()
      let res = null
      try {
        res = await drillGitHubSkillRequest({ repo, path, q })
      } catch {
        res = { ok: false, error: '读取 GitHub 只读预览失败' }
      }
      if (disposed) return
      drawerState.externalDrillLoadingKey = ''
      if (!res || res.ok !== true) {
        drawerState.externalDrillError = res?.unavailable
          ? 'GitHub 只读预览当前不可用（404）'
          : (res?.error || '读取 GitHub 只读预览失败')
        void refreshAndRender()
        return
      }
      drawerState.externalDrillPreview = describeExternalPreview({ ...res, repo, path })
      drawerState.externalInstallRepo = repo
      drawerState.externalInstallPath = path
      drawerState.externalStatus = '只读预览已加载（尚未安装；请核对不可变 commit SHA）'
      void refreshAndRender()
    }

    const handleExternalLedgerRefresh = async () => {
      if (drawerState.externalLedgerLoading === true) return
      drawerState.externalLedgerLoading = true
      drawerState.externalLedgerError = ''
      void refreshAndRender()
      let res = null
      try {
        res = await fetchExternalLedgerRequest()
      } catch {
        res = { ok: false, error: '加载外部账本失败' }
      }
      if (disposed) return
      drawerState.externalLedgerLoading = false
      drawerState.externalLedgerLoaded = true
      if (!res || res.ok !== true) {
        drawerState.externalLedger = []
        drawerState.externalLedgerUnavailable = res?.unavailable === true
        drawerState.externalLedgerError = res?.unavailable
          ? '外部账本当前不可用（404）'
          : (res?.error || '加载外部账本失败')
        void refreshAndRender()
        return
      }
      drawerState.externalLedgerUnavailable = false
      drawerState.externalLedger = extractExternalList(res)
      void refreshAndRender()
    }

    const handleExternalInstall = async (draft) => {
      const repo = String(draft?.repo ?? '').trim()
      const path = String(draft?.path ?? '').trim()
      const pin = String(draft?.pin ?? '').trim()
      const targetDir = String(draft?.targetDir ?? '').trim()
      drawerState.externalInstallRepo = repo
      drawerState.externalInstallPath = path
      drawerState.externalInstallPin = pin
      drawerState.externalInstallTargetDir = targetDir
      if (repo === '' || path === '') {
        drawerState.externalInstallError = '请填写仓库 owner/repo 和技能路径 path'
        void refreshAndRender()
        return
      }
      if (!/^[0-9a-f]{7,40}$/i.test(pin)) {
        drawerState.externalInstallError = 'pin 必须是 7–40 位十六进制不可变 commit SHA'
        void refreshAndRender()
        return
      }
      const cleanTarget = targetDir !== ''
        ? targetDir
        : 'managed/' + (path.split('/').filter(Boolean).pop() || 'skill').replace(/[^A-Za-z0-9._-]/g, '-')
      drawerState.externalInstalling = true
      drawerState.externalInstallError = ''
      drawerState.externalStatus = `正在安装 ${repo}${path ? '/' + path : ''} @ ${pin.slice(0, 12)}…`
      void refreshAndRender()
      let res = null
      try {
        res = await installOneGitHubSkillRequest({
          repo,
          path,
          confirm: true,
          pin,
          targetDir: cleanTarget,
        })
      } catch {
        res = { ok: false, error: 'GitHub 技能安装失败' }
      }
      if (disposed) return
      drawerState.externalInstalling = false
      if (!res || res.ok !== true) {
        drawerState.externalInstallError = res?.unavailable
          ? 'GitHub 技能安装接口当前不可用（404）'
          : (res?.error || 'GitHub 技能安装失败')
        drawerState.statusKind = 'err'
        drawerState.statusText = drawerState.externalInstallError
        void refreshAndRender()
        return
      }
      drawerState.externalStatus = `已安装 ${repo}/${path} @ ${pin.slice(0, 12)}`
      drawerState.externalDrillPreview = ''
      drawerState.statusKind = 'info'
      drawerState.statusText = '已安装 GitHub 技能，正在刷新目录…'
      let ledgerRes = null
      try {
        ledgerRes = await fetchExternalLedgerRequest()
      } catch {
        ledgerRes = null
      }
      if (disposed) return
      if (ledgerRes && ledgerRes.ok === true) {
        drawerState.externalLedger = extractExternalList(ledgerRes)
        drawerState.externalLedgerLoaded = true
        drawerState.externalLedgerUnavailable = false
        drawerState.externalLedgerError = ''
      }
      await refreshAndRender({ forceProbe: true })
    }

    const mergeConfirmedBundleUpsert = (res, submittedBundle, callSeq) => {
      const preferIncoming = callSeq >= latestAppliedBundleSeq
      if (preferIncoming) latestAppliedBundleSeq = callSeq
      if (Array.isArray(res?.bundles)) {
        const incoming = new Map()
        for (const bundle of res.bundles) {
          const id = String(bundle?.id ?? '').trim()
          if (id !== '') incoming.set(id, bundle)
        }
        const merged = new Map()
        for (const bundle of bundlesCache) {
          const id = String(bundle?.id ?? '').trim()
          if (id === '') continue
          merged.set(id, preferIncoming && incoming.has(id) ? incoming.get(id) : bundle)
        }
        for (const [id, bundle] of incoming) {
          if (!merged.has(id)) merged.set(id, bundle)
        }
        bundlesCache = [...merged.values()]
      }
      const appliedBundleId = String(submittedBundle?.id ?? '')
      if (appliedBundleId !== '') {
        let appliedInPlace = false
        bundlesCache = bundlesCache.map((bundle) => {
          if (String(bundle?.id ?? '') !== appliedBundleId) return bundle
          appliedInPlace = true
          return { ...bundle, ...submittedBundle }
        })
        if (!appliedInPlace) bundlesCache = [...bundlesCache, submittedBundle]
      }
    }

    const handleSaveBundle = async (draft) => {
      const validated = validateBundleDraft(draft)
      if (!validated.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = validated.error
        await refreshAndRender()
        return
      }
      const callSeq = ++bundleSaveSeq
      const res = await saveBundles({ op: 'upsert', bundle: validated.bundle })
      if (disposed) return
      if (!res.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res.error || '保存工作流包失败'
        await refreshAndRender()
        return
      }
      mergeConfirmedBundleUpsert(res, validated.bundle, callSeq)
      bundleEpoch += 1
      mutationEpoch += 1
      drawerState.statusKind = 'info'
      drawerState.statusText = `已保存 ${validated.bundle.label}`
      onPolicyChanged?.()
      await refreshAndRender({ forceProbe: true })
    }

    const mergeConfirmedBundleDelete = (res, deletedId, callSeq) => {
      const targetId = String(deletedId ?? '').trim()
      if (callSeq >= latestAppliedBundleSeq) {
        latestAppliedBundleSeq = callSeq
        if (Array.isArray(res?.bundles)) {
          const incoming = new Map()
          for (const bundle of res.bundles) {
            const id = String(bundle?.id ?? '').trim()
            if (id !== '' && id !== targetId) incoming.set(id, bundle)
          }
          bundlesCache = [...incoming.values()]
          return
        }
      }
      // Late delete response (older than an already-applied create/upsert) must NOT replace
      // the whole cache with its stale snapshot; drop only the deleted id.
      if (targetId !== '') {
        bundlesCache = bundlesCache.filter((b) => String(b?.id ?? '').trim() !== targetId)
      }
    }

    const handleDeleteBundle = async (bundle) => {
      const deletedId = String(bundle?.id ?? '').trim()
      const callSeq = ++bundleSaveSeq
      const res = await saveBundles({ op: 'delete', bundle: { id: deletedId } })
      if (disposed) return
      if (!res.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res.error || '删除工作流包失败'
        await refreshAndRender()
        return
      }
      mergeConfirmedBundleDelete(res, deletedId, callSeq)
      bundleEpoch += 1
      mutationEpoch += 1
      drawerState.statusKind = 'info'
      drawerState.statusText = `已删除工作流包 ${deletedId}`
      onPolicyChanged?.()
      await refreshAndRender({ forceProbe: true })
    }

    /**
     * Load the横向对比 payload. `id` is always sent so a skill without any
     * duplicate cluster still gets a peer list from `/catalog/compare?id=...`.
     *
     * `clusterId` is deliberately NOT sent any more: the drawer compares against
     * the skill the user actually opened. Passing a cluster made the backend
     * rebase the whole matrix on the cluster's 主推 entry, so a non-recommended
     * skill silently got compared as if it were somebody else.
     */
    const loadClusterCompare = async (skillId) => {
      if (!skillId) {
        drawerState.compareData = null
        return
      }
      const seq = ++drawerState.compareSeq
      const params = { id: skillId }
      const res = await fetchCatalogCompare(params).catch(() => ({ ok: false }))
      if (disposed) return
      if (
        res?.ok
        && drawerState.compareSeq === seq
        && drawerState.selectedSkillId === skillId
        && drawerState.inspectTab === 'compare'
      ) {
        drawerState.compareData = { ...res, _forSkillId: skillId, _forClusterId: '' }
        await refreshAndRender()
      }
    }

    /** Detail record (Chinese card + four-dimension score + similarPeers). */
    const loadSkillDetail = async (skillId) => {
      if (!skillId || typeof fetchCatalogDetail !== 'function') return
      const seq = ++drawerState.detailSeq
      const res = await fetchCatalogDetail({ id: skillId }).catch(() => ({ ok: false }))
      if (disposed) return
      if (!res?.ok || drawerState.detailSeq !== seq || drawerState.selectedSkillId !== skillId) return
      drawerState.detailData = { ...res, id: String(res.id ?? res.stableSkillId ?? skillId) }
      await refreshAndRender()
    }

    const handleSelectSkill = async (skill, tab = 'overview') => {
      const skillId = String(skill?.stableSkillId ?? '')
      drawerState.selectedSkillId = skillId
      if (skillId && skill && typeof skill === 'object') {
        // Peers coming from `similarPeers` may live outside the slim catalog page.
        drawerState.peerCache[skillId] = skill
      }
      drawerState.open = true
      drawerState.inspectTab = tab
      drawerState.compareSeq += 1
      drawerState.detailSeq += 1
      drawerState.compareData = null
      drawerState.detailData = null
      await refreshAndRender()
      void loadSkillDetail(skillId)
      if (tab === 'compare' && skillId) {
        void loadClusterCompare(skillId)
      }
    }

    const handleSelectInspectTab = async (tab, skill) => {
      const skillId = String(skill?.stableSkillId ?? drawerState.selectedSkillId ?? '')
      drawerState.inspectTab = tab
      const alreadyLoaded = drawerState.compareData && drawerState.compareData._forSkillId === skillId
      if (!alreadyLoaded) {
        drawerState.compareSeq += 1
        drawerState.compareData = null
      }
      await refreshAndRender()
      if (tab === 'compare' && skillId && !alreadyLoaded) {
        void loadClusterCompare(skillId)
      }
    }

    const handleCatalogFeedback = async (skill, action) => {
      const hadProbeInFlight = Boolean(probeInFlight)
      catalogGeneration += 1
      mutationEpoch += 1
      drawerState.feedbackSeq = (drawerState.feedbackSeq ?? 0) + 1
      const res = await submitCatalogFeedback({
        stableSkillId: skill.stableSkillId,
        action,
      })
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '提交反馈失败'
        const needsReprobeOnErr = hadProbeInFlight
          || Boolean(probeInFlight)
          || (catalogCache !== null && catalogCacheFilterKey !== getCurrentFilterKey())
        await refreshAndRender({ forceProbe: needsReprobeOnErr })
        return
      }
      catalogGeneration += 1
      mutationEpoch += 1
      // One merge, three caches: the catalog page, the peer cache that feeds the
      // matrix, and the open detail payload. Updating only `catalogCache` left a
      // just-voted card showing the OLD rating until the next full re-probe.
      const mergeFeedback = (entry) => {
        if (!entry || typeof entry !== 'object') return entry
        if (String(entry.stableSkillId ?? '') !== String(skill.stableSkillId ?? '')) return entry
        return {
          ...entry,
          ...(res.userFeedback ? { userFeedback: res.userFeedback } : {}),
          ...(res.rating ? { rating: res.rating } : {}),
          ...(res.summaryZh ? { summaryZh: res.summaryZh } : {}),
        }
      }
      const targetId = String(skill.stableSkillId ?? '')
      if (drawerState.peerCache && drawerState.peerCache[targetId]) {
        drawerState.peerCache[targetId] = mergeFeedback(drawerState.peerCache[targetId])
      }
      // Only invalidate an in-flight detail fetch for THIS card — late feedback for
      // card A must never cancel an in-flight detail GET for card B.
      if (drawerState.selectedSkillId === targetId) {
        drawerState.detailSeq = (drawerState.detailSeq ?? 0) + 1
      }
      if (drawerState.detailData && typeof drawerState.detailData === 'object') {
        const detailId = String(drawerState.detailData.id ?? drawerState.detailData.stableSkillId ?? '')
        const sameDetailCluster = Boolean(
          res.cluster?.clusterId
          && (drawerState.detailData.cluster?.clusterId === res.cluster.clusterId || detailId === targetId)
        )
        if (detailId === targetId) {
          const nextDetailSkill = drawerState.detailData.skill
            ? mergeFeedback(drawerState.detailData.skill)
            : null
          const nextSimilarPeers = Array.isArray(drawerState.detailData.similarPeers)
            ? drawerState.detailData.similarPeers.map((p) => mergeFeedback(p))
            : drawerState.detailData.similarPeers
          const merged = mergeFeedback(drawerState.detailData)
          drawerState.detailData = {
            ...merged,
            ...(nextDetailSkill ? { skill: nextDetailSkill } : {}),
            ...(nextSimilarPeers !== undefined ? { similarPeers: nextSimilarPeers } : {}),
            ...(sameDetailCluster ? { cluster: res.cluster } : {}),
            id: drawerState.detailData.id ?? detailId,
          }
        } else if (Array.isArray(drawerState.detailData.similarPeers) || sameDetailCluster) {
          drawerState.detailData = {
            ...drawerState.detailData,
            ...(Array.isArray(drawerState.detailData.similarPeers)
              ? { similarPeers: drawerState.detailData.similarPeers.map((p) => mergeFeedback(p)) }
              : {}),
            ...(sameDetailCluster ? { cluster: res.cluster } : {}),
          }
        }
      }
      if (drawerState.compareData && typeof drawerState.compareData === 'object' && res.cluster?.clusterId) {
        const cmpSkillId = String(drawerState.compareData._forSkillId ?? '')
        if (drawerState.compareData.cluster?.clusterId === res.cluster.clusterId || cmpSkillId === targetId) {
          drawerState.compareData = { ...drawerState.compareData, cluster: res.cluster }
        }
      }
      if (catalogCache && Array.isArray(catalogCache.skills)) {
        const nextClusters = res.cluster?.clusterId
          ? { ...(catalogCache.clusters ?? {}), [res.cluster.clusterId]: res.cluster }
          : catalogCache.clusters
        catalogCache = {
          ...catalogCache,
          clusters: nextClusters,
          skills: catalogCache.skills.map((entry) => mergeFeedback(entry)),
        }
      }
      drawerState.statusKind = 'info'
      drawerState.statusText = `已记录对 /${skill.name} 的评价`
      const needsDetailReFetch = drawerState.selectedSkillId === targetId
        && (!drawerState.detailData || drawerState.detailData.id !== targetId)
      const needsReprobe = hadProbeInFlight
        || Boolean(probeInFlight)
        || (catalogCache !== null && catalogCacheFilterKey !== getCurrentFilterKey())
      await refreshAndRender({ forceProbe: needsReprobe })
      if (needsDetailReFetch) {
        void loadSkillDetail(skill.stableSkillId)
      }
    }

    const handleConvergeCluster = async (cluster) => {
      const clusterKey = String(cluster?.clusterId || '1')
      if (drawerState.convergingClusterId) return
      const members = Array.isArray(cluster?.members) ? cluster.members : []
      const leaderId = String(cluster?.recommendedId ?? '')
      const others = members.filter((m) => m?.stableSkillId && m.stableSkillId !== leaderId)
      if (others.length === 0) {
        drawerState.statusKind = 'info'
        drawerState.statusText = '该簇没有需要退回按需的其余技能'
        await refreshAndRender()
        return
      }

      drawerState.convergingClusterId = clusterKey
      drawerState.statusKind = 'info'
      drawerState.statusText = `正在将 ${others.length} 项非主推技能收敛至按需模式…`
      await refreshAndRender()

      let updated = 0
      let cancelled = 0
      let failed = 0
      let lastErr = ''
      try {
        for (const member of others) {
          const scopeInfo = resolveClusterMemberScope(member, policyCache?.skills, catalogCache?.skills)
          const res = await applyInvocationPolicyWithLockConfirm({
            payload: {
              stableSkillId: member.stableSkillId,
              name: member.name,
              target: 'on-demand',
              ...(scopeInfo.projectName ? { projectName: scopeInfo.projectName } : {}),
            },
            setPolicy,
            confirmUnlock: makeConfirmUnlock(member.name || member.stableSkillId, ''),
          })
          if (disposed) return
          if (res.ok) updated += 1
          else if (res.cancelled) cancelled += 1
          else {
            failed += 1
            lastErr = res.error || lastErr
          }
        }
        if (updated > 0) {
          mutationEpoch += 1
          onPolicyChanged?.()
        }
        if (failed > 0 && updated === 0) {
          drawerState.statusKind = 'err'
          drawerState.statusText = lastErr || '退回按需失败'
        } else {
          drawerState.statusKind = 'info'
          const detail = [
            `已保留主推 ${leaderId || '-'}`,
            `退回按需 ${updated} 项`,
            cancelled > 0 ? `取消 ${cancelled} 项` : '',
            failed > 0 ? `失败 ${failed} 项` : '',
          ].filter(Boolean).join('，')
          drawerState.statusText = detail
        }
      } finally {
        drawerState.convergingClusterId = ''
      }
      await refreshAndRender({ forceProbe: updated > 0 })
    }

    const refreshOpenInspectAfterScan = () => {
      const openId = String(drawerState.selectedSkillId ?? '').trim()
      if (!openId) return
      drawerState.detailSeq += 1
      drawerState.compareSeq += 1
      drawerState.detailData = null
      drawerState.compareData = null
      if (drawerState.peerCache && drawerState.peerCache[openId]) {
        delete drawerState.peerCache[openId]
      }
      return openId
    }

    const handleScanCatalog = async () => {
      if (drawerState.scanning) return
      drawerState.scanning = true
      drawerState.statusKind = 'info'
      drawerState.statusText = '正在扫描技能并更新评级…'
      let res
      try {
        await refreshAndRender()
        res = await scanCatalog({ translate: false, refreshGitHub: true, distillLlm: false })
      } catch (err) {
        res = { ok: false, error: String(err?.message ?? err ?? '扫描评级失败') }
      } finally {
        drawerState.scanning = false
      }
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '扫描评级失败'
        await refreshAndRender()
        return
      }
      catalogGeneration += 1
      mutationEpoch += 1
      const openId = refreshOpenInspectAfterScan()
      drawerState.statusKind = 'info'
      drawerState.statusText = '扫描完成：共 ' + (res.scannedCount ?? 0) + ' 项（更新 ' + (res.updatedCount ?? 0) + ' 项，重复簇 ' + (res.clusterCount ?? 0) + ' 个）'
      await refreshAndRender({ forceProbe: true })
      if (openId && drawerState.selectedSkillId === openId) {
        void loadSkillDetail(openId)
        if (drawerState.inspectTab === 'compare') void loadClusterCompare(openId)
      }
    }

    /**
     * 中文翻译: batch Chinese translation via the LLM channel. Deliberately a
     * separate action from 扫描评级 — a slow translation must not block the
     * quick rating scan, and it never refreshes GitHub.
     */
    const handleDistillCatalog = async (filters = {}) => {
      if (drawerState.distilling) return
      drawerState.distilling = true
      // Batched by DESIGN: a 600-entry catalog cannot be translated in one HTTP
      // call without hitting the proxy timeout, so each click drains the next
      // slice (24 items, 4 per LLM round-trip) and we keep the cursor until the
      // server says nothing is left.
      const batchSize = 24
      const activeFilters = {}
      if (typeof filters?.category === 'string' && filters.category !== '') activeFilters.category = filters.category
      if (typeof filters?.tier === 'string' && filters.tier !== '') activeFilters.tier = filters.tier
      if (typeof filters?.project === 'string' && filters.project !== '') activeFilters.project = filters.project
      if (typeof filters?.q === 'string' && filters.q !== '') activeFilters.q = filters.q
      if (filters?.unverified === true) activeFilters.unverified = true
      if (filters?.verified === true) activeFilters.verified = true
      const filterKey = JSON.stringify(activeFilters)
      if (filterKey !== String(drawerState.lastDistillFilterKey ?? '')) {
        drawerState.distillCursor = 0
        drawerState.lastDistillFilterKey = filterKey
      }
      const cursor = Number.isFinite(Number(drawerState.distillCursor))
        ? Math.max(0, Math.floor(Number(drawerState.distillCursor)))
        : 0
      drawerState.statusKind = 'info'
      drawerState.statusText = cursor > 0
        ? '正在批量翻译中文速览（从第 ' + (cursor + 1) + ' 项继续，本批最多 ' + batchSize + ' 项）…'
        : '正在批量翻译中文速览（deepseek-v4.1-flash，本批最多 ' + batchSize + ' 项）…'
      let res
      try {
        await refreshAndRender()
        res = await scanCatalog({
          distillLlm: true,
          translate: true,
          refreshGitHub: false,
          maxDistill: batchSize,
          distillBatchSize: 4,
          distillCursor: cursor,
          ...activeFilters,
        })
      } catch (err) {
        res = { ok: false, error: String(err?.message ?? err ?? '中文翻译失败') }
      } finally {
        drawerState.distilling = false
      }
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '中文翻译失败'
        await refreshAndRender()
        return
      }
      catalogGeneration += 1
      mutationEpoch += 1
      const openId = refreshOpenInspectAfterScan()
      const distill = res.distill && typeof res.distill === 'object' ? res.distill : {}
      const distilledNum = Number(distill.distilledCount ?? res.distilledCount ?? res.updatedCount ?? 0)
      const legacyTranslated = Number(res.legacyTranslatedCount ?? distill.legacyTranslatedCount ?? 0)
      const failedNum = Number(distill.failedCount ?? (Array.isArray(distill.errors) ? distill.errors.length : 0))
      const remainingRaw = distill.remaining ?? distill.remainingCount ?? distill.pendingCount ?? distill.pending
      const remaining = Number.isFinite(Number(remainingRaw)) ? Math.max(0, Math.floor(Number(remainingRaw))) : null
      const nextCursorRaw = distill.nextCursor ?? distill.cursor
      const nextCursor = Number.isFinite(Number(nextCursorRaw))
        ? Math.max(0, Math.floor(Number(nextCursorRaw)))
        : cursor + Math.max(1, Number.isFinite(distilledNum) ? distilledNum : 1)
      const firstError = Array.isArray(distill.errors) && distill.errors.length > 0
        ? String(distill.errors[0]?.error ?? distill.errors[0]?.message ?? distill.errors[0] ?? '').trim()
        : String(distill.error ?? '').trim()
      const skippedNum = distill.skipped
      const distillReason = String(distill.reason ?? '').trim()
      let text
      let isErr = failedNum > 0 && distilledNum === 0
      if (distillReason === 'missing-api-key') {
        if (legacyTranslated > 0) {
          isErr = false
          text = '未检测到 OPENCODE_GO_API_KEY，已回退本地翻译 ' + legacyTranslated + ' 项'
            + (remaining ? '（待翻译 ' + remaining + ' 项）' : '')
        } else {
          isErr = true
          text = '未检测到 OPENCODE_GO_API_KEY，无法调用大模型中文翻译' + (remaining ? '（待翻译 ' + remaining + ' 项）' : '')
        }
      } else if (distillReason === 'llm-distill-unavailable') {
        isErr = true
        text = '中文翻译模块不可用' + (remaining ? '（待翻译 ' + remaining + ' 项）' : '')
      } else if (remaining !== null && remaining > 0) {
        drawerState.distillCursor = nextCursor
        text = '已翻译 ' + (Number.isFinite(distilledNum) ? distilledNum : 0) + ' 项，剩余 ' + remaining + ' 项（可再点继续翻译）'
      } else {
        // Nothing left (or the server did not report a remaining count): the next
        // click starts a fresh full pass instead of resuming a dead cursor.
        drawerState.distillCursor = 0
        text = '中文翻译完成：已翻译 ' + (Number.isFinite(distilledNum) ? distilledNum : 0) + ' 项'
      }
      if (Number.isFinite(failedNum) && failedNum > 0) text += '，失败 ' + failedNum + ' 项'
      if (skippedNum && distillReason !== 'missing-api-key' && distillReason !== 'llm-distill-unavailable') {
        text += '（跳过 ' + skippedNum + '）'
      }
      if (firstError !== '') text += '：' + firstError
      drawerState.statusKind = isErr ? 'err' : 'info'
      drawerState.statusText = text
      await refreshAndRender({ forceProbe: true })
      if (openId && drawerState.selectedSkillId === openId) {
        void loadSkillDetail(openId)
        if (drawerState.inspectTab === 'compare') void loadClusterCompare(openId)
      }
    }

    /** Live chat session id, read lazily (Manager window has no React context). */
    const readSessionId = () => {
      let raw
      try {
        raw = typeof getSessionId === 'function' ? getSessionId() : undefined
      } catch {
        raw = undefined
      }
      if (raw === undefined || raw === null) return ''
      return String(raw).trim()
    }

    const missingSessionHint = '未识别到当前会话（缺少会话 ID）：请先在对话中打开技能选择器，再回来借用'

    const handleToggleSelect = (skillId, checked) => {
      const id = String(skillId ?? '').trim()
      if (id === '') return
      const next = new Set(Array.isArray(drawerState.selectedSkillIds) ? drawerState.selectedSkillIds : [])
      if (checked) next.add(id)
      else next.delete(id)
      drawerState.selectedSkillIds = [...next]
      void refreshAndRender()
    }

    const handleSelectAllVisible = (ids) => {
      const next = new Set(Array.isArray(drawerState.selectedSkillIds) ? drawerState.selectedSkillIds : [])
      for (const id of Array.isArray(ids) ? ids : []) {
        const text = String(id ?? '').trim()
        if (text !== '') next.add(text)
      }
      drawerState.selectedSkillIds = [...next]
      void refreshAndRender()
    }

    const handleClearSelection = () => {
      drawerState.selectedSkillIds = []
      void refreshAndRender()
    }

    /**
     * 借用 (Manager -> 小闪电 ⚡): grant the exact cross-project skill ids for
     * the current turn or the whole session. The ⚡ panel reads the same grant
     * table, so a skill borrowed here is immediately usable in `/`.
     */
    const handleBorrowSkills = async (skillIds, scope = 'turn') => {
      const ids = [...new Set((Array.isArray(skillIds) ? skillIds : [skillIds])
        .map((id) => String(id ?? '').trim())
        .filter((id) => id !== ''))]
      if (ids.length === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '请先勾选要借用的跨项目库技能'
        await refreshAndRender()
        return
      }
      const sessionId = readSessionId()
      if (sessionId === '') {
        drawerState.statusKind = 'err'
        drawerState.statusText = missingSessionHint
        await refreshAndRender()
        return
      }
      if (drawerState.borrowing) return
      // `grantBorrowableSkill` resolves the exact target from a candidate list, so
      // hand it one unambiguous candidate per id (enriched from the catalog page
      // when we hold it) instead of a bare id.
      const knownSkills = Array.isArray(catalogCache?.skills) ? catalogCache.skills : []
      const borrowItems = ids.map((id) => {
        const known = knownSkills.find((entry) => String(entry?.stableSkillId ?? '') === id)
        return known
          ? {
            stableSkillId: id,
            ...(known.name ? { name: known.name } : {}),
            ...(known.projectName ? { projectName: known.projectName } : {}),
          }
          : { stableSkillId: id }
      })
      const grantScope = scope === 'session' ? 'session' : 'turn'
      drawerState.borrowing = true
      drawerState.statusKind = 'info'
      drawerState.statusText = (grantScope === 'session' ? '正在为当前会话借用 ' : '正在为本轮借用 ') + ids.length + ' 项…'
      await refreshAndRender()
      let granted = 0
      let failed = 0
      let lastErr = ''
      try {
        for (const id of ids) {
          const res = await grantBorrowableSkill({
            sessionId,
            items: borrowItems,
            stableSkillId: id,
            grantScope,
            explicitUserAction: true,
            actor: 'user',
            actionSource: 'skills-manager',
          })
          if (disposed) return
          if (res?.ok) {
            granted += 1
            drawerState.borrowState[id] = grantScope
          } else {
            failed += 1
            lastErr = String(res?.error ?? lastErr ?? '')
          }
        }
      } finally {
        drawerState.borrowing = false
      }
      if (granted > 0) onPolicyChanged?.()
      drawerState.statusKind = failed > 0 && granted === 0 ? 'err' : 'info'
      drawerState.statusText = (granted > 0
        ? '已借用 ' + granted + ' 项（' + (grantScope === 'session' ? '会话' : '本轮') + '），小闪电 ⚡ 可立即使用'
        : '借用失败')
        + (failed > 0 ? '，失败 ' + failed + ' 项' + (lastErr !== '' ? '：' + lastErr : '') : '')
      await refreshAndRender()
    }

    /** 撤销借用: revoke the Manager-granted cross-project skills for this session. */
    const handleRevokeBorrow = async (skillIds) => {
      const ids = [...new Set((Array.isArray(skillIds) ? skillIds : [skillIds])
        .map((id) => String(id ?? '').trim())
        .filter((id) => id !== ''))]
      if (ids.length === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '请先勾选要撤销借用的技能'
        await refreshAndRender()
        return
      }
      const sessionId = readSessionId()
      if (sessionId === '') {
        drawerState.statusKind = 'err'
        drawerState.statusText = missingSessionHint
        await refreshAndRender()
        return
      }
      if (drawerState.borrowing) return
      drawerState.borrowing = true
      drawerState.statusKind = 'info'
      drawerState.statusText = '正在撤销借用 ' + ids.length + ' 项…'
      await refreshAndRender()
      let revoked = 0
      let failed = 0
      let lastErr = ''
      try {
        for (const id of ids) {
          const res = await revokeBorrowableSkill({ sessionId, stableSkillId: id })
          if (disposed) return
          if (res?.ok) {
            revoked += 1
            delete drawerState.borrowState[id]
          } else {
            failed += 1
            lastErr = String(res?.error ?? lastErr ?? '')
          }
        }
      } finally {
        drawerState.borrowing = false
      }
      if (revoked > 0) onPolicyChanged?.()
      drawerState.statusKind = failed > 0 && revoked === 0 ? 'err' : 'info'
      drawerState.statusText = (revoked > 0 ? '已撤销借用 ' + revoked + ' 项' : '撤销借用失败')
        + (failed > 0 ? '，失败 ' + failed + ' 项' + (lastErr !== '' ? '：' + lastErr : '') : '')
      await refreshAndRender()
    }

    /** 加入 @工作流包 (single card or a multi-selection; '' target = 一键新建). */
    const handleAddSkillsToBundle = async (skillIds, bundleId = '') => {
      const ids = [...new Set((Array.isArray(skillIds) ? skillIds : [skillIds])
        .map((id) => String(id ?? '').trim())
        .filter((id) => id !== ''))]
      if (ids.length === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '请先勾选要加入 @工作流包 的技能'
        await refreshAndRender()
        return
      }
      const requested = String(bundleId ?? '').trim()
      const existing = requested !== ''
        ? (bundlesCache.find((bundle) => String(bundle?.id ?? '') === requested) ?? null)
        : null
      const existingIds = new Set(bundlesCache.map((bundle) => String(bundle?.id ?? '').trim()).filter(Boolean))
      const baseId = 'pack-' + new Date().toISOString().slice(0, 10).replace(/-/g, '')
      let targetId = requested !== '' ? requested : baseId
      if (requested === '' && (existingIds.has(targetId) || pendingNewBundleIds.has(targetId))) {
        let seq = 2
        while (existingIds.has(baseId + '-' + seq) || pendingNewBundleIds.has(baseId + '-' + seq)) seq += 1
        targetId = baseId + '-' + seq
      }
      const existingSkills = existing
        ? (Array.isArray(existing.skills)
          ? existing.skills
          : (Array.isArray(existing.items) ? existing.items.map((item) => item?.stableSkillId).filter(Boolean) : []))
        : []
      const merged = [...new Set([...existingSkills.map((id) => String(id)), ...ids])]
      if (merged.length > MAX_BUNDLE_SKILLS) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '每个 @工作流包 最多 ' + MAX_BUNDLE_SKILLS + ' 项（本次将达 ' + merged.length + ' 项），请减少所选技能或换一个包'
        await refreshAndRender()
        return
      }
      const validated = validateBundleDraft({
        id: targetId,
        label: existing?.label || ('@' + targetId),
        description: existing?.description || '',
        skills: merged,
      })
      if (!validated.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = validated.error
        await refreshAndRender()
        return
      }
      const reservedNewId = requested === '' ? validated.bundle.id : ''
      if (reservedNewId !== '') pendingNewBundleIds.add(reservedNewId)
      const callSeq = ++bundleSaveSeq
      let res
      try {
        res = await saveBundles({ op: 'upsert', bundle: validated.bundle })
      } finally {
        if (reservedNewId !== '') pendingNewBundleIds.delete(reservedNewId)
      }
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '加入 @工作流包 失败'
        await refreshAndRender()
        return
      }
      // Overlapping upserts can resolve out of order, and a partial or
      // eventually-consistent `res.bundles` (server double, raced GET, stale
      // snapshot) used to replace the whole cache — dropping the other pack that
      // a concurrent click had just written. Merge by id instead.
      mergeConfirmedBundleUpsert(res, validated.bundle, callSeq)
      drawerState.bundleTargetId = requested !== '' ? validated.bundle.id : ''
      bundleEpoch += 1
      mutationEpoch += 1
      drawerState.statusKind = 'info'
      drawerState.statusText = '已把 ' + ids.length + ' 项加入 ' + validated.bundle.label
        + '（' + validated.bundle.skills.length + '/' + MAX_BUNDLE_SKILLS + '）'
      onPolicyChanged?.()
      await refreshAndRender({ forceProbe: true })
    }

    const applyTargetedTranslateStatus = (res, successLabel) => {
      const distill = res?.distill && typeof res.distill === 'object' ? res.distill : {}
      const distilledNum = Number(distill.distilledCount ?? res?.distilledCount ?? 0)
      const legacyTranslated = Number(res?.legacyTranslatedCount ?? distill.legacyTranslatedCount ?? 0)
      const failedNum = Number(distill.failedCount ?? 0)
      const reason = String(distill.reason ?? '').trim()
      const errMsg = String(distill.error ?? '').trim()
      if (reason === 'missing-api-key' && distilledNum === 0 && legacyTranslated === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '未检测到 OPENCODE_GO_API_KEY，无法调用大模型中文翻译'
        return
      }
      if (reason === 'llm-distill-unavailable' && legacyTranslated === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '中文翻译模块不可用'
        return
      }
      if (failedNum > 0 && distilledNum === 0 && legacyTranslated === 0) {
        drawerState.statusKind = 'err'
        drawerState.statusText = '中文翻译失败' + (errMsg !== '' ? '：' + errMsg : '')
        return
      }
      if (distilledNum === 0 && legacyTranslated > 0) {
        drawerState.statusKind = 'info'
        drawerState.statusText = '已完成目标内置翻译回退（' + legacyTranslated + ' 项，未配大模型 Key）'
        return
      }
      if (distilledNum === 0 && legacyTranslated === 0 && reason === 'no-pending') {
        drawerState.statusKind = 'info'
        drawerState.statusText = '所选技能已有完整中文速览'
        return
      }
      drawerState.statusKind = 'info'
      drawerState.statusText = successLabel
        + (failedNum > 0 ? '（失败 ' + failedNum + ' 项' + (errMsg !== '' ? '：' + errMsg : '') + '）' : '')
    }

    /** 翻译此卡: one targeted translation, no GitHub refresh, no catalog scan. */
    const handleTranslateOne = async (skill) => {
      const id = String(skill?.stableSkillId ?? '').trim()
      if (id === '' || drawerState.distilling) return
      const name = String(skill?.name ?? id)
      drawerState.distilling = true
      drawerState.statusKind = 'info'
      drawerState.statusText = '正在翻译 /' + name + ' 的中文速览…'
      let res
      try {
        await refreshAndRender()
        res = await scanCatalog({
          distillLlm: true,
          translate: true,
          refreshGitHub: false,
          skillIds: [id],
          forceDistill: true,
        })
      } catch (err) {
        res = { ok: false, error: String(err?.message ?? err ?? '中文翻译失败') }
      } finally {
        drawerState.distilling = false
      }
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '中文翻译失败'
        await refreshAndRender()
        return
      }
      catalogGeneration += 1
      mutationEpoch += 1
      const openId = refreshOpenInspectAfterScan()
      applyTargetedTranslateStatus(res, '已翻译 /' + name + ' 的中文速览')
      await refreshAndRender({ forceProbe: true })
      if (openId && drawerState.selectedSkillId === openId) {
        void loadSkillDetail(openId)
        if (drawerState.inspectTab === 'compare') void loadClusterCompare(openId)
      }
    }

    /** 翻译所选: the same targeted translation for every checked card. */
    const handleTranslateSelected = async (skillIds) => {
      const ids = [...new Set((Array.isArray(skillIds) ? skillIds : [skillIds])
        .map((id) => String(id ?? '').trim())
        .filter((id) => id !== ''))]
      if (ids.length === 0 || drawerState.distilling) return
      drawerState.distilling = true
      drawerState.statusKind = 'info'
      drawerState.statusText = '正在翻译所选 ' + ids.length + ' 项…'
      let res
      try {
        await refreshAndRender()
        res = await scanCatalog({
          distillLlm: true,
          translate: true,
          refreshGitHub: false,
          skillIds: ids,
          forceDistill: true,
          distillBatchSize: 4,
        })
      } catch (err) {
        res = { ok: false, error: String(err?.message ?? err ?? '中文翻译失败') }
      } finally {
        drawerState.distilling = false
      }
      if (disposed) return
      if (!res?.ok) {
        drawerState.statusKind = 'err'
        drawerState.statusText = res?.error || '中文翻译失败'
        await refreshAndRender()
        return
      }
      catalogGeneration += 1
      mutationEpoch += 1
      const openId = refreshOpenInspectAfterScan()
      applyTargetedTranslateStatus(res, '已翻译所选 ' + ids.length + ' 项')
      await refreshAndRender({ forceProbe: true })
      if (openId && drawerState.selectedSkillId === openId) {
        void loadSkillDetail(openId)
        if (drawerState.inspectTab === 'compare') void loadClusterCompare(openId)
      }
    }
    runWithGuard(() => {
      syncSkillsManagerSectionDom(section, {
        doc,
        policy: policyCache,
        bundles: bundlesCache,
        catalog: catalogCache,
        drawerState,
        onToggleInvocation: (skill, target) => void handleToggleInvocation(skill, target),
        onSaveBundle: (draft) => void handleSaveBundle(draft),
        onDeleteBundle: (bundle) => void handleDeleteBundle(bundle),
        onToggleDrawer: () => {
          drawerState.open = !drawerState.open
          void refreshAndRender()
        },
        onRefresh: () => void refreshAndRender({ forceProbe: true }),
        onSelectSkill: (skill, tab) => void handleSelectSkill(skill, tab),
        onCloseInspect: () => {
          drawerState.selectedSkillId = ''
          drawerState.compareData = null
          drawerState.detailData = null
          drawerState.detailSeq += 1
          void refreshAndRender()
        },
        onSelectInspectTab: (tab, skill) => void handleSelectInspectTab(tab, skill),
        onCatalogFeedback: (skill, action) => void handleCatalogFeedback(skill, action),
        onConvergeCluster: (cluster) => void handleConvergeCluster(cluster),
        onScanCatalog: () => void handleScanCatalog(),
        onDistillCatalog: (filters) => void handleDistillCatalog(filters),
        onTranslateOne: (skill) => void handleTranslateOne(skill),
        onTranslateSelected: (ids) => void handleTranslateSelected(ids),
        onToggleSelect: (id, checked) => handleToggleSelect(id, checked),
        onSelectAllVisible: (ids) => handleSelectAllVisible(ids),
        onClearSelection: () => handleClearSelection(),
        onBorrowSkill: (skill, scope) => void handleBorrowSkills([String(skill?.stableSkillId ?? '')], scope),
        onRevokeBorrowSkill: (skill) => void handleRevokeBorrow([String(skill?.stableSkillId ?? '')]),
        onBorrowSelected: (ids, _skills, scope) => void handleBorrowSkills(ids, scope),
        onRevokeBorrowSelected: (ids) => void handleRevokeBorrow(ids),
        onAddSelectionToBundle: (ids, _skills, bundleId) => void handleAddSkillsToBundle(ids, bundleId),
        onSelectPeer: (peer) => {
          const peerId = String(peer?.stableSkillId ?? '')
          if (peerId === '' || peerId === drawerState.selectedSkillId) return
          drawerState.peerCache[peerId] = peer
          void handleSelectSkill(peer, 'compare')
        },
        onFilterChange: (patch) => {
          const wasVerified = drawerState.verifiedFilter === 'verified'
          // Paging: the only mutation that never touches the filters, and the one
          // that MUST hit the server (page N+1 lives behind `offset`).
          if (patch && 'pageOffset' in patch) {
            const requested = Number(patch.pageOffset)
            drawerState.pageOffset = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0
            drawerState.cardsExpanded = false
            void refreshAndRender({ forceProbe: true })
            return
          }
          if (patch?.resetFilters === true) {
            drawerState.tierFilter = ''
            drawerState.verifiedFilter = ''
            drawerState.categoryFilter = ''
            drawerState.queryFilter = ''
            drawerState.projectFilter = ''
            drawerState.libsExpanded = false
            drawerState.clusterAuditOpen = false
            drawerState.cardsExpanded = false
            drawerState.pageOffset = 0
            drawerState.distillCursor = 0
            drawerState.lastDistillFilterKey = ''
          } else {
            if (patch && 'tierFilter' in patch) {
              drawerState.tierFilter = String(patch.tierFilter ?? '')
              drawerState.verifiedFilter = drawerState.tierFilter === 'verified' ? 'verified' : ''
            }
            if (patch && 'verifiedFilter' in patch) {
              drawerState.verifiedFilter = patch.verifiedFilter === 'verified' ? 'verified' : ''
              drawerState.tierFilter = drawerState.verifiedFilter === 'verified' ? 'verified' : ''
            }
            if (patch && 'categoryFilter' in patch) drawerState.categoryFilter = String(patch.categoryFilter ?? '')
            if (patch && 'queryFilter' in patch) drawerState.queryFilter = String(patch.queryFilter ?? '')
            if (patch && 'projectFilter' in patch) drawerState.projectFilter = String(patch.projectFilter ?? '')
            if (patch && 'cardsExpanded' in patch) drawerState.cardsExpanded = patch.cardsExpanded === true
            if (patch && 'sortBy' in patch) {
              const nextSort = String(patch.sortBy ?? 'score')
              drawerState.sortBy = ['score', 'tier', 'name', 'tokens'].includes(nextSort) ? nextSort : 'score'
            }
            if (patch && 'libsExpanded' in patch) drawerState.libsExpanded = patch.libsExpanded === true
            if (patch && ('tierFilter' in patch || 'categoryFilter' in patch || 'queryFilter' in patch || 'projectFilter' in patch)) {
              drawerState.distillCursor = 0
              drawerState.lastDistillFilterKey = ''
            }
          }
          const sortChanged = Boolean(patch && 'sortBy' in patch)
          const verifiedChanged = Boolean(
            patch && ('verifiedFilter' in patch || 'tierFilter' in patch)
            && (wasVerified || drawerState.verifiedFilter === 'verified'),
          )
          const needsServerReprobe = Boolean(
            (patch && ('projectFilter' in patch || 'tierFilter' in patch || 'verifiedFilter' in patch || 'categoryFilter' in patch || 'queryFilter' in patch || patch.resetFilters === true))
            && catalogCache
            && (catalogCache.paging?.paged === true || (catalogCache.totalCount ?? 0) > (catalogCache.skills?.length ?? 0))
          )
          if ((patch && 'projectFilter' in patch) || needsServerReprobe || (sortChanged && catalogCache) || (verifiedChanged && catalogCache)) {
            drawerState.pageOffset = 0
            void refreshAndRender({ forceProbe: true })
            return
          }
          void refreshAndRender()
        },
        onToggleExternalTab: () => handleToggleExternalTab(),
        onExternalSearch: (q) => void handleExternalSearch(q),
        onExternalDrill: (request) => void handleExternalDrill(request),
        onExternalInstall: (draft) => void handleExternalInstall(draft),
        onExternalLedgerRefresh: () => void handleExternalLedgerRefresh(),
        onToggleClusterAudit: () => {
          drawerState.clusterAuditOpen = !drawerState.clusterAuditOpen
          drawerState.pageOffset = 0
          // The audit set is computed server-side: without a re-probe the toggle
          // would render counts from a catalog that never saw `clusterAudit:true`.
          void refreshAndRender({ forceProbe: true })
        },
      })
    })
    // The section may have been re-mounted while the probe was in flight: follow
    // the live node and decorate it instead of leaving a detached tree behind.
    attachObserver()
    const liveSection = findSection()
    if (liveSection && liveSection !== section) scheduleSync(true)
  }

  const scheduleSync = (forceProbe = false) => {
    if (disposed || mutatingDom) return
    // A debounced batch keeps the strongest request: a section re-mount must
    // still re-probe even when unrelated mutations queued the same timer.
    syncForceProbe = syncForceProbe || forceProbe
    clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      const force = syncForceProbe
      syncForceProbe = false
      void refreshAndRender({ forceProbe: force || policyCache === null })
    }, 30)
  }

  const isBridgeNode = (node) => Boolean(node?.closest?.(`[${BRIDGE_ATTR}]`) || node?.hasAttribute?.(BRIDGE_ATTR))

  /** Whether a node list contains (or wraps) a Skills Manager section element. */
  const containsSectionElement = (nodes) => {
    if (!nodes || typeof nodes.length !== 'number') return false
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]
      if (!node || node.nodeType !== 1 || isBridgeNode(node)) continue
      if (node.classList?.contains?.('dssm-section') || node.querySelector?.('.dssm-section')) return true
    }
    return false
  }

  /** Whether one mutation record actually touches the Skills Manager section. */
  const touchesSection = (record) => {
    const target = record?.target
    if (target && target.nodeType === 1 && !isBridgeNode(target)) {
      if (target === observedNode && observedNode !== root) return true
      if (target.closest?.('.dssm-section') || target.classList?.contains?.('dssm-section')) return true
    }
    return containsSectionElement(record?.addedNodes) || containsSectionElement(record?.removedNodes)
  }

  const onMutations = (mutations) => {
    if (disposed || mutatingDom) return
    if (!Array.isArray(mutations) || mutations.length === 0) return
    // Rebuild only when the Skills Manager section itself changed — never for
    // unrelated document churn, and never for our own injected nodes.
    if (!mutations.some(touchesSection)) return
    scheduleSync()
  }

  /**
   * Whether a batch of `root` mutations may have mounted, unmounted, or replaced
   * the Skills Manager section.
   *
   * The scan is O(mutations + touched nodes) and deliberately does not walk the
   * document: an unrelated chat token append leaves the observed section
   * connected and untouched, so the batch is rejected after the cheap checks.
   */
  const sectionLifecycleChanged = (mutations) => {
    for (let i = 0; i < mutations.length; i += 1) {
      const record = mutations[i]
      if (containsSectionElement(record?.addedNodes) || containsSectionElement(record?.removedNodes)) return true
    }
    // No section element moved: only the active target's own health matters.
    if (!observedNode) return true
    // Still watching `root` because no section is mounted yet; line above already checked addedNodes/removedNodes.
    if (observedNode === root) return false
    if (!isNodeConnected(observedNode)) return true
    return findSection() !== observedNode
  }

  const onLifecycleMutations = (mutations) => {
    if (disposed || mutatingDom) return
    if (!Array.isArray(mutations) || mutations.length === 0) return
    if (!sectionLifecycleChanged(mutations)) return
    const section = findSection()
    if (!section) {
      // The host closed Settings: stop observing the detached node, but keep
      // watching `root` so a later re-mount is picked up without a page reload.
      if (observedNode && observedNode !== root) {
        try {
          observer?.disconnect()
        } catch {
          // ignore
        }
        observedNode = null
      }
      attachObserver()
      return
    }
    const isNewSection = section !== observedNode
    attachObserver()
    // Re-mount means a brand-new subtree: re-probe and render the bridge UI in.
    scheduleSync(isNewSection)
  }

  // Content observer: the live section only (never the document).
  observer = new MutationObserverImpl(onMutations)
  // Lifecycle observer: `root` only, and only to notice the section
  // mounting / unmounting / being replaced (Settings open/close, route change).
  lifecycleObserver = new MutationObserverImpl(onLifecycleMutations)
  try {
    lifecycleObserver.observe(root, { childList: true, subtree: true })
  } catch {
    // A double that rejects observe() still leaves the content observer usable.
  }
  attachObserver()
  if (findSection()) {
    void refreshAndRender({ forceProbe: true })
  }

  return () => {
    disposed = true
    clearTimeout(syncTimer)
    syncForceProbe = false
    for (const activeObserver of [observer, lifecycleObserver]) {
      try {
        activeObserver?.disconnect()
      } catch {
        // ignore
      }
    }
    observer = null
    lifecycleObserver = null
    observedNode = null
    const section = root.querySelector?.('.dssm-section') ?? doc.querySelector?.('.dssm-section')
    if (section) runWithGuard(() => cleanupSkillsManagerDom(section))
    doc.getElementById?.(BRIDGE_STYLE_ID)?.remove?.()
  }
}
