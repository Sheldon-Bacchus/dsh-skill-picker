import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  drillGitHubSkill,
  fetchExternalLedger,
  fetchBorrowableSkills,
  fetchSkillCatalog,
  fetchSkillCatalogCompare,
  getActiveSessionId,
  installOneGitHubSkill,
  matchCatalogSkill,
  rememberActiveSessionId,
  scanSkillCatalog,
  searchGitHubSkills,
  submitSkillCatalogFeedback,
} from '../src/client/skill-scope-client.js'
import {
  BRIDGE_ATTR,
  formatCatalogRatingBadge,
  formatSummaryProvenance,
  formatVerifiedBadge,
  installSkillsManagerBridge,
  isUnverifiedCapApplied,
  matchesCatalogFilters,
} from '../src/client/skills-manager-bridge-core.js'

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function createMiniDom() {
  class MiniNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType
      this.tagName = tagName.toUpperCase()
      this.parentNode = null
      this.childNodes = []
      this.attrs = new Map()
      this.style = {}
      this.listeners = new Map()
      this.className = ''
      this.id = ''
      this.placeholder = ''
      this.value = ''
      this.type = ''
      this.disabled = false
      this.title = ''
    }

    get firstChild() {
      return this.childNodes[0] ?? null
    }

    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }

    get textContent() {
      if (this.nodeType === 3) return this.nodeValue ?? ''
      return this.childNodes.map((c) => c.textContent).join('')
    }

    set textContent(val) {
      const str = String(val ?? '')
      if (this.nodeType === 3) {
        this.nodeValue = str
        return
      }
      this.childNodes = str === '' ? [] : [createTextNode(str, this)]
    }

    get classList() {
      const self = this
      return {
        contains(cls) {
          return String(self.className ?? '').split(/\s+/).filter(Boolean).includes(cls)
        },
      }
    }

    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      notifyObservers(this, { target: this, addedNodes: [child], removedNodes: [] })
      return child
    }

    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(ref)
      child.parentNode = this
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      notifyObservers(this, { target: this, addedNodes: [child], removedNodes: [] })
      return child
    }

    removeChild(child) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
        if (onNodeRemoved) onNodeRemoved(child)
        notifyObservers(this, { target: this, addedNodes: [], removedNodes: [child] })
      }
      return child
    }

    focus() {
      if (onNodeFocus) onNodeFocus(this)
    }

    remove() {
      this.parentNode?.removeChild(this)
    }

    setAttribute(name, value) {
      this.attrs.set(name, String(value))
      if (name === 'id') this.id = String(value)
    }

    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null
    }

    hasAttribute(name) {
      return this.attrs.has(name)
    }

    removeAttribute(name) {
      this.attrs.delete(name)
    }

    addEventListener(event, cb) {
      const arr = this.listeners.get(event) ?? []
      arr.push(cb)
      this.listeners.set(event, arr)
    }

    click() {
      for (const cb of this.listeners.get('click') ?? []) {
        cb({ stopPropagation() {}, preventDefault() {}, target: this, currentTarget: this })
      }
    }

    matches(selector) {
      if (selector.startsWith('.')) {
        return this.classList.contains(selector.slice(1))
      }
      const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector)
      if (attrMatch) {
        const [, key, val] = attrMatch
        if (!this.attrs.has(key)) return false
        return val === undefined ? true : this.attrs.get(key) === val
      }
      if (selector.startsWith('#')) {
        return this.id === selector.slice(1)
      }
      return this.tagName.toLowerCase() === selector.toLowerCase()
    }

    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(selector)) return cur
        cur = cur.parentNode
      }
      return null
    }

    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return out
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  function createTextNode(text, parent = null) {
    const n = new MiniNode(3)
    n.nodeValue = String(text)
    n.parentNode = parent
    return n
  }

  const activeObservers = new Set()
  function notifyObservers(target, record) {
    for (const obs of activeObservers) {
      obs._enqueue(target, record)
    }
  }

  class MiniMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.target = null
      this.records = []
      this.scheduled = false
    }

    observe(target) {
      this.target = target
      activeObservers.add(this)
    }

    disconnect() {
      activeObservers.delete(this)
      this.records = []
    }

    takeRecords() {
      const out = this.records.slice()
      this.records = []
      return out
    }

    _enqueue(node, record) {
      let cur = node
      let inside = false
      while (cur) {
        if (cur === this.target) {
          inside = true
          break
        }
        cur = cur.parentNode
      }
      if (!inside) return
      this.records.push(record)
      if (!this.scheduled) {
        this.scheduled = true
        queueMicrotask(() => {
          this.scheduled = false
          const batch = this.takeRecords()
          if (batch.length > 0) this.cb(batch)
        })
      }
    }
  }

  let onNodeFocus = null
  let onNodeRemoved = null
  const head = new MiniNode(1, 'head')
  const body = new MiniNode(1, 'body')
  const doc = {
    head,
    body,
    activeElement: null,
    createElement: (tag) => new MiniNode(1, tag),
    getElementById: (id) => head.querySelector(`#${id}`) ?? body.querySelector(`#${id}`),
    querySelector: (sel) => body.querySelector(sel),
  }
  onNodeFocus = (node) => {
    doc.activeElement = node
  }
  onNodeRemoved = (removed) => {
    let cur = doc.activeElement
    while (cur) {
      if (cur === removed) {
        doc.activeElement = body
        break
      }
      cur = cur.parentNode
    }
  }
  return { doc, body, MiniMutationObserver, createElement: (tag) => new MiniNode(1, tag) }
}

test('Spec 024 client: catalog API helpers handle query params, headers, and 404 silent fallback', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    const unavailable = await fetchSkillCatalog({ tier: 'S' })
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.unavailable, true)
    assert.deepEqual(unavailable.skills, [])

    const seen = []
    globalThis.fetch = async (url, init = {}) => {
      seen.push({ url, init })
      return new Response(
        JSON.stringify({
          ok: true,
          totalCount: 2,
          filteredCount: 1,
          categories: [{ id: 'engineering', labelZh: '工程开发与调试' }],
          skills: [{ stableSkillId: 'user-dsh/audit-pro', name: 'audit-pro', rating: { tier: 'S', score: 92 } }],
          clusters: {},
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    const cat = await fetchSkillCatalog({ category: 'engineering', tier: 'S', q: 'audit' })
    assert.equal(cat.ok, true)
    assert.equal(cat.skills.length, 1)
    assert.match(seen[0].url, /\/dsh-skill-scope\/catalog\?/)
    assert.match(seen[0].url, /category=engineering/)
    assert.match(seen[0].url, /tier=S/)

    await fetchSkillCatalogCompare({ clusterId: 'c1' })
    assert.match(seen[1].url, /\/dsh-skill-scope\/catalog\/compare\?clusterId=c1/)

    await submitSkillCatalogFeedback({ stableSkillId: 'user-dsh/audit-pro', action: 'upvote' })
    assert.equal(seen[2].init.method, 'POST')
    assert.equal(seen[2].init.headers['x-dsh-skill-picker'], '1')

    await scanSkillCatalog({ refreshGitHub: true })
    assert.equal(seen[3].init.method, 'POST')
    assert.match(seen[3].url, /\/dsh-skill-scope\/catalog\/scan$/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Spec 024 bridge: rating helpers, inspect card tabs, feedback, and cluster convergence', async () => {
  const badgeS = formatCatalogRatingBadge({
    rating: { tier: 'S', score: 92, usageStatus: 'verified', reasons: ['GitHub 1200★'] },
    github: { stars: 1200, openIssuesCount: 4 },
  })
  assert.equal(badgeS.label, '[S]')
  assert.equal(badgeS.unverified, false)
  assert.match(badgeS.title, /92分/)

  const badgeUnverified = formatCatalogRatingBadge({
    rating: { tier: 'A', score: 80, usageStatus: 'unverified', reasons: ['待使用验证'] },
  })
  assert.equal(badgeUnverified.label, '[A]')
  assert.equal(badgeUnverified.unverified, true)
  assert.match(badgeUnverified.title, /待使用验证/)

  assert.equal(
    matchesCatalogFilters(
      { categoryId: 'engineering', clusterId: 'c1', rating: { tier: 'S', usageStatus: 'verified' } },
      { tierFilter: 'S', categoryFilter: 'engineering', clusterAuditOnly: true },
      { c1: { members: [{}, {}] } }
    ),
    true
  )

  const matchedById = matchCatalogSkill(
    { stableSkillId: 'user-dsh/audit-pro', rowName: 'audit-pro' },
    [{ stableSkillId: 'user-dsh/audit-pro', name: 'audit-pro', path: '/tmp/audit-pro/SKILL.md' }]
  )
  assert.equal(matchedById?.name, 'audit-pro')

  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'dsh')

  const mkRow = (name) => {
    const row = createElement('div')
    row.className = 'dssm-skill-row'
    const nameEl = createElement('span')
    nameEl.className = 'dssm-name'
    nameEl.textContent = name
    const actionsEl = createElement('div')
    actionsEl.className = 'dssm-skill-actions'
    row.appendChild(nameEl)
    row.appendChild(actionsEl)
    return row
  }
  const rowPro = mkRow('audit-pro')
  const rowLite = mkRow('audit-lite')
  source.appendChild(rowPro)
  source.appendChild(rowLite)
  section.appendChild(source)
  body.appendChild(section)

  const policyCalls = []
  const feedbackCalls = []
  let catalogState = {
    ok: true,
    categories: [{ id: 'engineering', labelZh: '工程开发与调试' }],
    skills: [
      {
        stableSkillId: 'user-dsh/audit-pro',
        name: 'audit-pro',
        categoryId: 'engineering',
        categoryZh: '工程开发与调试',
        tokenCost: 900,
        clusterId: 'eng-audit',
        diffVsLeader: '当前组内综合评分最高（主推）',
        rating: { tier: 'S', score: 91, sourceScore: 88, usageScore: 94, feedbackScore: 85, usageStatus: 'verified', reasons: ['对话认可 +2'] },
        summaryZh: {
          oneLiner: '严格代码审计流程',
          whenToUse: '合并 PR 前使用',
          whenNotToUse: '不要用于纯头脑风暴',
          expectedOutput: '问题清单表格',
          constraints: '约 900 tokens',
          philosophyTag: '强流程·带验收门禁',
        },
        userFeedback: { upvotes: 1, downvotes: 0, pinned: false },
        github: { ownerRepo: 'acme/audit', stars: 950, openIssuesCount: 3, topIssues: [{ number: 7, title: 'Submodule fix', comments: 2 }] },
        mnemon: { trajectoryCount: 2, signals: { success: 2, procedure: 1, correction: 0, skillMisleading: 0, toolFailure: 0 } },
      },
      {
        stableSkillId: 'user-dsh/audit-lite',
        name: 'audit-lite',
        categoryId: 'engineering',
        categoryZh: '工程开发与调试',
        tokenCost: 300,
        clusterId: 'eng-audit',
        diffVsLeader: '相比主推（audit-pro）：少了 verification 章节',
        rating: { tier: 'B', score: 66, sourceScore: 66, usageScore: null, feedbackScore: null, usageStatus: 'unverified', reasons: ['待使用验证'] },
        summaryZh: {
          oneLiner: '快速轻量代码检查',
          whenToUse: '随手查明显 bug',
          whenNotToUse: '不适合安全审查',
          expectedOutput: '简短建议列表',
          constraints: '约 300 tokens',
          philosophyTag: '轻量短提示·即插即用',
        },
        userFeedback: { upvotes: 0, downvotes: 0, pinned: false },
      },
    ],
    clusters: {
      'eng-audit': {
        clusterId: 'eng-audit',
        titleZh: '工程开发与调试 · audit-pro 同类组（2 个）',
        recommendedId: 'user-dsh/audit-pro',
        members: [
          { stableSkillId: 'user-dsh/audit-pro', name: 'audit-pro', role: 'leader', tier: 'S', score: 91, tokenCost: 900, styleTag: '强流程', diffVsLeader: '主推' },
          { stableSkillId: 'user-dsh/audit-lite', name: 'audit-lite', role: 'alternative', tier: 'B', score: 66, tokenCost: 300, styleTag: '轻量', diffVsLeader: '少了 verification 章节' },
        ],
      },
    },
  }

  let fetchCatalogCount = 0
  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [
        { stableSkillId: 'user-dsh/audit-pro', name: 'audit-pro', scopeLayer: 'global', invocation: { modelInvocable: true } },
        { stableSkillId: 'user-dsh/audit-lite', name: 'audit-lite', scopeLayer: 'global', invocation: { modelInvocable: true } },
      ],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async () => {
      fetchCatalogCount += 1
      return catalogState
    },
    fetchCatalogCompare: async () => ({
      ok: true,
      cluster: catalogState.clusters['eng-audit'],
      comparisons: [
        {
          source: {
            stableSkillId: 'user-dsh/audit-pro',
            name: 'audit-pro',
            rating: { tier: 'S', score: 91 },
            tokenCost: 900,
            summaryZh: { oneLiner: '严格代码审计流程' },
            presentRoles: ['trigger', 'rules', 'verification'],
          },
          target: {
            stableSkillId: 'user-dsh/audit-lite',
            name: 'audit-lite',
            rating: { tier: 'B', score: 66 },
            tokenCost: 300,
            summaryZh: { oneLiner: '快速轻量代码检查' },
            presentRoles: ['trigger'],
          },
          diff: {
            comparison: { status: 'changed' },
            structure: {
              status: 'changed',
              counts: { added: 0, removed: 1, modified: 0, unchanged: 1 },
              sections: [{ title: 'Verification', status: 'removed' }],
            },
            content: {
              status: 'changed',
              counts: { added: 0, removed: 1, modified: 1, unchanged: 0 },
              sections: [],
            },
          },
        },
      ],
    }),
    submitCatalogFeedback: async (payload) => {
      feedbackCalls.push(payload)
      return { ok: true, userFeedback: { upvotes: 2, downvotes: 0, pinned: false }, rating: { tier: 'S', score: 93 } }
    },
    setPolicy: async (payload) => {
      policyCalls.push(payload)
      return { ok: true }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(80)
    assert.equal(fetchCatalogCount, 1)

    // Badges and Chinese one-liner rendered on row
    assert.match(rowPro.querySelector(`[${BRIDGE_ATTR}="row"]`).textContent, /\[S\]/)
    assert.match(rowPro.querySelector(`[${BRIDGE_ATTR}="oneliner"]`).textContent, /严格代码审计流程/)

    // Clicking 速览/对比 opens inspect card inside drawer
    const inspectBtn = rowPro.querySelector('[data-dssm-catalog-inspect-btn="user-dsh/audit-pro"]')
    assert.ok(inspectBtn)
    inspectBtn.click()
    await tick(60)

    const inspectCard = section.querySelector('.dssm-catalog-inspect')
    assert.ok(inspectCard)
    assert.match(inspectCard.textContent, /合并 PR 前使用/)

    // Upvote feedback triggers API
    const upvoteBtn = inspectCard.querySelector('[data-dssm-catalog-feedback="upvote"]')
    assert.ok(upvoteBtn)
    upvoteBtn.click()
    await tick(40)
    assert.equal(feedbackCalls.length, 1)
    assert.equal(feedbackCalls[0].stableSkillId, 'user-dsh/audit-pro')

    // Switch to 同类对比 tab and verify REAL { source, target, diff } comparison renders + converge cluster
    const compareTab = inspectCard.querySelector('[data-dssm-catalog-tab="compare"]')
    assert.ok(compareTab)
    compareTab.click()
    await tick(60)
    const compareCard = section.querySelector('.dssm-catalog-inspect')
    const compareItem = compareCard.querySelector('[data-dssm-catalog-compare-item="user-dsh/audit-lite"]')
    assert.ok(compareItem, 'real comparison row should render')
    assert.match(compareItem.textContent, /audit-lite/)
    assert.match(compareItem.textContent, /\[B\] 66分/)
    assert.match(compareItem.textContent, /结构\(\+0\/-1\/~0\)/)
    assert.match(compareItem.textContent, /Verification\(缺失\)/)

    const convergeBtn = section.querySelector('[data-dssm-catalog-converge="eng-audit"]')
    assert.ok(convergeBtn)
    convergeBtn.click()
    await tick(60)
    assert.equal(policyCalls.length, 1)
    assert.equal(policyCalls[0].stableSkillId, 'user-dsh/audit-lite')
    assert.equal(policyCalls[0].target, 'on-demand')

    // Switch to 来源与过程信号 tab and verify GitHub + Mnemon signals
    const signalsTab = section.querySelector('[data-dssm-catalog-tab="signals"]')
    assert.ok(signalsTab)
    signalsTab.click()
    await tick(40)
    const signalsCard = section.querySelector('.dssm-catalog-inspect')
    assert.match(signalsCard.textContent, /acme\/audit/)
    assert.match(signalsCard.textContent, /950 ★/)
    assert.match(signalsCard.textContent, /Mnemon 轨迹 2/)

    // Rating filter hides non-matching row and cleanup restores it
    const tierSelect = section.querySelector('[data-dssm-catalog-filter="tier"]')
    assert.ok(tierSelect)
    tierSelect.value = 'unverified'
    for (const cb of tierSelect.listeners.get('change') ?? []) {
      cb({ target: tierSelect, currentTarget: tierSelect, stopPropagation() {} })
    }
    await tick(40)
    assert.equal(rowPro.getAttribute('data-dssm-catalog-hidden'), '1')
    assert.equal(rowPro.style.display, 'none')
    assert.equal(rowLite.getAttribute('data-dssm-catalog-hidden'), null)

    // MutationObserver loop safety: outside churn & bridge-tagged mutations do not trigger extra catalog fetches
    const outsideDiv = createElement('div')
    body.appendChild(outsideDiv)
    const bridgeEl = rowPro.querySelector(`[${BRIDGE_ATTR}="oneliner"]`)
    bridgeEl.appendChild(createElement('span'))
    await tick(60)
    assert.equal(fetchCatalogCount, 2, 're-probed once on converge; outside and bridge mutations must not re-probe')
  } finally {
    dispose()
  }

  // Cleanup restores hidden rows and removes all bridge elements
  assert.equal(section.querySelectorAll(`[${BRIDGE_ATTR}]`).length, 0)
  assert.equal(rowPro.getAttribute('data-dssm-catalog-hidden'), null)
  assert.equal(rowPro.style.display, '')
})

test('Spec 024 bridge: 404 catalog unavailable degrades silently while preserving policy UI', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'dsh')
  const row = createElement('div')
  row.className = 'dssm-skill-row'
  const nameEl = createElement('span')
  nameEl.className = 'dssm-name'
  nameEl.textContent = 'alpha'
  const actionsEl = createElement('div')
  actionsEl.className = 'dssm-skill-actions'
  row.appendChild(nameEl)
  row.appendChild(actionsEl)
  source.appendChild(row)
  section.appendChild(source)
  body.appendChild(section)

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [{ stableSkillId: 'user-dsh/alpha', name: 'alpha', scopeLayer: 'global', invocation: { modelInvocable: true } }],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async () => ({ ok: false, unavailable: true, skills: [] }),
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    assert.equal(row.querySelector('.dssm-scope-badge')?.textContent, '全局')
    assert.equal(row.querySelector('.dssm-catalog-tier'), null)
    assert.equal(row.querySelector('[data-dssm-catalog-inspect-btn]'), null)
  } finally {
    dispose()
  }
})

test('Spec 024 Wave 6 client helpers: GitHub funnel and external ledger helpers are 404-safe', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    const ledger = await fetchExternalLedger()
    assert.equal(ledger.ok, false)
    assert.equal(ledger.unavailable, true)
    const searched = await searchGitHubSkills('react hooks')
    assert.equal(searched.ok, false)
    assert.equal(searched.unavailable, true)
    const drilled = await drillGitHubSkill({ repo: 'owner/repo', path: 'skills/demo', q: 'demo' })
    assert.equal(drilled.ok, false)
    assert.equal(drilled.unavailable, true)
    const installed = await installOneGitHubSkill({
      repo: 'owner/repo',
      path: 'skills/demo',
      confirm: true,
      pin: '0123456789abcdef0123456789abcdef01234567',
      targetDir: 'managed/skill',
    })
    assert.equal(installed.ok, false)
    assert.equal(installed.unavailable, true)

    const seen = []
    globalThis.fetch = async (url, init = {}) => {
      seen.push({ url: String(url), init })
      return new Response(JSON.stringify({ ok: true, items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const ledgerOk = await fetchExternalLedger()
    assert.equal(ledgerOk.ok, true)
    assert.match(seen[0].url, /\/dsh-skill-scope\/catalog\/external-ledger$/)
    assert.equal(seen[0].init.method, 'GET')
    assert.equal(seen[0].init.headers['x-dsh-skill-picker'], '1')

    await searchGitHubSkills('react hooks', { limit: 5, offset: 10 })
    assert.match(seen[1].url, /\/dsh-skill-scope\/catalog\/github-search\?/)
    assert.match(seen[1].url, /q=react(?:\+|%20)hooks/)
    assert.match(seen[1].url, /limit=5/)
    assert.match(seen[1].url, /offset=10/)

    await drillGitHubSkill({ repo: 'owner/repo', path: 'skills/demo', q: 'demo' })
    assert.match(seen[2].url, /\/dsh-skill-scope\/catalog\/github-drill\?/)
    assert.match(seen[2].url, /repo=owner(%2F|\/)repo/)
    assert.match(seen[2].url, /path=skills(%2F|\/)demo/)
    assert.match(seen[2].url, /q=demo/)

    const installPayload = {
      repo: 'owner/repo',
      path: 'skills/demo',
      confirm: true,
      pin: '0123456789abcdef0123456789abcdef01234567',
      targetDir: 'managed/skill',
    }
    await installOneGitHubSkill(installPayload)
    assert.equal(seen[3].init.method, 'POST')
    assert.match(seen[3].url, /\/dsh-skill-scope\/catalog\/install-one$/)
    assert.equal(seen[3].init.headers['x-dsh-skill-picker'], '1')
    assert.deepEqual(JSON.parse(seen[3].init.body), installPayload)

    globalThis.fetch = async () => { throw new Error('network down') }
    const failed = await searchGitHubSkills('x')
    assert.equal(failed.ok, false)
    assert.match(failed.error, /network down/)
    globalThis.fetch = async () => { const err = new Error('aborted'); err.name = 'AbortError'; throw err }
    const aborted = await drillGitHubSkill({ repo: 'a/b' })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.aborted, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Spec 024 Wave 6 UI: provenance honesty, debounced search, sort, collapsible libraries, stats chips, filter-scoped translate, select-all, and rating detail fields', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const fire = (el, type, extra = {}) => {
    for (const cb of el?.listeners?.get(type) ?? []) {
      cb({ stopPropagation() {}, preventDefault() {}, target: el, currentTarget: el, ...extra })
    }
  }
  const triggerChange = (el) => fire(el, 'change')

  const makeEntry = ({
    id, name, project, categoryId, categoryZh, tier, score, usageStatus, verifiedBy, distilledBy, corePurpose, description, tokenCost, rubricBenchmark, domainTrack, grantCount,
  }) => ({
    stableSkillId: id,
    name,
    source: 'library',
    projectName: project,
    categoryId,
    categoryZh,
    sourceRootKind: 'library',
    sourcePath: `C:/skills/${project}/${name}/SKILL.md`,
    description,
    tokenCost,
    usage: { usageCount: usageStatus === 'verified' ? 4 : 0, grantCount },
    summaryZh: {
      corePurpose,
      applicableWhen: 'when relevant',
      cautionWhen: 'not always',
      expectedOutput: 'artifact',
      distilledBy,
      translated: distilledBy === 'llm',
    },
    clusterId: 'cluster-' + name,
    clusterPeersCount: 0,
    rating: {
      sourceScore: score,
      score,
      tier,
      usageStatus,
      verifiedBy,
      capApplied: null,
      rubricBenchmark,
      domainTrack,
      domainRubricLabelZh: categoryZh + '赛道',
      dimensionMax: { trigger: 25, actionability: 35, conciseness: 20, verification: 20 },
      breakdown: { trigger: 20, actionability: 30, conciseness: 15, verification: 15 },
      reasons: ['test reason'],
    },
    recommendation: 'keep',
  })

  const catalogEntries = [
    makeEntry({
      id: 'library/video-lib/story-director',
      name: 'story-director',
      project: 'video-lib',
      categoryId: 'video-story',
      categoryZh: '视频与影视分镜',
      tier: 'S',
      score: 91,
      usageStatus: 'unverified',
      verifiedBy: 'none',
      distilledBy: 'cockpit-dict',
      corePurpose: '分镜词典速览',
      description: 'Video storyboard director skill',
      tokenCost: 100,
      rubricBenchmark: 'video/rubric-v2',
      domainTrack: 'video-story',
      grantCount: 3,
    }),
    makeEntry({
      id: 'library/bio-lib/chem-dock',
      name: 'chem-dock',
      project: 'bio-lib',
      categoryId: 'research-analysis',
      categoryZh: '科研与生信计算',
      tier: 'A',
      score: 79,
      usageStatus: 'verified',
      verifiedBy: 'mnemon',
      distilledBy: 'llm',
      corePurpose: '分子对接翻译速览',
      description: 'Molecular docking workflow',
      tokenCost: 300,
      rubricBenchmark: 'bio/rubric-v1',
      domainTrack: 'research-analysis',
      grantCount: 0,
    }),
    makeEntry({
      id: 'library/note-lib/alpha-notes',
      name: 'alpha-notes',
      project: 'note-lib',
      categoryId: 'notes',
      categoryZh: '笔记与知识管理',
      tier: 'B',
      score: 70,
      usageStatus: 'unverified',
      verifiedBy: 'none',
      distilledBy: 'heuristic',
      corePurpose: '卡片笔记规则摘取',
      description: 'Zettelkasten note taking helper',
      tokenCost: 50,
      rubricBenchmark: 'note/rubric',
      domainTrack: 'notes',
      grantCount: 1,
    }),
  ]

  const copyCatalog = (list) => list.map((s) => ({
    ...s,
    rating: { ...s.rating },
    summaryZh: { ...s.summaryZh },
  }))

  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'library')
  section.appendChild(source)
  body.appendChild(section)

  const fetchCatalogCalls = []
  const scanCalls = []
  const fetchCatalog = async (filters = {}) => {
    fetchCatalogCalls.push(filters)
    const q = String(filters.q ?? '').trim().toLowerCase()
    const list = catalogEntries.filter((s) => {
      if (filters.verified === true && s.rating.usageStatus !== 'verified') return false
      if (filters.unverified === true && s.rating.usageStatus !== 'unverified') return false
      if (filters.tier && s.rating.tier !== filters.tier) return false
      if (filters.category && s.categoryId !== filters.category) return false
      if (filters.project && s.projectName !== filters.project) return false
      if (q) {
        const hay = [s.name, s.stableSkillId, s.description, s.summaryZh?.corePurpose, s.projectName].join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    const hasFilter = Boolean(
      filters.verified === true || filters.unverified === true || filters.tier || filters.category || filters.project || q || filters.clusterAudit,
    )
    return {
      ok: true,
      ratingSchemaVersion: 2,
      totalCount: catalogEntries.length,
      filteredTotal: list.length,
      filteredCount: list.length,
      paging: { offset: 0, limit: 60, total: catalogEntries.length, filteredTotal: list.length, hasMore: false, paged: false },
      skills: copyCatalog(list),
      ...(hasFilter ? { matchedIds: list.map((s) => s.stableSkillId) } : {}),
      clusters: {},
      categories: [
        { id: 'video-story', labelZh: '视频与影视分镜', count: 1 },
        { id: 'research-analysis', labelZh: '科研与生信计算', count: 1 },
        { id: 'notes', labelZh: '笔记与知识管理', count: 1 },
      ],
    }
  }

  let dispose = () => {}
  try {
    dispose = installSkillsManagerBridge({
      doc,
      root: body,
      MutationObserverImpl: MiniMutationObserver,
      getSessionId: () => 'sess-wave6',
      fetchPolicy: async () => ({
        ok: true,
        skills: [],
        borrowableLibraries: [
          { name: 'video-lib', count: 1, path: 'C:/skills/video-lib' },
          { name: 'bio-lib', count: 1, path: 'C:/skills/bio-lib' },
          { name: 'note-lib', count: 1, path: 'C:/skills/note-lib' },
        ],
      }),
      fetchCatalog,
      fetchCatalogDetail: async ({ id }) => {
        const found = catalogEntries.find((s) => s.stableSkillId === id) ?? catalogEntries[0]
        return { ok: true, id: found.stableSkillId, skill: copyCatalog([found])[0], similarPeers: [] }
      },
      scanCatalog: async (payload = {}) => {
        scanCalls.push(payload)
        return {
          ok: true,
          count: catalogEntries.length,
          distilled: { distilledCount: 1, remaining: 0, nextCursor: 1 },
        }
      },
      fetchBundles: async () => ({ ok: true, bundles: [] }),
      saveBundles: async () => ({ ok: true, bundles: [] }),
      onPolicyChanged: () => {},
    })

    await tick(80)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(80)

    const cardIds = () => section.querySelectorAll('[data-dssm-catalog-card]')
      .map((card) => String(card.getAttribute('data-dssm-catalog-card') ?? ''))
      .filter(Boolean)
    const libChips = () => section.querySelectorAll('[data-dssm-lib-filter]')
    const findLibChip = (name) => libChips().find((chip) => chip.getAttribute('data-dssm-lib-filter') === name)
    const chip = (value) => section.querySelector(`[data-dssm-catalog-verified-chip="${value}"]`)

    // Gap 7: catalog v2 with domainTrack everywhere must NOT auto-rescan.
    assert.equal(scanCalls.length, 0, 'complete v2 catalog must not trigger auto rescan')
    // Unify wording: no legacy 待使用验证 anywhere in the rendered drawer.
    assert.equal(/待使用验证/.test(section.textContent), false, 'legacy 待使用验证 wording must be gone')
    assert.match(section.textContent, /未实测|已实测/)

    // Gap 6: stats chips are clickable buttons with counts and aria state.
    const verifiedChip = chip('verified')
    const unverifiedChip = chip('unverified')
    assert.ok(verifiedChip)
    assert.ok(unverifiedChip)
    assert.match(verifiedChip.textContent, /已实测 1/)
    assert.match(unverifiedChip.textContent, /未实测 2/)
    assert.equal(verifiedChip.getAttribute('aria-pressed'), 'false')
    assert.equal(unverifiedChip.getAttribute('aria-pressed'), 'false')

    // Gap 2: sort selector exists with all four orderings.
    const sortSelect = section.querySelector('[data-dssm-catalog-sort="1"]')
    assert.ok(sortSelect)
    assert.deepEqual(
      sortSelect.querySelectorAll('option').map((o) => String(o.value)),
      ['score', 'tier', 'name', 'tokens'],
    )

    // Gap 3: library strip starts collapsed, toggles open and stays open with an active lib filter.
    const libToggle = section.querySelector('[data-dssm-lib-toggle="1"]')
    const libList = section.querySelector('[data-dssm-lib-list="1"]')
    assert.ok(libToggle)
    assert.ok(libList)
    assert.equal(libToggle.getAttribute('aria-expanded'), 'false')
    assert.equal(libList.getAttribute('data-dssm-lib-collapsed'), '1')
    assert.equal(libList.style.display, 'none')
    libToggle.click()
    await tick(60)
    assert.equal(section.querySelector('[data-dssm-lib-toggle="1"]').getAttribute('aria-expanded'), 'true')
    assert.equal(section.querySelector('[data-dssm-lib-list="1"]').getAttribute('data-dssm-lib-collapsed'), '0')

    findLibChip('video-lib').click()
    await tick(100)
    assert.equal(fetchCatalogCalls.at(-1).project, 'video-lib')
    assert.deepEqual(cardIds(), ['library/video-lib/story-director'])
    assert.equal(findLibChip('video-lib').getAttribute('aria-pressed'), 'true')
    assert.equal(section.querySelector('[data-dssm-lib-list="1"]').getAttribute('data-dssm-lib-collapsed'), '0')
    // Filter state survives a collapse toggle request (active filter keeps chips visible if open).
    findLibChip('video-lib').click()
    await tick(100)
    assert.equal(cardIds().length, 3)
    assert.equal(findLibChip('video-lib').getAttribute('aria-pressed'), 'false')

    // Gap 6 behavior: unverified chip toggles the filter and active state.
    chip('unverified').click()
    await tick(120)
    assert.equal(cardIds().length, 2)
    assert.equal(chip('unverified').getAttribute('aria-pressed'), 'true')
    assert.equal(chip('unverified').classList.contains('active'), true)
    chip('unverified').click()
    await tick(120)
    assert.equal(cardIds().length, 3)
    assert.equal(chip('unverified').getAttribute('aria-pressed'), 'false')

    chip('verified').click()
    await tick(120)
    assert.equal(cardIds().length, 1)
    assert.equal(cardIds()[0], 'library/bio-lib/chem-dock')
    assert.equal(chip('verified').getAttribute('aria-pressed'), 'true')
    assert.equal(fetchCatalogCalls.at(-1).verified, true, 'verified filter must request server-side verified=1')
    assert.equal(fetchCatalogCalls.at(-1).tier, undefined, 'verified filter must not send a tier param')
    assert.equal(fetchCatalogCalls.at(-1).unverified, undefined, 'verified filter must not send unverified param')
    assert.equal(fetchCatalogCalls.at(-1).sort, 'score', 'catalog query must forward the current sort')
    chip('verified').click()
    await tick(120)
    assert.equal(cardIds().length, 3)

    // Gap 2: debounced live input filter + description fallback match.
    const queryInput = section.querySelector('[data-dssm-catalog-filter="q"]')
    assert.ok(queryInput)
    queryInput.value = 'zettelkasten'
    fire(queryInput, 'input')
    await tick(30)
    assert.equal(cardIds().length, 3, 'debounced input must not filter before the debounce window')
    await tick(240)
    assert.deepEqual(cardIds(), ['library/note-lib/alpha-notes'], 'live filter must match description text')
    queryInput.value = ''
    fire(queryInput, 'input')
    await tick(260)
    assert.equal(cardIds().length, 3)
    assert.equal(matchesCatalogFilters({ name: 'zeta', description: 'Zettelkasten notes' }, { queryFilter: 'zettelkasten' }), true)
    assert.equal(matchesCatalogFilters({ name: 'zeta', description: 'other text' }, { queryFilter: 'zettelkasten' }), false)

    // Sort by name / tokens.
    const sort = section.querySelector('[data-dssm-catalog-sort="1"]')
    sort.value = 'name'
    triggerChange(sort)
    await tick(80)
    assert.equal(fetchCatalogCalls.at(-1).sort, 'name', 'sort change must forward server-side sort=name')
    assert.deepEqual(cardIds(), [
      'library/note-lib/alpha-notes',
      'library/bio-lib/chem-dock',
      'library/video-lib/story-director',
    ])
    section.querySelector('[data-dssm-catalog-sort="1"]').value = 'tokens'
    triggerChange(section.querySelector('[data-dssm-catalog-sort="1"]'))
    await tick(80)
    assert.equal(fetchCatalogCalls.at(-1).sort, 'tokens', 'sort change must forward server-side sort=tokens')
    assert.deepEqual(cardIds(), [
      'library/note-lib/alpha-notes',
      'library/video-lib/story-director',
      'library/bio-lib/chem-dock',
    ], 'tokens sort must order by tokenCost ascending')
    section.querySelector('[data-dssm-catalog-sort="1"]').value = 'score'
    triggerChange(section.querySelector('[data-dssm-catalog-sort="1"]'))
    await tick(80)

    // Gap 4: toolbar 中文翻译 passes the currently active filters.
    findLibChip('video-lib').click()
    await tick(120)
    const qInput = section.querySelector('[data-dssm-catalog-filter="q"]')
    qInput.value = 'story'
    fire(qInput, 'change')
    await tick(100)
    const catSelect = section.querySelectorAll('select')
      .find((sel) => sel.getAttribute('data-dssm-catalog-filter') === 'category')
    assert.ok(catSelect, 'category select must exist')
    catSelect.value = 'video-story'
    triggerChange(catSelect)
    await tick(100)
    chip('unverified').click()
    await tick(120)
    section.querySelector('[data-dssm-catalog-distill="1"]').click()
    await tick(150)
    const distillPayload = scanCalls.filter((p) => p.distillLlm === true).at(-1)
    assert.ok(distillPayload, 'clicking 中文翻译 must call scanCatalog with distillLlm')
    assert.equal(distillPayload.translate, true)
    assert.equal(distillPayload.category, 'video-story')
    assert.equal(distillPayload.project, 'video-lib')
    assert.equal(distillPayload.q, 'story')
    assert.equal(distillPayload.unverified, true)
    assert.equal('tier' in distillPayload, false)
    assert.equal(distillPayload.refreshGitHub, false)

    // Reset filters, then check Gap 5: 全选本页 always rendered.
    section.querySelector('[data-dssm-catalog-reset="1"]').click()
    await tick(150)
    const bulk = section.querySelector('[data-dssm-catalog-bulk-bar="1"]')
    assert.ok(bulk)
    const selectAll = bulk.querySelector('[data-dssm-catalog-select-all="1"]')
    assert.ok(selectAll, '全选本页 must be rendered even with zero selection')
    assert.equal(selectAll.textContent, '全选本页')
    assert.equal(bulk.querySelector('[data-dssm-catalog-translate-selected="1"]'), null)
    assert.match(bulk.textContent, /已选 0 项/)
    selectAll.click()
    await tick(80)
    const bulkAfter = section.querySelector('[data-dssm-catalog-bulk-bar="1"]')
    assert.ok(bulkAfter.querySelector('[data-dssm-catalog-select-all="1"]'))
    assert.ok(bulkAfter.querySelector('[data-dssm-catalog-translate-selected="1"]'), 'bulk translate appears once items are selected')
    assert.match(bulkAfter.textContent, /已选 3 项/)
    bulkAfter.querySelector('[data-dssm-catalog-select-clear="1"]').click()
    await tick(80)
    assert.ok(section.querySelector('[data-dssm-catalog-bulk-bar="1"]').querySelector('[data-dssm-catalog-select-all="1"]'))
    assert.equal(section.querySelector('[data-dssm-catalog-bulk-bar="1"]').querySelector('[data-dssm-catalog-translate-selected="1"]'), null)

    // Gap 1 + provenance: rating detail fields and honest Chinese summary provenance.
    assert.equal(formatSummaryProvenance('native-zh'), '原生中文')
    assert.equal(formatSummaryProvenance('cockpit-dict'), '词典')
    assert.equal(formatSummaryProvenance('llm'), 'LLM 翻译')
    assert.equal(formatSummaryProvenance('translate'), '机器翻译')
    assert.equal(formatSummaryProvenance('heuristic'), '规则摘取')
    assert.equal(formatSummaryProvenance('user-note'), '人工备注')
    assert.equal(formatSummaryProvenance(''), '')
    assert.equal(formatVerifiedBadge({ rating: { usageStatus: 'verified' } }).label, '已实测')
    assert.equal(formatVerifiedBadge({ rating: { usageStatus: 'unverified' } }).label, '未实测')

    section.querySelector('[data-dssm-catalog-open="library/video-lib/story-director"]').click()
    await tick(120)
    let inspect = section.querySelector('[data-dssm-catalog-inspect="library/video-lib/story-director"]')
    assert.ok(inspect)
    assert.match(inspect.querySelector('[data-dssm-rating-benchmark="1"]').textContent, /video\/rubric-v2/)
    assert.match(inspect.querySelector('[data-dssm-rating-domain-track="1"]').textContent, /video-story/)
    assert.match(inspect.querySelector('[data-dssm-rating-verified-by="1"]').textContent, /none/)
    assert.match(inspect.querySelector('[data-dssm-rating-grant-count="1"]').textContent, /3/)
    const dictProv = inspect.querySelector('[data-dssm-summary-provenance="cockpit-dict"]')
    assert.ok(dictProv, 'dictionary distilled summary must render a provenance tag')
    assert.match(dictProv.textContent, /词典/)
    assert.equal(/LLM 翻译/.test(dictProv.textContent), false, 'dictionary hit must never be labeled LLM 翻译')

    section.querySelector('[data-dssm-catalog-open="library/bio-lib/chem-dock"]').click()
    await tick(120)
    inspect = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
    assert.ok(inspect)
    assert.match(inspect.querySelector('[data-dssm-rating-benchmark="1"]').textContent, /bio\/rubric-v1/)
    assert.match(inspect.querySelector('[data-dssm-rating-domain-track="1"]').textContent, /research-analysis/)
    assert.match(inspect.querySelector('[data-dssm-rating-verified-by="1"]').textContent, /mnemon/)
    assert.match(inspect.querySelector('[data-dssm-rating-grant-count="1"]').textContent, /0/)
    const llmProv = inspect.querySelector('[data-dssm-summary-provenance="llm"]')
    assert.ok(llmProv)
    assert.match(llmProv.textContent, /LLM 翻译/)

    section.querySelector('[data-dssm-catalog-open="library/note-lib/alpha-notes"]').click()
    await tick(120)
    inspect = section.querySelector('[data-dssm-catalog-inspect="library/note-lib/alpha-notes"]')
    assert.ok(inspect)
    const heuristicProv = inspect.querySelector('[data-dssm-summary-provenance="heuristic"]')
    assert.ok(heuristicProv)
    assert.match(heuristicProv.textContent, /规则摘取/)
  } finally {
    dispose()
  }
})

test('Spec 024 Wave 6 gap 7: auto rescan triggers for v1 schema or missing rating.domainTrack and stays safe for legacy doubles', async () => {
  const runCase = async (catalog) => {
    const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
    const section = createElement('div')
    section.className = 'dssm-section'
    body.appendChild(section)
    const scans = []
    const dispose = installSkillsManagerBridge({
      doc,
      root: body,
      MutationObserverImpl: MiniMutationObserver,
      fetchPolicy: async () => ({ ok: true, skills: [], borrowableLibraries: [] }),
      fetchBundles: async () => ({ ok: true, bundles: [] }),
      fetchCatalog: async () => catalog,
      scanCatalog: async (payload) => { scans.push(payload); return { ok: true } },
      onPolicyChanged: () => {},
    })
    await tick(100)
    dispose()
    return scans
  }

  const silent = { refreshGitHub: false, translate: false, distillLlm: false }

  const v2MissingTrack = await runCase({
    ok: true,
    ratingSchemaVersion: 2,
    skills: [{ stableSkillId: 'x/a', name: 'a', rating: { tier: 'A', score: 80, usageStatus: 'unverified' } }],
  })
  assert.equal(v2MissingTrack.length, 1, 'v2 catalog missing rating.domainTrack must trigger one silent rescan')
  assert.deepEqual(v2MissingTrack[0], silent)

  const v2Complete = await runCase({
    ok: true,
    ratingSchemaVersion: 2,
    skills: [{ stableSkillId: 'x/a', name: 'a', rating: { tier: 'A', score: 80, usageStatus: 'unverified', domainTrack: 'general' } }],
  })
  assert.equal(v2Complete.length, 0, 'complete v2 catalog must not rescan')

  const v1 = await runCase({
    ok: true,
    ratingSchemaVersion: 1,
    skills: [{ stableSkillId: 'x/a', name: 'a', rating: { tier: 'A', score: 80, usageStatus: 'unverified', domainTrack: 'general' } }],
  })
  assert.equal(v1.length, 1)
  assert.deepEqual(v1[0], silent)

  const noVersion = await runCase({
    ok: true,
    skills: [{ stableSkillId: 'x/a', name: 'a', rating: { tier: 'A', score: 80, usageStatus: 'unverified' } }],
  })
  assert.equal(noVersion.length, 0, 'legacy doubles without ratingSchemaVersion must not rescan')

  const noRating = await runCase({
    ok: true,
    ratingSchemaVersion: 2,
    skills: [{ stableSkillId: 'x/a', name: 'a' }],
  })
  assert.equal(noRating.length, 0, 'entries without rating must not trigger rescan')

  const notOk = await runCase({
    ok: false,
    unavailable: true,
    ratingSchemaVersion: 1,
    skills: [{ stableSkillId: 'x/a', name: 'a', rating: { tier: 'A', score: 80, usageStatus: 'unverified' } }],
  })
  assert.equal(notOk.length, 0, '404 / ok:false fallback must stay silent')
})

test('Spec 024 build artifact: built lib/client.js includes catalog client & bridge UI', async () => {
  const built = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const decoded = built.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  assert.match(built, /\/dsh-skill-scope\/catalog/)
  assert.match(built, /\/dsh-skill-scope\/catalog\/detail/)
  assert.match(built, /\/dsh-skill-scope\/catalog\/compare/)
  assert.match(built, /\/dsh-skill-scope\/catalog\/feedback/)
  assert.match(built, /\/dsh-skill-scope\/catalog\/scan/)
  assert.match(built, /formatCatalogRatingBadge/)
  assert.match(built, /data-dssm-catalog-peer/)
  assert.ok(decoded.includes('10秒中文速览'))
  assert.ok(decoded.includes('中文翻译'))
  assert.ok(decoded.includes('翻译此卡'))
  assert.ok(decoded.includes('翻译所选'))
  assert.ok(decoded.includes('本轮借用'))
  assert.ok(decoded.includes('会话借用'))
  assert.ok(decoded.includes('撤销借用'))
  assert.ok(!decoded.includes('data-dssm-catalog-cluster-audit'))
  assert.ok(built.includes('data-dssm-catalog-split'))
  assert.ok(built.includes('data-dssm-verified-badge'))
  assert.ok(built.includes('data-dssm-catalog-borrow'))
  assert.ok(decoded.includes('保留主推，其余退回按需'))
  assert.ok(decoded.includes('扫描评级'))
})

test('Spec 024 client: fetchBorrowableSkills preserves ratingTier, ratingScore, usageStatus, oneLiner, and categoryZh', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(
      JSON.stringify({
        ok: true,
        sessionId: 'sess_borrow_rating',
        totalCount: 2,
        truncated: false,
        candidates: [
          {
            stableSkillId: 'bio-lib/scvi-tools',
            name: 'scvi-tools',
            projectName: 'bio-lib',
            description: 'Deep generative modeling for single-cell omics',
            alreadyVisible: false,
            alreadyGranted: false,
            ratingTier: 'S',
            ratingScore: 93,
            usageStatus: 'verified',
            oneLiner: '单细胞组学深度生成模型分析',
            categoryZh: '生信与单细胞',
          },
          {
            stableSkillId: 'bio-lib/legacy-helper',
            name: 'legacy-helper',
            projectName: 'bio-lib',
            description: 'Legacy script helper',
            alreadyVisible: false,
            alreadyGranted: false,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )

    const res = await fetchBorrowableSkills({ sessionId: 'sess_borrow_rating', query: '单细胞' })
    assert.equal(res.ok, true)
    assert.equal(res.items.length, 2)
    assert.equal(res.items[0].ratingTier, 'S')
    assert.equal(res.items[0].ratingScore, 93)
    assert.equal(res.items[0].usageStatus, 'verified')
    assert.equal(res.items[0].oneLiner, '单细胞组学深度生成模型分析')
    assert.equal(res.items[0].categoryZh, '生信与单细胞')
    assert.equal(res.items[1].ratingTier, undefined)
    assert.equal(res.items[1].oneLiner, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Spec 024 hardening: project convergence scope, repeat-click lock, mid-edit catalog controls, stale compare & 404 cleanup', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'project-alpha')
  const mkRow = (name) => {
    const row = createElement('div')
    row.className = 'dssm-skill-row'
    const nameEl = createElement('span')
    nameEl.className = 'dssm-name'
    nameEl.textContent = name
    const actionsEl = createElement('div')
    actionsEl.className = 'dssm-skill-actions'
    row.appendChild(nameEl)
    row.appendChild(actionsEl)
    return row
  }
  const rowPro = mkRow('proj-pro')
  const rowLite = mkRow('proj-lite')
  source.appendChild(rowPro)
  source.appendChild(rowLite)
  section.appendChild(source)
  body.appendChild(section)

  let catalogAvailable = true
  const policyCalls = []
  let releasePolicy
  let policyStartedResolve
  const policyStarted = new Promise((r) => { policyStartedResolve = r })
  const policyBlocked = new Promise((r) => { releasePolicy = r })

  let releaseCompareA
  const compareABlocked = new Promise((r) => { releaseCompareA = r })

  const catalogPayload = {
    ok: true,
    categories: [{ id: 'engineering', labelZh: '工程开发与调试' }],
    skills: [
      {
        stableSkillId: 'project-alpha/proj-pro',
        name: 'proj-pro',
        source: 'project-dsh',
        projectName: 'alpha-app',
        categoryId: 'engineering',
        categoryZh: '工程开发与调试',
        clusterId: 'proj-cluster',
        rating: { tier: 'S', score: 90, usageStatus: 'verified' },
        summaryZh: { oneLiner: '项目主推技能' },
      },
      {
        stableSkillId: 'project-alpha/proj-lite',
        name: 'proj-lite',
        source: 'project-dsh',
        projectName: 'alpha-app',
        categoryId: 'engineering',
        categoryZh: '工程开发与调试',
        clusterId: 'proj-cluster',
        rating: { tier: 'B', score: 65, usageStatus: 'unverified' },
        summaryZh: { oneLiner: '项目轻量技能' },
      },
    ],
    clusters: {
      'proj-cluster': {
        clusterId: 'proj-cluster',
        titleZh: '项目同类组',
        recommendedId: 'project-alpha/proj-pro',
        members: [
          { stableSkillId: 'project-alpha/proj-pro', name: 'proj-pro', source: 'project-dsh', projectName: 'alpha-app', role: 'leader', tier: 'S', score: 90 },
          { stableSkillId: 'project-alpha/proj-lite', name: 'proj-lite', source: 'project-dsh', projectName: 'alpha-app', role: 'alternative', tier: 'B', score: 65 },
        ],
      },
    },
  }

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [
        { stableSkillId: 'project-alpha/proj-pro', name: 'proj-pro', source: 'project-dsh', projectName: 'alpha-app', scopeLayer: 'project', invocation: { modelInvocable: true } },
        { stableSkillId: 'project-alpha/proj-lite', name: 'proj-lite', source: 'project-dsh', projectName: 'alpha-app', scopeLayer: 'project', invocation: { modelInvocable: true } },
      ],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async () => (catalogAvailable ? catalogPayload : { ok: false, unavailable: true, skills: [] }),
    fetchCatalogCompare: async () => {
      await compareABlocked
      return {
        ok: true,
        cluster: catalogPayload.clusters['proj-cluster'],
        comparisons: [{
          source: { stableSkillId: 'project-alpha/proj-pro', name: 'proj-pro', rating: { tier: 'S', score: 90 }, tokenCost: 500, presentRoles: ['rules'] },
          target: { stableSkillId: 'project-alpha/proj-lite', name: 'proj-lite', rating: { tier: 'B', score: 65 }, tokenCost: 200, presentRoles: [] },
          diff: { comparison: { status: 'changed' }, structure: { status: 'changed', counts: { added: 0, removed: 1, modified: 0, unchanged: 0 }, sections: [{ title: 'Rules', status: 'removed' }] }, content: { status: 'unchanged', counts: { added: 0, removed: 0, modified: 0, unchanged: 0 }, sections: [] } },
        }],
      }
    },
    setPolicy: async (payload) => {
      policyCalls.push(payload)
      policyStartedResolve()
      await policyBlocked
      return { ok: true }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(70)

    // Open inspect card on proj-pro and start slow compare
    rowPro.querySelector('[data-dssm-catalog-inspect-btn="project-alpha/proj-pro"]').click()
    await tick(40)
    section.querySelector('[data-dssm-catalog-tab="compare"]').click()
    await tick(40)

    // Verify member scope label renders before converging
    const inspectCard = section.querySelector('.dssm-catalog-inspect')
    assert.match(inspectCard.textContent, /项目策略\(alpha-app\)/)

    // Switch to proj-lite overview BEFORE delayed compare resolves -> late compare must be discarded
    rowLite.querySelector('[data-dssm-catalog-inspect-btn="project-alpha/proj-lite"]').click()
    await tick(40)
    releaseCompareA()
    await tick(40)
    assert.equal(section.querySelector('[data-dssm-catalog-compare-item]'), null, 'stale compare response must be discarded')

    // Type bundle draft in drawer input -> filter & status still update live while form stays intact
    const idInput = section.querySelector('.dssm-scope-input')
    assert.ok(idInput)
    idInput.value = 'my-draft'
    const tierSelect = section.querySelector('[data-dssm-catalog-filter="tier"]')
    tierSelect.value = 'unverified'
    for (const cb of tierSelect.listeners.get('change') ?? []) {
      cb({ target: tierSelect, currentTarget: tierSelect, stopPropagation() {} })
    }
    await tick(40)
    assert.equal(idInput.value, 'my-draft', 'typed draft survives filter update')
    assert.equal(rowPro.getAttribute('data-dssm-catalog-hidden'), '1', 'tier filter still updates live mid-edit')

    // Switch back to compare on proj-pro and test repeat-click disable + projectName scoping + first status message mid-edit
    section.querySelector('[data-dssm-catalog-tab="compare"]').click()
    await tick(40)
    const convergeBtn = section.querySelector('[data-dssm-catalog-converge="proj-cluster"]')
    assert.ok(convergeBtn)
    convergeBtn.click()
    await policyStarted
    await tick(20)
    const liveConvergeBtn = section.querySelector('[data-dssm-catalog-converge="proj-cluster"]')
    assert.equal(liveConvergeBtn.disabled, true, 'converge button must disable while batch runs')
    liveConvergeBtn.click()
    await tick(20)
    assert.equal(policyCalls.length, 1, 'repeat click must not launch duplicate batch')
    assert.equal(policyCalls[0].projectName, 'alpha-app', 'project skill convergence must scope to projectName')

    // First status message renders even mid-edit when drawer-status did not exist yet
    const statusEl = section.querySelector('[data-dssm-scope-bridge="drawer-status"]')
    assert.ok(statusEl, 'first status node must appear even when drawer has typed draft')

    releasePolicy()
    await tick(60)

    // Confirmed 404 / unavailable clears old catalog enrichment badges
    catalogAvailable = false
    const refreshBtns = section.querySelectorAll('.dssm-scope-btn')
    const refreshBtn = refreshBtns.find((b) => b.textContent === '刷新策略')
    assert.ok(refreshBtn)
    refreshBtn.click()
    await tick(70)
    assert.equal(rowPro.querySelector('.dssm-catalog-tier'), null, 'stale catalog badge cleared on 404/unavailable')
    assert.equal(section.querySelector('[data-dssm-catalog-inspect-btn]'), null)
  } finally {
    dispose()
  }
})

test('Spec 024 hub & perf: unified card panel, domain borrow groups, scan error recovery, and zero-spin closed observer', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()

  let policyCalls = 0
  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => {
      policyCalls += 1
      return {
        ok: true,
        skills: [
          { stableSkillId: 'bio-lib/rna-seq', name: 'rna-seq', projectName: 'bio-lib', scopeLayer: 'library', source: 'library', invocation: { modelInvocable: false } },
          { stableSkillId: 'user-dsh/writer', name: 'writer', scopeLayer: 'global', invocation: { modelInvocable: true } },
        ],
        borrowableLibraries: [
          { name: 'bio-lib', count: 12 },
          { name: 'film-lib', count: 8 },
        ],
      }
    },
    fetchBundles: async () => ({
      ok: true,
      bundles: [
        { id: 'bio-core', label: '@生信主流程', skills: ['bio-lib/rna-seq'] },
        { id: 'efficiency-spreadsheet-baseline', label: '@效率表格基线', skills: ['user-dsh/writer'] },
      ],
    }),
    fetchCatalog: async () => ({
      ok: true,
      categories: [{ id: 'docs-writing', labelZh: '文档写作' }],
      skills: [
        {
          stableSkillId: 'user-dsh/writer',
          name: 'writer',
          categoryId: 'docs-writing',
          categoryZh: '文档写作',
          tokenCost: 420,
          rating: { tier: 'A', score: 85, usageStatus: 'unverified' },
          summaryZh: { oneLiner: '文档结构化写作助手' },
        },
      ],
      clusters: {},
    }),
    scanCatalog: async () => ({ ok: false, error: '扫描超时（30秒）' }),
    onPolicyChanged: () => {},
  })

  try {
    // 1. Settings closed: chat token mutations on body must NOT spin or probe
    const chatBox = createElement('div')
    body.appendChild(chatBox)
    for (let i = 0; i < 4; i += 1) {
      const msg = createElement('span')
      msg.textContent = `tok-${i}`
      chatBox.appendChild(msg)
    }
    await tick(50)
    assert.equal(policyCalls, 0, 'closed Settings must never probe on unrelated body mutations')

    // 2. Mount .dssm-section & open drawer -> unified card panel, domain borrow groups, and bundle groups render
    const section = createElement('div')
    section.className = 'dssm-section'
    body.appendChild(section)
    await tick(80)
    assert.equal(policyCalls, 1)

    const drawerHead = section.querySelector('.dssm-scope-drawer-head')
    assert.ok(drawerHead)
    drawerHead.click()
    await tick(50)

    const panel = section.querySelector('[data-dssm-catalog-cards-panel="1"]')
    assert.ok(panel, 'unified catalog card panel should render inside drawer')
    assert.ok(panel.querySelector('[data-dssm-catalog-card="user-dsh/writer"]'))
    assert.ok(section.querySelectorAll('.dssm-catalog-lib-group').length === 2, 'borrowable libraries grouped by domain')

    // 3. Zero-hit filter shows reset button and restores cards on click
    const tierSelect = section.querySelector('[data-dssm-catalog-filter="tier"]')
    tierSelect.value = 'S'
    for (const cb of tierSelect.listeners.get('change') ?? []) {
      cb({ target: tierSelect, currentTarget: tierSelect, stopPropagation() {} })
    }
    await tick(40)
    const resetBtn = section.querySelector('[data-dssm-catalog-reset="1"]')
    assert.ok(resetBtn, 'reset filter button should appear when filters active')
    resetBtn.click()
    await tick(40)
    assert.ok(section.querySelector('[data-dssm-catalog-card="user-dsh/writer"]'), 'cards restored after reset')

    // 4. Failed scan clears scanning state cleanly and shows top status error
    const scanBtn = section.querySelector('[data-dssm-catalog-scan="1"]')
    scanBtn.click()
    await tick(60)
    assert.equal(section.querySelector('[data-dssm-catalog-scan="1"]').disabled, false, 'scan button must unlock on failure')
    assert.match(section.querySelector('[data-dssm-catalog-top-status="1"]').textContent, /扫描超时/)
  } finally {
    dispose()
  }
})

test('Spec 024 race fixes: feedback updates cluster leader for convergence and post-scan refresh bypasses pre-scan GET', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'dsh')
  const mkRow = (name) => {
    const r = createElement('div')
    r.className = 'dssm-skill-row'
    const n = createElement('span')
    n.className = 'dssm-name'
    n.textContent = name
    r.appendChild(n)
    return r
  }
  const rowA = mkRow('skill-a')
  const rowB = mkRow('skill-b')
  source.appendChild(rowA)
  source.appendChild(rowB)
  section.appendChild(source)
  body.appendChild(section)

  let releaseStaleGet
  const staleGetGate = new Promise((r) => { releaseStaleGet = r })
  let catalogVersion = 1
  let getCalls = 0
  const policyCalls = []

  const makeCatalog = (ver) => ({
    ok: true,
    categories: [{ id: 'engineering', labelZh: '工程开发' }],
    skills: [
      { stableSkillId: 'user-dsh/skill-a', name: 'skill-a', categoryId: 'engineering', clusterId: 'c1', rating: { tier: 'A', score: 85, usageStatus: 'verified' }, summaryZh: { oneLiner: `v${ver}-a` } },
      { stableSkillId: 'user-dsh/skill-b', name: 'skill-b', categoryId: 'engineering', clusterId: 'c1', rating: { tier: 'B', score: 70, usageStatus: 'unverified' }, summaryZh: { oneLiner: `v${ver}-b` } },
    ],
    clusters: {
      c1: {
        clusterId: 'c1',
        titleZh: 'c1',
        recommendedId: 'user-dsh/skill-a',
        members: [
          { stableSkillId: 'user-dsh/skill-a', name: 'skill-a', role: 'leader', tier: 'A', score: 85 },
          { stableSkillId: 'user-dsh/skill-b', name: 'skill-b', role: 'alternative', tier: 'B', score: 70 },
        ],
      },
    },
  })

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [
        { stableSkillId: 'user-dsh/skill-a', name: 'skill-a', scopeLayer: 'global', invocation: { modelInvocable: true } },
        { stableSkillId: 'user-dsh/skill-b', name: 'skill-b', scopeLayer: 'global', invocation: { modelInvocable: true } },
      ],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async () => {
      getCalls += 1
      if (getCalls === 2) {
        // Stale GET started right before scan completes
        await staleGetGate
        return makeCatalog(1)
      }
      return makeCatalog(catalogVersion)
    },
    fetchCatalogDetail: async ({ id }) => {
      const cat = makeCatalog(catalogVersion)
      return {
        ok: true,
        id,
        skill: cat.skills.find((s) => s.stableSkillId === id) ?? cat.skills[0],
        cluster: cat.clusters.c1,
        similarPeers: [],
      }
    },
    submitCatalogFeedback: async () => ({
      ok: true,
      userFeedback: { upvotes: 2, downvotes: 0, pinned: true },
      rating: { tier: 'S', score: 96, usageStatus: 'verified' },
      cluster: {
        clusterId: 'c1',
        titleZh: 'c1',
        recommendedId: 'user-dsh/skill-b',
        members: [
          { stableSkillId: 'user-dsh/skill-b', name: 'skill-b', role: 'leader', tier: 'S', score: 96 },
          { stableSkillId: 'user-dsh/skill-a', name: 'skill-a', role: 'alternative', tier: 'A', score: 85 },
        ],
      },
    }),
    scanCatalog: async () => {
      catalogVersion = 2
      return { ok: true, scannedCount: 2, updatedCount: 2, clusterCount: 1 }
    },
    setPolicy: async (payload) => {
      policyCalls.push(payload)
      return { ok: true }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    // Pin skill-b -> server promotes skill-b to cluster leader -> converge must demote skill-a, NOT skill-b
    rowB.querySelector('[data-dssm-catalog-inspect-btn="user-dsh/skill-b"]').click()
    await tick(40)
    section.querySelector('[data-dssm-catalog-feedback="pin"]').click()
    await tick(40)
    section.querySelector('[data-dssm-catalog-tab="compare"]').click()
    await tick(40)
    section.querySelector('[data-dssm-catalog-converge="c1"]').click()
    await tick(40)
    assert.equal(policyCalls.length, 1)
    assert.equal(policyCalls[0].stableSkillId, 'user-dsh/skill-a', 'new leader skill-b must be kept and old leader skill-a demoted')

    // Start a slow pre-scan GET via 刷新策略, then run 扫描评级 while that GET is still in flight
    section.querySelectorAll('.dssm-scope-btn').find((b) => b.textContent === '刷新策略').click()
    await tick(10)
    section.querySelector('[data-dssm-catalog-scan="1"]').click()
    await tick(20)
    releaseStaleGet()
    await tick(60)
    assert.match(rowA.querySelector('[data-dssm-scope-bridge="oneliner"]').textContent, /v2-a/, 'post-scan refresh must bypass stale pre-scan GET and render v2')
  } finally {
    dispose()
  }
})

test('SDD-025 UI: clickable library chips, non-destructive slot updates, four-dim rating basis, no 一句话定位, and peer matrix without cluster', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  body.appendChild(section)

  const seenCatalogFilters = []
  const seenScanPayloads = []
  const seenCompareCalls = []

  const skillsData = [
    {
      stableSkillId: 'library/bio-lib-2/pathway-a',
      name: 'pathway-a',
      source: 'library',
      projectName: 'bio-lib-2',
      categoryId: 'research-analysis',
      categoryZh: '科研与数据分析',
      tokenCost: 420,
      clusterId: null,
      rating: {
        tier: 'B',
        score: 84,
        sourceScore: 84,
        usageStatus: 'unverified',
        breakdown: { trigger: 26, actionability: 22, conciseness: 20, verification: 16 },
        reasons: ['触发与边界 26/30', '未实测验证（评级封顶 B 级）'],
      },
      summaryZh: {
        corePurpose: '做通路富集分析与图谱输出',
        usageBoundary: '适用：差异基因分析；慎用：无背景基因集时',
        expectedOutput: 'TSV 富集表与出版级矢量图',
        prereqsAndCost: '约 420 tokens · 无脚本依赖',
        philosophyTag: '强流程·带验收门禁',
      },
    },
    {
      stableSkillId: 'library/cadd-lib/dock-a',
      name: 'dock-a',
      source: 'library',
      projectName: 'cadd-lib',
      categoryId: 'research-analysis',
      categoryZh: '科研与数据分析',
      tokenCost: 680,
      clusterId: null,
      rating: { tier: 'B', score: 75, usageStatus: 'unverified' },
      summaryZh: { corePurpose: '分子对接打分工具' },
    },
  ]

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [
        { stableSkillId: 'library/bio-lib-2/pathway-a', name: 'pathway-a', scopeLayer: 'library', source: 'library', projectName: 'bio-lib-2', invocation: { modelInvocable: false } },
        { stableSkillId: 'library/cadd-lib/dock-a', name: 'dock-a', scopeLayer: 'library', source: 'library', projectName: 'cadd-lib', invocation: { modelInvocable: false } },
      ],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async (filters) => {
      seenCatalogFilters.push(filters ?? {})
      const list = filters?.project
        ? skillsData.filter((s) => s.projectName === filters.project)
        : skillsData
      return {
        ok: true,
        totalCount: 2,
        filteredCount: list.length,
        categories: [{ id: 'research-analysis', labelZh: '科研与数据分析' }],
        skills: list,
        clusters: {},
      }
    },
    fetchCatalogDetail: async ({ id }) => ({
      ok: true,
      id,
      skill: skillsData[0],
      cluster: null,
      similarPeers: [
        {
          stableSkillId: 'library/cadd-lib/dock-a',
          name: 'dock-a',
          projectName: 'cadd-lib',
          tokenCost: 680,
          rating: { tier: 'B', score: 75, usageStatus: 'unverified' },
          diffSummaryZh: '工程分 -9 · 多 ~260 tok',
          declaredResourcesCount: 1,
          presentRoles: ['trigger', 'verification'],
        },
      ],
    }),
    fetchCatalogCompare: async (params) => {
      seenCompareCalls.push(params)
      return { ok: true, mode: 'peers', comparisons: [] }
    },
    scanCatalog: async (payload) => {
      seenScanPayloads.push(payload)
      return { ok: true, scannedCount: 2, updatedCount: 1, clusterCount: 0, distill: { distilledCount: 1 } }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(40)

    const drawerBodyBefore = section.querySelector('[data-dssm-scope-bridge="drawer-body"]')
    assert.ok(drawerBodyBefore)

    // 1. Bottom library badges are interactive <button>s and preserve drawerBody reference
    const bioBtn = section.querySelector('[data-dssm-lib-filter="bio-lib-2"]')
    assert.ok(bioBtn)
    assert.equal(bioBtn.tagName, 'BUTTON')
    bioBtn.click()
    await tick(50)
    assert.equal(seenCatalogFilters.at(-1)?.project, 'bio-lib-2')
    assert.ok(section.querySelector('[data-dssm-catalog-project-hint="1"]'))
    assert.equal(section.querySelector('[data-dssm-scope-bridge="drawer-body"]'), drawerBodyBefore, 'filtering must not destroy/rebuild drawer body')

    // 2. Open inspect card -> 4-dim bars + explicit reasons + NO 一句话定位
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/pathway-a"]').querySelector('button').click()
    await tick(50)
    assert.equal(section.querySelectorAll('[data-dssm-rating-dim]').length, 4)
    assert.match(section.querySelector('[data-dssm-rating-reasons="1"]').textContent, /未实测验证（评级封顶 B 级）/)
    assert.equal(section.querySelector('[data-dssm-catalog-inspect]').textContent.includes('一句话定位'), false)

    // 3. Compare tab renders peer matrix even when clusterId === null
    section.querySelector('[data-dssm-catalog-tab="compare"]').click()
    await tick(50)
    assert.equal(seenCompareCalls.at(-1)?.id, 'library/bio-lib-2/pathway-a')
    assert.ok(section.querySelector('[data-dssm-peer-table="1"]'))
    assert.ok(section.querySelector('[data-dssm-catalog-peer="library/cadd-lib/dock-a"]'))

    // 4. 中文翻译 button invokes distillLlm scan with translate fallback enabled and v2 batch size
    section.querySelector('[data-dssm-catalog-distill="1"]').click()
    await tick(50)
    assert.equal(seenScanPayloads.at(-1)?.distillLlm, true)
    assert.equal(seenScanPayloads.at(-1)?.translate, true)
    assert.equal(seenScanPayloads.at(-1)?.refreshGitHub, false)
    assert.equal(seenScanPayloads.at(-1)?.maxDistill, 24)
    assert.equal(seenScanPayloads.at(-1)?.distillBatchSize, 4)
    assert.equal(seenScanPayloads.at(-1)?.distillCursor, 0)
  } finally {
    dispose()
  }
})

test('SDD-025 hardening: >60 pagination, matchedIds native-row retention, rapid library race, detail feedback sync, focus retention, and off-page peer baseline', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'

  const makeRow = (sourceKey, name) => {
    const src = createElement('div')
    src.className = 'dssm-source'
    src.setAttribute('data-source-key', sourceKey)
    const row = createElement('div')
    row.className = 'dssm-skill-row'
    const n = createElement('span')
    n.className = 'dssm-name'
    n.textContent = name
    row.appendChild(n)
    src.appendChild(row)
    section.appendChild(src)
    return row
  }

  // Row A shares a bare name with bio-lib-2's on-page skill, but belongs to other-lib (must hide under bio-lib-2 filter)
  const rowSameNameOtherLib = makeRow('other-lib', 'shared-skill')
  // Row B belongs to bio-lib-2 and sits on page 2 (offset 60): must STAY visible when bio-lib-2 filter is active via matchedIds
  const rowOffPageBio = makeRow('bio-lib-2', 'offpage-bio')
  const rowCadd65 = makeRow('cadd-lib', 'skill-65')
  body.appendChild(section)

  const allSkills = Array.from({ length: 70 }, (_, idx) => {
    const isBio = idx < 65
    const projectName = isBio ? 'bio-lib-2' : 'cadd-lib'
    const name = idx === 0
      ? 'shared-skill'
      : (idx === 62 ? 'offpage-bio' : `skill-${String(idx).padStart(2, '0')}`)
    return {
      stableSkillId: `library/${projectName}/${name}`,
      name,
      source: 'library',
      projectName,
      categoryId: 'research-analysis',
      categoryZh: '科研与数据分析',
      tokenCost: 400 + idx,
      clusterId: null,
      rating: {
        tier: 'B',
        score: 82,
        sourceScore: 82,
        usageStatus: 'unverified',
        capApplied: 'unverified_cap_B',
        breakdown: { trigger: 26, actionability: 22, conciseness: 20, verification: 14 },
        reasons: ['未实测验证（评级封顶 B 级）'],
      },
      summaryZh: {
        corePurpose: `${name} 中文用途`,
        usageBoundary: '适用：科研分析',
        expectedOutput: 'TSV 与矢量图',
        prereqsAndCost: '约 400 tokens',
      },
    }
  })

  let releaseSlowBio = null
  let holdSlowBio = false
  let releaseSlowCadd = null
  let holdSlowCadd = false
  let distilledSkill0 = false
  let releaseScanGate = null
  let holdDetailOnce = false
  let releaseSlowDetail = null
  let detailCalls = 0
  let holdSlowFeedback = false
  let releaseSlowFeedback = null
  const seenCompareIds = []

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: [
        { stableSkillId: 'library/other-lib/shared-skill', name: 'shared-skill', scopeLayer: 'library', source: 'library', projectName: 'other-lib', invocation: { modelInvocable: false } },
        { stableSkillId: 'library/bio-lib-2/offpage-bio', name: 'offpage-bio', scopeLayer: 'library', source: 'library', projectName: 'bio-lib-2', invocation: { modelInvocable: false } },
        { stableSkillId: 'library/cadd-lib/skill-65', name: 'skill-65', scopeLayer: 'library', source: 'library', projectName: 'cadd-lib', invocation: { modelInvocable: false } },
      ],
    }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    fetchCatalog: async (filters = {}) => {
      if (holdSlowBio && filters.project === 'bio-lib-2') {
        await new Promise((r) => { releaseSlowBio = r })
      }
      if (holdSlowCadd && filters.project === 'cadd-lib') {
        await new Promise((r) => { releaseSlowCadd = r })
      }
      const project = String(filters.project ?? '').trim()
      const tier = String(filters.tier ?? '').trim()
      const filtered = allSkills.filter((s) => {
        if (project && s.projectName !== project) return false
        if (tier && s.rating?.tier !== tier) return false
        return true
      })
      const offset = Number.isFinite(Number(filters.offset)) ? Number(filters.offset) : 0
      const limit = Number.isFinite(Number(filters.limit)) && Number(filters.limit) > 0 ? Number(filters.limit) : 60
      const page = filtered.slice(offset, offset + limit)
      const hasFilter = Boolean(project || tier || filters.category || filters.q || filters.unverified || filters.clusterAudit)
      return {
        ok: true,
        totalCount: allSkills.length,
        filteredCount: filtered.length,
        categories: [{ id: 'research-analysis', labelZh: '科研与数据分析' }],
        skills: page,
        clusters: {},
        paging: {
          offset,
          limit,
          returned: page.length,
          filteredCount: filtered.length,
          hasMore: offset + page.length < filtered.length,
          paged: true,
        },
        hasMore: offset + page.length < filtered.length,
        ...(hasFilter ? { matchedIds: filtered.map((s) => s.stableSkillId) } : {}),
      }
    },
    fetchCatalogDetail: async ({ id }) => {
      detailCalls += 1
      if (holdDetailOnce && detailCalls === 1) {
        holdDetailOnce = false
        await new Promise((r) => { releaseSlowDetail = r })
      }
      const found = allSkills.find((s) => s.stableSkillId === id) ?? allSkills[0]
      const peer = allSkills[66] // off-page cadd-lib skill
      const skillCopy = {
        ...found,
        ...(distilledSkill0 && found.stableSkillId === 'library/bio-lib-2/shared-skill'
          ? { summaryZh: { ...found.summaryZh, corePurpose: '最新蒸馏中文摘要', distilledBy: 'llm', translated: true } }
          : {}),
        ...(found.stableSkillId === 'library/cadd-lib/skill-65'
          ? { rating: { tier: 'B', score: 68, sourceScore: 68, usageStatus: 'unverified', capApplied: null, reasons: ['自然 B 级'] } }
          : {}),
        ...(found.stableSkillId === 'library/bio-lib-2/skill-01'
          ? { summaryZh: { ...found.summaryZh, corePurpose: 'B卡完整详情摘要' } }
          : {}),
      }
      return {
        ok: true,
        id: found.stableSkillId,
        skill: skillCopy,
        cluster: found.stableSkillId === 'library/cadd-lib/skill-66'
          ? {
              clusterId: 'offpage-c',
              titleZh: '页外簇',
              recommendedId: 'library/cadd-lib/skill-66',
              members: [
                { stableSkillId: 'library/cadd-lib/skill-66', name: 'skill-66', role: 'leader', tier: 'B', score: 82 },
                { stableSkillId: 'library/cadd-lib/skill-65', name: 'skill-65', role: 'alternative', tier: 'B', score: 68 },
              ],
            }
          : null,
        similarPeers: [
          {
            ...peer,
            diffSummaryZh: '同领域近邻',
          },
        ],
      }
    },
    fetchCatalogCompare: async (params) => {
      seenCompareIds.push(params.id)
      return { ok: true, mode: 'peers', comparisons: [] }
    },
    scanCatalog: async (payload = {}) => {
      if (payload.distillLlm === true) {
        distilledSkill0 = true
        return { ok: true, scannedCount: allSkills.length, updatedCount: 1, clusterCount: 0, distill: { distilledCount: 1, remainingCount: 0 } }
      }
      await new Promise((r) => { releaseScanGate = r })
      return { ok: true, scannedCount: allSkills.length, updatedCount: 0, clusterCount: 0 }
    },
    submitCatalogFeedback: async () => {
      if (holdSlowFeedback) {
        holdSlowFeedback = false
        await new Promise((r) => { releaseSlowFeedback = r })
      }
      return {
        ok: true,
        userFeedback: { upvotes: 1, downvotes: 0, pinned: true },
        rating: {
          tier: 'A',
          score: 86,
          sourceScore: 82,
          feedbackScore: 95,
          usageStatus: 'unverified',
          capApplied: null,
          breakdown: { trigger: 26, actionability: 22, conciseness: 20, verification: 14 },
          reasons: ['用户置顶提升为 A 级'],
        },
      }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(40)

    // 1. Pagination >60: page 1 -> next page -> prev page
    assert.ok(section.querySelector('[data-dssm-catalog-pager="1"]'))
    assert.match(section.querySelector('.dssm-catalog-pager-label').textContent, /第 1 \/ 2 页/)
    section.querySelector('[data-dssm-catalog-next-page="1"]').click()
    await tick(50)
    assert.match(section.querySelector('.dssm-catalog-pager-label').textContent, /第 2 \/ 2 页/)
    assert.ok(section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/offpage-bio"]'))
    section.querySelector('[data-dssm-catalog-prev-page="1"]').click()
    await tick(50)
    assert.match(section.querySelector('.dssm-catalog-pager-label').textContent, /第 1 \/ 2 页/)

    // 2. matchedIds keeps off-page bio-lib-2 row visible and hides same-named row from other-lib
    section.querySelector('[data-dssm-lib-filter="bio-lib-2"]').click()
    await tick(50)
    assert.equal(rowSameNameOtherLib.getAttribute('data-dssm-catalog-hidden'), '1')
    assert.equal(rowOffPageBio.getAttribute('data-dssm-catalog-hidden'), null)

    // Clear library filter
    section.querySelector('[data-dssm-catalog-project-clear="1"]').click()
    await tick(50)
    assert.equal(section.querySelector('[data-dssm-catalog-project-hint="1"]'), null)

    // 3. Rapid library switch: A (slow) -> B (fast), late A response must be discarded
    holdSlowBio = true
    section.querySelector('[data-dssm-lib-filter="bio-lib-2"]').click()
    await tick(10)
    section.querySelector('[data-dssm-lib-filter="cadd-lib"]').click()
    await tick(50)
    assert.match(section.querySelector('[data-dssm-catalog-project-hint="1"]').textContent, /cadd-lib/)
    assert.ok(section.querySelector('[data-dssm-catalog-card="library/cadd-lib/skill-65"]'), 'cadd-lib card must render')
    assert.equal(section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]'), null, 'bio-lib-2 card must not render under cadd-lib')
    assert.equal(rowOffPageBio.getAttribute('data-dssm-catalog-hidden'), '1', 'bio-lib-2 native row must hide under cadd-lib')
    assert.equal(rowCadd65.getAttribute('data-dssm-catalog-hidden'), null, 'cadd-lib native row must remain visible')
    holdSlowBio = false
    releaseSlowBio?.()
    await tick(50)
    assert.match(section.querySelector('[data-dssm-catalog-project-hint="1"]').textContent, /cadd-lib/, 'late bio-lib-2 probe must not overwrite cadd-lib')
    assert.ok(section.querySelector('[data-dssm-catalog-card="library/cadd-lib/skill-65"]'), 'late bio-lib-2 response must not overwrite cadd-lib cards')
    assert.equal(section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]'), null, 'late bio-lib-2 response must not re-inject bio-lib-2 cards')
    assert.equal(rowOffPageBio.getAttribute('data-dssm-catalog-hidden'), '1', 'late bio-lib-2 matchedIds must not unhide bio-lib-2 row')
    assert.equal(rowCadd65.getAttribute('data-dssm-catalog-hidden'), null, 'late bio-lib-2 matchedIds must not hide cadd-lib row')

    // 4. Focus preservation across filter change inside catalogSlot
    const tierSelect = section.querySelector('[data-dssm-catalog-filter="tier"]')
    tierSelect.focus()
    assert.equal(doc.activeElement, tierSelect)
    tierSelect.value = 'B'
    for (const cb of tierSelect.listeners.get('change') ?? []) {
      cb({ target: tierSelect, currentTarget: tierSelect, stopPropagation() {} })
    }
    await tick(50)
    assert.equal(doc.activeElement?.getAttribute?.('data-dssm-catalog-filter'), 'tier', 'focus should be restored to tier select')

    // Clear filters back to full view
    section.querySelector('[data-dssm-catalog-reset="1"]').click()
    await tick(50)

    // 5. Feedback on open detailData.skill lifts unverified_cap_B immediately
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]').querySelector('button').click()
    await tick(50)
    assert.ok(section.querySelector('[data-dssm-rating-cap="unverified_cap_B"]'))
    section.querySelector('[data-dssm-catalog-feedback="pin"]').click()
    await tick(50)
    assert.equal(section.querySelector('[data-dssm-rating-cap="unverified_cap_B"]'), null, 'detailData.skill must reflect lifted cap immediately after feedback')
    assert.match(section.querySelector('[data-dssm-rating-panel]').querySelector('.dssm-catalog-tier').textContent, /\[A\] 86分/)

    // 6. Clicking an off-page peer in matrix switches baseline and sends compare?id=<peerId>
    //    AND off-page cluster from detailData.cluster renders converge button even when catalog.clusters is empty
    section.querySelector('[data-dssm-catalog-tab="compare"]').click()
    await tick(50)
    const peerBtn = section.querySelector('[data-dssm-catalog-peer="library/cadd-lib/skill-66"]')
    assert.ok(peerBtn)
    peerBtn.click()
    await tick(50)
    assert.equal(seenCompareIds.at(-1), 'library/cadd-lib/skill-66')
    assert.equal(section.querySelector('[data-dssm-catalog-inspect]').getAttribute('data-dssm-catalog-inspect'), 'library/cadd-lib/skill-66')
    assert.ok(section.querySelector('[data-dssm-catalog-converge="offpage-c"]'), 'off-page cluster from detailData.cluster must render convergence UI')

    // 7. Natural B-tier (capApplied: null) and legacy missing-score B-tier must NOT claim unverified_cap_B
    assert.equal(isUnverifiedCapApplied({ rating: { tier: 'B', usageStatus: 'unverified' } }), false)
    assert.equal(isUnverifiedCapApplied({ rating: { tier: 'B', score: 68, usageStatus: 'unverified', capApplied: null } }), false)
    section.querySelector('[data-dssm-lib-filter="cadd-lib"]').click()
    await tick(50)
    section.querySelector('[data-dssm-catalog-card="library/cadd-lib/skill-65"]').querySelector('button').click()
    await tick(50)
    assert.equal(section.querySelector('[data-dssm-rating-cap="unverified_cap_B"]'), null, 'natural B-tier with capApplied:null must not show cap badge')

    // 8. Open detailData refreshes after 中文补全 AND 中文补全 is NOT disabled while 扫描评级 is running
    section.querySelector('[data-dssm-catalog-project-clear="1"]').click()
    await tick(50)
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]').querySelector('button').click()
    await tick(50)
    section.querySelector('[data-dssm-catalog-scan="1"]').click()
    await tick(20)
    assert.equal(section.querySelector('[data-dssm-catalog-distill="1"]').disabled, false, '中文补全 must stay enabled during 扫描评级')
    section.querySelector('[data-dssm-catalog-distill="1"]').click()
    await tick(60)
    assert.match(section.querySelector('[data-dssm-catalog-inspect]').textContent, /最新蒸馏中文摘要/, 'open inspect card must refresh detailData after distillation')
    releaseScanGate?.()
    await tick(40)

    // 9. Voting while fetchCatalogDetail is still in flight triggers detail re-fetch after vote
    detailCalls = 0
    holdDetailOnce = true
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/skill-01"]').querySelector('button').click()
    await tick(15)
    section.querySelector('[data-dssm-catalog-feedback="pin"]').click()
    await tick(60)
    releaseSlowDetail?.()
    await tick(40)
    assert.ok(detailCalls >= 2, 'voting before detail returns must re-fetch detail rather than leaving slim card')

    // 10. Late feedback on card A must NOT cancel or discard in-flight detail GET for card B
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]').querySelector('button').click()
    await tick(40)
    holdSlowFeedback = true
    section.querySelector('[data-dssm-catalog-feedback="upvote"]').click()
    await tick(10)
    holdDetailOnce = true
    detailCalls = 0
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/skill-01"]').querySelector('button').click()
    await tick(15)
    releaseSlowFeedback?.()
    await tick(30)
    releaseSlowDetail?.()
    await tick(50)
    assert.match(section.querySelector('[data-dssm-catalog-inspect]').textContent, /B卡完整详情摘要/, 'late feedback for card A must not discard card B detail')

    // 11. Feedback on old card while library-switch GET is in flight must not lose new library results
    section.querySelector('[data-dssm-lib-filter="bio-lib-2"]').click()
    await tick(50)
    assert.ok(section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]'))
    section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]').querySelector('button').click()
    await tick(40)
    holdSlowCadd = true
    section.querySelector('[data-dssm-lib-filter="cadd-lib"]').click()
    await tick(15)
    holdSlowFeedback = true
    section.querySelector('[data-dssm-catalog-feedback="upvote"]').click()
    await tick(15)
    // Let cadd-lib GET settle FIRST (epoch mismatch discards it), then let feedback finish
    holdSlowCadd = false
    releaseSlowCadd?.()
    await tick(25)
    releaseSlowFeedback?.()
    await tick(60)
    assert.match(section.querySelector('[data-dssm-catalog-project-hint="1"]').textContent, /cadd-lib/)
    assert.ok(section.querySelector('[data-dssm-catalog-card="library/cadd-lib/skill-65"]'), 'new library cards must appear after overlapping feedback')
    assert.equal(section.querySelector('[data-dssm-catalog-card="library/bio-lib-2/shared-skill"]'), null, 'old library cards must not remain stuck after overlapping feedback')
    assert.equal(rowOffPageBio.getAttribute('data-dssm-catalog-hidden'), '1')
    assert.equal(rowCadd65.getAttribute('data-dssm-catalog-hidden'), null)
  } finally {
    dispose()
  }
})

test('Spec 024 v2 UI: stats bar, top library nav, split pane, independent verified badge, targeted translate, borrow parity, and schema v1 rescan', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const triggerChange = (el) => {
    for (const cb of el?.listeners?.get('change') ?? []) {
      cb({ stopPropagation() {}, preventDefault() {}, target: el, currentTarget: el })
    }
  }
  const makeSkillRow = (name) => {
    const row = createElement('div')
    row.className = 'dssm-skill-row'
    const nameEl = createElement('span')
    nameEl.className = 'dssm-name'
    nameEl.textContent = name
    const actionsEl = createElement('div')
    actionsEl.className = 'dssm-skill-actions'
    row.appendChild(nameEl)
    row.appendChild(actionsEl)
    return row
  }

  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'library')
  source.appendChild(makeSkillRow('story-director'))
  source.appendChild(makeSkillRow('chem-dock'))
  section.appendChild(source)
  body.appendChild(section)

  const scanPayloads = []
  const fetchCalls = []
  const savedBundles = []
  const bundlesState = [{ id: 'bundle-core', label: '@核心科研包', skills: [] }]
  let failBundleFetch = false
  let activeSchemaVersion = 1
  // P1-1 hook: lets one translate call answer with the no-LLM-key fallback shape.
  let scanNextResult = null
  // P1-5 hook: holds bundle writes in flight and can answer with a partial list,
  // which is the shape that used to let one 新建 overwrite the other.
  const saveGate = { open: false, partialOnly: false, waiters: [] }
  const catalogEntries = [
    {
      stableSkillId: 'library/video-lib/story-director',
      name: 'story-director',
      source: 'library',
      projectName: 'video-lib',
      categoryId: 'video-story',
      categoryZh: '视频与影视分镜',
      sourceRootKind: 'library',
      sourcePath: 'C:/skills/video-lib/story-director/SKILL.md',
      description: 'Video storyboard director skill',
      summaryZh: {
        corePurpose: '用于分镜脚本风格与镜头节奏审校',
        applicableWhen: '分镜创作与镜头审校时使用',
        cautionWhen: '不涉及代码工程构建',
        expectedOutput: '镜头分镜表与节奏修改建议',
        distilledBy: 'llm',
        translated: true,
      },
      clusterId: 'cluster-video-1',
      clusterPeersCount: 1,
      rating: {
        sourceScore: 91,
        score: 91,
        tier: 'S',
        usageStatus: 'unverified',
        verifiedBy: 'none',
        capApplied: null,
        domainRubricLabelZh: '影视与分镜赛道',
        dimensionMax: { trigger: 25, actionability: 35, conciseness: 20, verification: 20 },
        dimensionLabels: { trigger: '触发精度', actionability: '风格与成稿', conciseness: '精简度', verification: '自检清单' },
        breakdown: { trigger: 23, actionability: 32, conciseness: 18, verification: 18 },
        reasons: ['分镜规则完整', '审美自检清晰'],
      },
      recommendation: 'keep',
    },
    {
      stableSkillId: 'library/bio-lib/chem-dock',
      name: 'chem-dock',
      source: 'library',
      projectName: 'bio-lib',
      categoryId: 'research-analysis',
      categoryZh: '科研与生信计算',
      sourceRootKind: 'library',
      sourcePath: 'C:/skills/bio-lib/chem-dock/SKILL.md',
      description: 'Molecular docking workflow',
      summaryZh: {
        corePurpose: 'Molecular docking skill',
        applicableWhen: 'Use when docking ligands',
        cautionWhen: 'Do not run without receptor prep',
        expectedOutput: 'Docking poses and affinity table',
        distilledBy: 'heuristic',
        translated: false,
      },
      clusterId: 'cluster-bio-1',
      clusterPeersCount: 2,
      rating: {
        sourceScore: 79,
        score: 79,
        tier: 'A',
        usageStatus: 'verified',
        verifiedBy: 'mnemon',
        capApplied: null,
        domainRubricLabelZh: '科研与生信赛道',
        dimensionMax: { trigger: 25, actionability: 35, conciseness: 20, verification: 20 },
        breakdown: { trigger: 20, actionability: 28, conciseness: 16, verification: 15 },
        reasons: ['含对照组验证'],
      },
      recommendation: 'keep',
    },
  ]

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const reqUrl = String(url)
    const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null
    fetchCalls.push({ url: reqUrl, method: init.method || 'GET', body: parsedBody })
    if (reqUrl.includes('/dsh-skill-scope/grant') || reqUrl.includes('/dsh-skill-scope/revoke')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, count: parsedBody?.skillIds?.length ?? 1, granted: reqUrl.includes('/grant') }
        },
      }
    }
    throw new Error(`unexpected fetch url: ${reqUrl}`)
  }

  let dispose = () => {}
  try {
    dispose = installSkillsManagerBridge({
      doc,
      root: body,
      MutationObserverImpl: MiniMutationObserver,
      getSessionId: () => 'sess-v2-123',
      fetchPolicy: async () => ({
        ok: true,
        skills: [
          { stableSkillId: 'library/video-lib/story-director', name: 'story-director', projectName: 'video-lib', scopeLayer: 'library', source: 'library', invocation: { modelInvocable: false } },
          { stableSkillId: 'library/bio-lib/chem-dock', name: 'chem-dock', projectName: 'bio-lib', scopeLayer: 'library', source: 'library', invocation: { modelInvocable: false } },
        ],
        borrowableLibraries: [
          { name: 'video-lib', count: 1, path: 'C:/skills/video-lib' },
          { name: 'bio-lib', count: 1, path: 'C:/skills/bio-lib' },
        ],
      }),
      fetchCatalog: async () => ({
        ok: true,
        ratingSchemaVersion: activeSchemaVersion,
        totalCount: catalogEntries.length,
        filteredTotal: catalogEntries.length,
        paging: { offset: 0, limit: 60, total: catalogEntries.length, filteredTotal: catalogEntries.length, hasMore: false, paged: false },
        skills: catalogEntries.map((s) => ({ ...s, rating: { ...s.rating } })),
        matchedIds: catalogEntries.map((s) => s.stableSkillId),
        clusters: {
          'cluster-video-1': { clusterId: 'cluster-video-1', titleZh: 'video', recommendedId: 'library/video-lib/story-director', members: [] },
        },
        categories: [
          { id: 'video-story', labelZh: '视频与影视分镜', count: 1 },
          { id: 'research-analysis', labelZh: '科研与生信计算', count: 1 },
        ],
      }),
      fetchCatalogDetail: async ({ id }) => {
        const found = catalogEntries.find((s) => s.stableSkillId === id) ?? catalogEntries[0]
        return {
          ok: true,
          id: found.stableSkillId,
          skill: { ...found, rating: { ...found.rating } },
          similarPeers: [
            {
              stableSkillId: 'library/bio-lib/chem-dock-alt',
              name: 'chem-dock-alt',
              rating: { sourceScore: 70, score: 70, tier: 'B', usageStatus: 'unverified', capApplied: null },
              similarity: 0.84,
              comparisonSummary: '核心分差 +9，验收步骤更完整',
            },
          ],
        }
      },
      scanCatalog: async (payload = {}) => {
        scanPayloads.push(payload)
        if (typeof scanNextResult === 'function') {
          const override = scanNextResult(payload)
          if (override) return override
        }
        if (!payload.distillLlm) {
          activeSchemaVersion = 2
        } else if (Array.isArray(payload.skillIds) && payload.skillIds.includes('library/bio-lib/chem-dock')) {
          catalogEntries[1].summaryZh = {
            corePurpose: '用于分子对接与配体结合自由能计算',
            usageBoundary: '适用：蛋白-配体结合模式；慎用：未预处理受体时勿直接对接',
            expectedOutput: '对接构象文件与打分表',
            prereqsAndCost: '约 400 tokens',
            distilledBy: 'llm',
            translated: true,
          }
        }
        return { ok: true, count: catalogEntries.length, distilled: payload.skillIds?.length ?? 0, pendingDistillCount: 0 }
      },
      fetchBundles: async () => (failBundleFetch
        ? { ok: false, error: 'bundle refresh failed' }
        : {
            ok: true,
            bundles: bundlesState.map((b) => ({ ...b, skills: [...(b.skills ?? [])] })),
          }),
      saveBundles: async (opPayload) => {
        savedBundles.push(opPayload)
        // Overlapping clicks: stay in flight until the test releases this save.
        if (saveGate.open) await new Promise((resolve) => saveGate.waiters.push(resolve))
        if (opPayload?.op === 'upsert' && opPayload?.bundle) {
          const idx = bundlesState.findIndex((b) => b.id === opPayload.bundle.id)
          if (idx >= 0) bundlesState[idx] = { ...opPayload.bundle, skills: [...(opPayload.bundle.skills ?? [])] }
          else bundlesState.push({ ...opPayload.bundle, skills: [...(opPayload.bundle.skills ?? [])] })
        }
        if (saveGate.partialOnly && opPayload?.bundle) {
          return { ok: true, bundles: [{ ...opPayload.bundle, skills: [...(opPayload.bundle.skills ?? [])] }] }
        }
        return { ok: true, bundles: bundlesState.map((b) => ({ ...b, skills: [...(b.skills ?? [])] })) }
      },
      onPolicyChanged: () => {},
    })

    await tick(80)

    // 1. Auto-rescan fired once for ratingSchemaVersion === 1
    assert.ok(scanPayloads.some((p) => p.refreshGitHub === false && p.distillLlm === false), 'schema v1 must trigger one silent rescan')
    const schemaRescanCount = scanPayloads.filter((p) => p.refreshGitHub === false && !p.distillLlm).length
    assert.equal(schemaRescanCount, 1)

    // Open drawer
    const drawerHead = section.querySelector('.dssm-scope-drawer-head')
    assert.ok(drawerHead)
    drawerHead.click()
    await tick(60)

    // 2. Debug module tags gone; stats bar + tier chips present
    assert.equal(section.textContent.includes('外壳:'), false)
    assert.equal(section.textContent.includes('目录数据源:'), false)
    const statsBar = section.querySelector('[data-dssm-catalog-stats="1"]')
    assert.ok(statsBar)
    assert.match(statsBar.textContent, /总技能 2/)
    assert.match(statsBar.textContent, /已实测 1/)
    assert.ok(section.querySelector('[data-dssm-catalog-tier-chip="S"]'))

    // 3. No old cluster-audit bottom block; 26+ libs placed above split pane inside drawer-catalog-slot
    assert.equal(section.querySelector('[data-dssm-catalog-cluster-audit="1"]'), null)
    const catalogSlot = section.querySelector('[data-dssm-scope-bridge="drawer-catalog-slot"]')
    assert.ok(catalogSlot)
    assert.ok(catalogSlot.querySelector('[data-dssm-lib-filter="bio-lib"]'), 'library filters must live in top catalog slot')
    assert.ok(section.querySelector('[data-dssm-catalog-split="1"]'))
    assert.ok(section.querySelector('.dssm-catalog-list-pane'))
    assert.ok(section.querySelector('.dssm-catalog-detail-pane'))
    assert.ok(section.querySelector('[data-dssm-catalog-detail-empty="1"]'))

    // 4. Independent S + 未实测 badge & domain label
    const videoCard = section.querySelector('[data-dssm-catalog-card="library/video-lib/story-director"]')
    assert.ok(videoCard)
    const sBadge = videoCard.querySelector('[data-dssm-verified-badge="unverified"]')
    assert.ok(sBadge, 'unverified S skill keeps independent unverified badge without B cap')
    assert.match(sBadge.textContent, /未实测/)
    assert.ok(videoCard.querySelector('[data-dssm-domain-label]'))

    const liveListPane = section.querySelector('[data-dssm-catalog-list-pane="1"]')
    assert.ok(liveListPane)
    liveListPane.scrollTop = 257

    // 5. Open detail inspect -> preserves listPane DOM node + scrollTop, shows 25/35/20/20 dimension bars + 翻译此卡 + borrow/bundle parity
    section.querySelector('[data-dssm-catalog-open="library/bio-lib/chem-dock"]').click()
    await tick(60)
    assert.equal(section.querySelector('[data-dssm-catalog-list-pane="1"]'), liveListPane, 'opening detail must preserve left listPane node')
    assert.equal(liveListPane.scrollTop, 257, 'opening detail must preserve left listPane scrollTop')
    const inspectBox = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
    assert.ok(inspectBox)
    assert.equal(inspectBox.querySelector('[data-dssm-rating-scale]')?.getAttribute('data-dssm-rating-scale'), '25/35/20/20')

    inspectBox.querySelector('[data-dssm-catalog-translate-one="1"]').click()
    await tick(60)
    const onePayload = scanPayloads.at(-1)
    assert.deepEqual(onePayload?.skillIds, ['library/bio-lib/chem-dock'])
    assert.equal(onePayload?.forceDistill, true)
    assert.match(section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').textContent, /用于分子对接与配体结合自由能计算/)

    // 6. Borrow turn / session / revoke from Manager detail pane
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-borrow="turn"]').click()
    await tick(40)
    assert.equal(fetchCalls.at(-1)?.url.includes('/dsh-skill-scope/grant'), true)
    assert.equal(fetchCalls.at(-1)?.body?.sessionId, 'sess-v2-123')
    assert.equal(fetchCalls.at(-1)?.body?.grantScope, 'turn')
    assert.equal(fetchCalls.at(-1)?.body?.stableSkillId, 'library/bio-lib/chem-dock')

    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-borrow="session"]').click()
    await tick(40)
    assert.equal(fetchCalls.at(-1)?.body?.grantScope, 'session')

    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-revoke-borrow="1"]').click()
    await tick(40)
    assert.equal(fetchCalls.at(-1)?.url.includes('/dsh-skill-scope/revoke'), true)
    assert.equal(fetchCalls.at(-1)?.body?.stableSkillId, 'library/bio-lib/chem-dock')

    // Detail single-card 加入 @工作流包
    const inspectAfterBorrow = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
    const detailBundleSelect = inspectAfterBorrow.querySelector('[data-dssm-catalog-bundle-target-detail="1"]')
    assert.ok(detailBundleSelect)
    detailBundleSelect.value = 'bundle-core'
    triggerChange(detailBundleSelect)
    inspectAfterBorrow.querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(40)
    assert.equal(savedBundles.length, 1)
    assert.equal(savedBundles[0].bundle.id, 'bundle-core')
    assert.ok(savedBundles[0].bundle.skills.includes('library/bio-lib/chem-dock'))

    // 7. Multi-select bulk bar: 翻译所选 + 批量加入 @工作流包
    const cbVideo = section.querySelector('[data-dssm-catalog-select="library/video-lib/story-director"]')
    assert.ok(cbVideo)
    cbVideo.checked = true
    triggerChange(cbVideo)
    await tick(30)
    const translateSelectedBtn = section.querySelector('[data-dssm-catalog-translate-selected="1"]')
    assert.equal(translateSelectedBtn.disabled, false)
    translateSelectedBtn.click()
    await tick(50)
    const bulkTranslatePayload = scanPayloads.at(-1)
    assert.deepEqual(bulkTranslatePayload?.skillIds, ['library/video-lib/story-director'])
    assert.equal(bulkTranslatePayload?.forceDistill, true)
    assert.equal(bulkTranslatePayload?.distillBatchSize, 4)

    const bulkBundleSelect = section.querySelector('[data-dssm-catalog-bundle-target="1"]')
    bulkBundleSelect.value = 'bundle-core'
    triggerChange(bulkBundleSelect)
    section.querySelector('[data-dssm-catalog-bundle-add-selected="1"]').click()
    await tick(40)
    assert.equal(savedBundles.length, 2)
    assert.equal(savedBundles[1].bundle.id, 'bundle-core')
    assert.ok(savedBundles[1].bundle.skills.includes('library/video-lib/story-director'))

    // 8. P1-5: Second "新建 @工作流包" on the same day must generate a distinct ID instead of overwriting pack-YYYYMMDD
    bulkBundleSelect.value = ''
    triggerChange(bulkBundleSelect)
    section.querySelector('[data-dssm-catalog-bundle-add-selected="1"]').click()
    await tick(40)
    const firstPackId = savedBundles[2]?.bundle?.id
    assert.match(String(firstPackId), /^pack-\d{8}$/)
    const inspectNewPackSel = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-bundle-target-detail="1"]')
    inspectNewPackSel.value = ''
    triggerChange(inspectNewPackSel)
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(40)
    const secondPackId = savedBundles[3]?.bundle?.id
    assert.ok(secondPackId && secondPackId !== firstPackId, `expected distinct second new pack id, got ${secondPackId} vs ${firstPackId}`)

    // 9. P2-1: scanSkillCatalog rejects empty/malformed skillIds locally instead of firing whole-library scan
    const beforeInvalidFetchCount = fetchCalls.length
    const badEmptyRes = await scanSkillCatalog({ distillLlm: true, skillIds: [] })
    assert.equal(badEmptyRes.ok, false)
    assert.equal(badEmptyRes.code, 'INVALID_SKILL_IDS')
    const badShapeRes = await scanSkillCatalog({ distillLlm: true, skillIds: ['not-a-stable-id'] })
    assert.equal(badShapeRes.ok, false)
    assert.equal(badShapeRes.code, 'INVALID_SKILL_IDS')
    assert.equal(fetchCalls.length, beforeInvalidFetchCount)

    // 10. P1-4: rememberActiveSessionId / getActiveSessionId tracks route changes & clears on empty session
    const origLocation = globalThis.location
    try {
      globalThis.location = { pathname: '/', search: '?session=sess-route-a', hash: '' }
      rememberActiveSessionId('sess-route-a')
      assert.equal(getActiveSessionId(), 'sess-route-a')
      globalThis.location = { pathname: '/', search: '?session=sess-route-b', hash: '' }
      assert.equal(getActiveSessionId(), 'sess-route-b', 'route switch to B must discard cached A before B mounts')
      globalThis.location = { pathname: '/', search: '', hash: '' }
      assert.equal(getActiveSessionId(), undefined, 'route switch without session param clears stale session')
      rememberActiveSessionId('sess-route-c')
      assert.equal(getActiveSessionId(), 'sess-route-c')
      rememberActiveSessionId('')
      assert.equal(getActiveSessionId(), undefined, 'explicit empty session value must clear cached session')
    } finally {
      globalThis.location = origLocation
    }
    // 11. P1-1: the no-LLM-key fallback must be reported as 内置翻译回退, never 离线译文
    scanNextResult = () => ({
      ok: true,
      distill: { distilledCount: 0, legacyTranslatedCount: 1 },
      legacyTranslatedCount: 1,
    })
    const fallbackInspect = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
    assert.ok(fallbackInspect, 'chem-dock detail pane must stay open for the fallback translate')
    fallbackInspect.querySelector('[data-dssm-catalog-translate-one="1"]').click()
    await tick(80)
    scanNextResult = null
    const fallbackStatus = section.querySelector('[data-dssm-scope-bridge="drawer-status"]')
    assert.ok(fallbackStatus, 'the fallback translation must publish a status line')
    assert.match(fallbackStatus.textContent, /内置翻译回退/)
    assert.match(fallbackStatus.textContent, /1 项/)
    assert.equal(fallbackStatus.textContent.includes('离线译文'), false, 'status line must not claim an offline translation')
    assert.equal(section.textContent.includes('离线译文'), false, 'no stale 离线译文 copy anywhere in the drawer')

    // 12. P1-5: two overlapping 新建 @工作流包 clicks must keep distinct ids and never overwrite each other
    const storyCheckbox = section.querySelector('[data-dssm-catalog-select="library/video-lib/story-director"]')
    assert.ok(storyCheckbox)
    storyCheckbox.checked = true
    triggerChange(storyCheckbox)
    await tick(40)
    const bulkSelectForOverlap = section.querySelector('[data-dssm-catalog-bundle-target="1"]')
    assert.ok(bulkSelectForOverlap, 'bulk bar must expose the bundle target select')
    bulkSelectForOverlap.value = ''
    triggerChange(bulkSelectForOverlap)
    const detailSelectForOverlap = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
      .querySelector('[data-dssm-catalog-bundle-target-detail="1"]')
    assert.ok(detailSelectForOverlap, 'detail pane must expose the bundle target select')
    detailSelectForOverlap.value = ''
    triggerChange(detailSelectForOverlap)
    assert.equal(bulkSelectForOverlap.value, '', 'bulk target must resolve to 新建 before the overlap')
    assert.equal(detailSelectForOverlap.value, '', 'detail target must resolve to 新建 before the overlap')

    const savedBeforeOverlap = savedBundles.length
    saveGate.open = true
    saveGate.partialOnly = true
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
      .querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(30)
    section.querySelector('[data-dssm-catalog-bundle-add-selected="1"]').click()
    await tick(30)
    assert.equal(saveGate.waiters.length, 2, 'both 新建 clicks must be in flight at the same time')
    const firstOverlap = savedBundles[savedBeforeOverlap]
    const secondOverlap = savedBundles[savedBeforeOverlap + 1]
    const packIdPattern = /^pack-(\d{8})(?:-(\d+))?$/
    const firstPackMatch = packIdPattern.exec(String(firstOverlap?.bundle?.id ?? ''))
    const secondPackMatch = packIdPattern.exec(String(secondOverlap?.bundle?.id ?? ''))
    assert.ok(firstPackMatch, `first overlapping 新建 must mint pack-YYYYMMDD, got ${firstOverlap?.bundle?.id}`)
    assert.ok(secondPackMatch, `second overlapping 新建 must mint a suffixed pack id, got ${secondOverlap?.bundle?.id}`)
    assert.notEqual(firstOverlap.bundle.id, secondOverlap.bundle.id, 'overlapping 新建 must never reuse the same pack id')
    assert.equal(secondPackMatch[1], firstPackMatch[1], 'both packs must keep the same day base')
    assert.equal(
      Number(secondPackMatch[2] ?? 1),
      Number(firstPackMatch[2] ?? 1) + 1,
      'the second overlapping 新建 must take the next free suffix instead of reusing pack-YYYYMMDD',
    )
    assert.deepEqual(firstOverlap.bundle.skills, ['library/bio-lib/chem-dock'])
    assert.deepEqual(secondOverlap.bundle.skills, ['library/video-lib/story-director'])
    assert.equal(firstOverlap.bundle.label, '@' + firstOverlap.bundle.id)
    assert.equal(secondOverlap.bundle.label, '@' + secondOverlap.bundle.id)

    // Make post-save GET /policy/bundles FAIL right as the two overlapping saves
    // settle (with partial responses). A failed list refresh must NEVER wipe
    // already-confirmed packs from cache, nor let a third 新建 reuse pack-YYYYMMDD.
    failBundleFetch = true
    saveGate.waiters.shift()()
    await tick(80)
    saveGate.waiters.shift()()
    await tick(140)
    saveGate.open = false
    saveGate.partialOnly = false

    const packStateById = new Map(bundlesState.map((b) => [b.id, b]))
    assert.ok(packStateById.has(firstOverlap.bundle.id), 'the first pack must survive a partial response from the second save')
    assert.ok(packStateById.has(secondOverlap.bundle.id), 'the second pack must survive a partial response from its own save')
    assert.deepEqual(packStateById.get(firstOverlap.bundle.id).skills, ['library/bio-lib/chem-dock'])
    assert.deepEqual(packStateById.get(secondOverlap.bundle.id).skills, ['library/video-lib/story-director'])

    const detailSelectAfterOverlap = section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
      .querySelector('[data-dssm-catalog-bundle-target-detail="1"]')
    const detailOptionIds = (detailSelectAfterOverlap?.childNodes ?? [])
      .filter((node) => node.tagName === 'OPTION')
      .map((node) => String(node.value))
    assert.ok(detailOptionIds.includes(firstOverlap.bundle.id), 'drawer must keep the first new pack even when GET /policy/bundles fails')
    assert.ok(detailOptionIds.includes(secondOverlap.bundle.id), 'drawer must keep the second new pack even when GET /policy/bundles fails')
    assert.equal(detailSelectAfterOverlap.value, '', 'a 新建 action must leave the target on 新建 so a later click cannot overwrite it')
    const bulkSelectAfterOverlap = section.querySelector('[data-dssm-catalog-bundle-target="1"]')
    assert.equal(bulkSelectAfterOverlap?.value ?? '', '', 'bulk target select must agree with drawerState.bundleTargetId after 新建')

    // Third 新建 while GET /policy/bundles is still failing must allocate a fresh
    // third suffix (-3) and leave the first two packs' skills intact.
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]')
      .querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(60)
    failBundleFetch = false
    const thirdNewSave = savedBundles[savedBeforeOverlap + 2]
    const thirdPackMatch = packIdPattern.exec(String(thirdNewSave?.bundle?.id ?? ''))
    assert.ok(thirdPackMatch, `third 新建 after failed bundle refresh must mint a pack id, got ${thirdNewSave?.bundle?.id}`)
    assert.notEqual(thirdNewSave.bundle.id, firstOverlap.bundle.id)
    assert.notEqual(thirdNewSave.bundle.id, secondOverlap.bundle.id)
    assert.equal(
      Number(thirdPackMatch[2] ?? 1),
      Number(secondPackMatch[2] ?? 1) + 1,
      'third 新建 must allocate the next suffix after the two surviving overlapping packs',
    )
    const afterThirdById = new Map(bundlesState.map((b) => [b.id, b]))
    assert.deepEqual(afterThirdById.get(firstOverlap.bundle.id).skills, ['library/bio-lib/chem-dock'])
    assert.deepEqual(afterThirdById.get(secondOverlap.bundle.id).skills, ['library/video-lib/story-director'])
    assert.deepEqual(afterThirdById.get(thirdNewSave.bundle.id).skills, ['library/bio-lib/chem-dock'])
  } finally {
    globalThis.fetch = origFetch
    dispose()
  }
})

test('Spec 024 v2 P1-5: overlapping 新建 on empty day mints pack-YYYYMMDD / -2 / -3 under failed GET and survives late delete snapshot', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const triggerChange = (el) => {
    for (const cb of el?.listeners?.get('change') ?? []) {
      cb({ stopPropagation() {}, preventDefault() {}, target: el, currentTarget: el })
    }
  }
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'library')
  const mkRow = (name) => {
    const r = createElement('div')
    r.className = 'dssm-skill-row'
    const n = createElement('span')
    n.className = 'dssm-name'
    n.textContent = name
    const a = createElement('div')
    a.className = 'dssm-skill-actions'
    r.appendChild(n)
    r.appendChild(a)
    return r
  }
  source.appendChild(mkRow('chem-dock'))
  source.appendChild(mkRow('story-director'))
  section.appendChild(source)
  body.appendChild(section)

  const todayBase = 'pack-' + new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const catalogEntries = [
    {
      stableSkillId: 'library/bio-lib/chem-dock',
      name: 'chem-dock',
      source: 'library',
      projectName: 'bio-lib',
      categoryId: 'research-analysis',
      categoryZh: '科研与生信计算',
      rating: { sourceScore: 80, score: 80, tier: 'A', usageStatus: 'unverified', capApplied: null },
      summaryZh: { corePurpose: '分子对接', distilledBy: 'llm', translated: true },
    },
    {
      stableSkillId: 'library/video-lib/story-director',
      name: 'story-director',
      source: 'library',
      projectName: 'video-lib',
      categoryId: 'video-story',
      categoryZh: '视频与影视分镜',
      rating: { sourceScore: 90, score: 90, tier: 'S', usageStatus: 'unverified', capApplied: null },
      summaryZh: { corePurpose: '分镜审校', distilledBy: 'llm', translated: true },
    },
  ]

  const bundlesState = [{ id: 'bundle-core', label: '@核心科研包', skills: [] }]
  const savedOps = []
  const deleteWaiters = []
  const upsertWaiters = []
  let holdUpserts = false
  let holdDeletes = false
  let failBundleFetch = false

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({
      ok: true,
      skills: catalogEntries.map((s) => ({ ...s, scopeLayer: 'library', invocation: { modelInvocable: false } })),
      borrowableLibraries: [{ name: 'bio-lib', count: 1 }, { name: 'video-lib', count: 1 }],
    }),
    fetchCatalog: async () => ({
      ok: true,
      ratingSchemaVersion: 2,
      totalCount: 2,
      filteredTotal: 2,
      paging: { offset: 0, limit: 60, total: 2, filteredTotal: 2, hasMore: false, paged: false },
      skills: catalogEntries.map((s) => ({ ...s, rating: { ...s.rating } })),
      matchedIds: catalogEntries.map((s) => s.stableSkillId),
      clusters: {},
      categories: [],
    }),
    fetchCatalogDetail: async ({ id }) => {
      const found = catalogEntries.find((s) => s.stableSkillId === id) ?? catalogEntries[0]
      return { ok: true, id: found.stableSkillId, skill: { ...found, rating: { ...found.rating } }, similarPeers: [] }
    },
    fetchBundles: async () => (failBundleFetch
      ? { ok: false, error: 'temporary bundle fetch outage' }
      : { ok: true, bundles: bundlesState.map((b) => ({ ...b, skills: [...(b.skills ?? [])] })) }),
    saveBundles: async (opPayload) => {
      savedOps.push(opPayload)
      if (opPayload?.op === 'delete') {
        const delId = String(opPayload?.bundle?.id ?? '')
        const staleSnapshot = bundlesState.filter((b) => b.id !== delId).map((b) => ({ ...b, skills: [...(b.skills ?? [])] }))
        if (holdDeletes) {
          await new Promise((resolve) => deleteWaiters.push(resolve))
        }
        const idx = bundlesState.findIndex((b) => b.id === delId)
        if (idx >= 0) bundlesState.splice(idx, 1)
        return { ok: true, bundles: staleSnapshot }
      }
      if (holdUpserts) {
        await new Promise((resolve) => upsertWaiters.push(resolve))
      }
      const b = opPayload.bundle
      const idx = bundlesState.findIndex((x) => x.id === b.id)
      if (idx >= 0) bundlesState[idx] = { ...b, skills: [...(b.skills ?? [])] }
      else bundlesState.push({ ...b, skills: [...(b.skills ?? [])] })
      return { ok: true, bundles: [{ ...b, skills: [...(b.skills ?? [])] }] }
    },
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(50)

    section.querySelector('[data-dssm-catalog-open="library/bio-lib/chem-dock"]').click()
    await tick(50)
    const cbStory = section.querySelector('[data-dssm-catalog-select="library/video-lib/story-director"]')
    cbStory.checked = true
    triggerChange(cbStory)
    await tick(30)

    // 1. Two overlapping "新建" requests start from clean day state -> must mint pack-YYYYMMDD & pack-YYYYMMDD-2
    holdUpserts = true
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(20)
    section.querySelector('[data-dssm-catalog-bundle-add-selected="1"]').click()
    await tick(20)
    assert.equal(upsertWaiters.length, 2)
    assert.equal(savedOps[0].bundle.id, todayBase)
    assert.equal(savedOps[1].bundle.id, `${todayBase}-2`)

    failBundleFetch = true
    upsertWaiters.shift()()
    await tick(60)
    upsertWaiters.shift()()
    await tick(80)
    holdUpserts = false

    // 2. Third "新建" while GET /policy/bundles fails MUST mint exact pack-YYYYMMDD-3 and keep -1/-2 skills intact
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(60)
    assert.equal(savedOps[2].bundle.id, `${todayBase}-3`)
    const byId = new Map(bundlesState.map((b) => [b.id, b]))
    assert.deepEqual(byId.get(todayBase).skills, ['library/bio-lib/chem-dock'])
    assert.deepEqual(byId.get(`${todayBase}-2`).skills, ['library/video-lib/story-director'])
    assert.deepEqual(byId.get(`${todayBase}-3`).skills, ['library/bio-lib/chem-dock'])

    // 3. Late delete snapshot race: delete bundle-core starts before create (-4), create finishes FIRST, delete settles LATE with stale snapshot
    holdDeletes = true
    const delBtn = section.querySelector('.dssm-scope-bundle-card').querySelectorAll('button').find((btn) => btn.textContent.includes('删除'))
    assert.ok(delBtn, 'delete button for bundle-core must exist')
    delBtn.click()
    await tick(20)
    assert.equal(deleteWaiters.length, 1)

    // New pack (-4) finishes BEFORE slow delete settles
    section.querySelector('[data-dssm-catalog-bundle-add-selected="1"]').click()
    await tick(60)
    assert.equal(savedOps.at(-1).bundle.id, `${todayBase}-4`)

    // Now stale delete resolves with a snapshot captured before -4 existed while GET /policy/bundles still fails
    deleteWaiters.shift()()
    await tick(80)
    holdDeletes = false

    const optsAfterLateDel = section.querySelector('[data-dssm-catalog-bundle-target="1"]')
      .querySelectorAll('option')
      .map((o) => String(o.value))
    assert.equal(optsAfterLateDel.includes('bundle-core'), false, 'deleted bundle must be removed')
    assert.equal(optsAfterLateDel.includes(`${todayBase}-4`), true, 'late delete snapshot must NOT wipe newly created -4 pack')

    // Next 新建 must mint -5, never reusing -4
    section.querySelector('[data-dssm-catalog-inspect="library/bio-lib/chem-dock"]').querySelector('[data-dssm-catalog-bundle-add="1"]').click()
    await tick(60)
    assert.equal(savedOps.at(-1).bundle.id, `${todayBase}-5`)
    assert.deepEqual(bundlesState.find((b) => b.id === `${todayBase}-4`)?.skills, ['library/video-lib/story-director'])
  } finally {
    dispose()
  }
})

test('Spec 024 Wave 6 gap fix: fetchSkillCatalog forwards verified=1 and sort=tokens', async () => {
  const originalFetch = globalThis.fetch
  const seen = []
  try {
    globalThis.fetch = async (url) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ ok: true, skills: [], categories: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    await fetchSkillCatalog({ verified: true, sort: 'tokens', limit: 20, offset: 40 })
    const first = new URL(seen[0], 'http://localhost')
    assert.equal(first.searchParams.get('verified'), '1')
    assert.equal(first.searchParams.get('sort'), 'tokens')
    assert.equal(first.searchParams.get('limit'), '20')
    assert.equal(first.searchParams.get('offset'), '40')

    await fetchSkillCatalog({ sort: 'not-a-sort' })
    const second = new URL(seen[1], 'http://localhost')
    assert.equal(second.searchParams.has('sort'), false, 'unknown sort must not be forwarded')
    assert.equal(second.searchParams.has('verified'), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Spec 024 Wave 6 gap fix: usage.grantCount renders in the rating detail panel', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'library')
  section.appendChild(source)
  body.appendChild(section)

  const entry = {
    stableSkillId: 'library/demo/usage-grant',
    name: 'usage-grant',
    source: 'library',
    projectName: 'demo',
    categoryId: 'demo',
    categoryZh: '示例',
    description: 'usage grant count demo',
    tokenCost: 100,
    rating: {
      sourceScore: 82,
      score: 82,
      tier: 'A',
      usageStatus: 'verified',
      verifiedBy: 'mnemon',
      capApplied: null,
      rubricBenchmark: 'demo/rubric-v2',
      domainTrack: 'demo',
      reasons: ['test reason'],
      dimensionMax: { trigger: 25, actionability: 35, conciseness: 20, verification: 20 },
      breakdown: { trigger: 20, actionability: 30, conciseness: 15, verification: 15 },
    },
    usage: { usageCount: 4, grantCount: 7 },
    summaryZh: { corePurpose: '验证 usage.grantCount 展示', distilledBy: 'native-zh' },
  }

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({ ok: true, skills: [], borrowableLibraries: [] }),
    fetchCatalog: async () => ({
      ok: true,
      ratingSchemaVersion: 2,
      totalCount: 1,
      filteredTotal: 1,
      filteredCount: 1,
      paging: { offset: 0, limit: 60, total: 1, filteredTotal: 1, hasMore: false, paged: false },
      skills: [entry],
      clusters: {},
      categories: [{ id: 'demo', labelZh: '示例' }],
    }),
    fetchCatalogDetail: async ({ id }) => ({ ok: true, id, skill: entry, similarPeers: [] }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    saveBundles: async () => ({ ok: true, bundles: [] }),
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(80)
    section.querySelector('[data-dssm-catalog-open="library/demo/usage-grant"]').click()
    await tick(100)
    const inspect = section.querySelector('[data-dssm-catalog-inspect="library/demo/usage-grant"]')
    assert.ok(inspect)
    const grantEl = inspect.querySelector('[data-dssm-rating-grant-count="1"]')
    assert.ok(grantEl, 'usage.grantCount must render a rating detail span')
    assert.match(grantEl.textContent, /借用授权次数 7/)
  } finally {
    dispose()
  }
})

test('Spec 024 Wave 6 gap fix: external search / ledger tab drives GitHub funnel with explicit SHA install and 404 fallback', async () => {
  const { doc, body, MiniMutationObserver, createElement } = createMiniDom()
  const section = createElement('div')
  section.className = 'dssm-section'
  const source = createElement('div')
  source.className = 'dssm-source'
  source.setAttribute('data-source-key', 'library')
  section.appendChild(source)
  body.appendChild(section)

  const entry = {
    stableSkillId: 'library/demo/catalog-item',
    name: 'catalog-item',
    source: 'library',
    projectName: 'demo',
    categoryId: 'demo',
    categoryZh: '示例',
    description: 'catalog item',
    tokenCost: 100,
    rating: {
      sourceScore: 82,
      score: 82,
      tier: 'A',
      usageStatus: 'verified',
      verifiedBy: 'mnemon',
      capApplied: null,
      rubricBenchmark: 'demo/rubric-v2',
      domainTrack: 'demo',
      reasons: ['test reason'],
    },
    usage: { usageCount: 2, grantCount: 0 },
    summaryZh: { corePurpose: '外部搜索宿主目录', distilledBy: 'native-zh' },
  }

  const originalFetch = globalThis.fetch
  const requests = []
  let fail404 = false
  let fetchCatalogCount = 0
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url), 'http://localhost')
    requests.push({
      url: String(url),
      pathname: target.pathname,
      params: target.searchParams,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    })
    if (fail404 && /\/(github-search|github-drill|external-ledger|install-one)$/.test(target.pathname)) {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    const json = (data) => new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (target.pathname.endsWith('/catalog/external-ledger')) {
      return json({
        ok: true,
        items: [{ name: 'gh-skill', repo: 'owner/repo', path: 'skills/demo', uses: 3, promoteSuggested: true }],
      })
    }
    if (target.pathname.endsWith('/catalog/github-search')) {
      return json({
        ok: true,
        items: [{ skillName: 'gh-skill', repo: 'owner/repo', path: 'skills/demo', description: 'demo skill' }],
      })
    }
    if (target.pathname.endsWith('/catalog/github-drill')) {
      return json({
        ok: true,
        preview: { name: 'gh-skill', repo: 'owner/repo', path: 'skills/demo', skillMd: '# gh-skill', files: ['SKILL.md'] },
      })
    }
    if (target.pathname.endsWith('/catalog/install-one')) {
      return json({ ok: true, installed: { repo: 'owner/repo', path: 'skills/demo' } })
    }
    return new Response(JSON.stringify({ ok: false, error: 'unexpected ' + target.pathname }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }

  const dispose = installSkillsManagerBridge({
    doc,
    root: body,
    MutationObserverImpl: MiniMutationObserver,
    fetchPolicy: async () => ({ ok: true, skills: [], borrowableLibraries: [] }),
    fetchCatalog: async () => {
      fetchCatalogCount += 1
      return {
        ok: true,
        ratingSchemaVersion: 2,
        totalCount: 1,
        filteredTotal: 1,
        filteredCount: 1,
        paging: { offset: 0, limit: 60, total: 1, filteredTotal: 1, hasMore: false, paged: false },
        skills: [entry],
        clusters: {},
        categories: [{ id: 'demo', labelZh: '示例' }],
      }
    },
    fetchCatalogDetail: async ({ id }) => ({ ok: true, id, skill: entry, similarPeers: [] }),
    fetchBundles: async () => ({ ok: true, bundles: [] }),
    saveBundles: async () => ({ ok: true, bundles: [] }),
    onPolicyChanged: () => {},
  })

  try {
    await tick(60)
    section.querySelector('.dssm-scope-drawer-head').click()
    await tick(80)
    const tab = section.querySelector('[data-dssm-external-tab]')
    assert.ok(tab, 'external search / ledger tab must render in the catalog drawer')
    assert.equal(tab.getAttribute('aria-expanded'), 'false')
    tab.click()
    await tick(120)
    assert.equal(section.querySelector('[data-dssm-external-tab]').getAttribute('aria-expanded'), 'true')

    const ledgerReq = requests.find((r) => r.pathname.endsWith('/catalog/external-ledger'))
    assert.ok(ledgerReq, 'opening the external tab must load the external ledger')
    assert.equal(ledgerReq.method, 'GET')
    const ledgerItem = section.querySelector('[data-dssm-external-ledger-item]')
    assert.ok(ledgerItem)
    assert.equal(ledgerItem.getAttribute('data-external-uses'), '3')
    assert.equal(ledgerItem.getAttribute('data-promote-suggested'), 'true')
    assert.match(ledgerItem.textContent, /gh-skill/)
    const promoteBadge = ledgerItem.querySelector('[data-dssm-external-promote-suggested="1"]')
    assert.ok(promoteBadge)
    assert.equal(promoteBadge.textContent, '建议转本地')

    const searchInput = section.querySelector('[data-dssm-external-search-input]')
    assert.ok(searchInput)
    searchInput.value = 'react hooks'
    section.querySelector('[data-dssm-external-search]').click()
    await tick(100)
    const searchReq = requests.find((r) => r.pathname.endsWith('/catalog/github-search'))
    assert.ok(searchReq)
    assert.equal(searchReq.params.get('q'), 'react hooks')
    const resultRow = section.querySelector('[data-dssm-external-result]')
    assert.ok(resultRow)
    assert.match(resultRow.textContent, /gh-skill/)
    assert.match(resultRow.textContent, /owner\/repo/)
    assert.match(resultRow.textContent, /skills\/demo/)

    section.querySelector('[data-dssm-external-preview]').click()
    await tick(120)
    const drillReq = requests.find((r) => r.pathname.endsWith('/catalog/github-drill'))
    assert.ok(drillReq)
    assert.equal(drillReq.params.get('repo'), 'owner/repo')
    assert.equal(drillReq.params.get('path'), 'skills/demo')
    assert.equal(drillReq.params.get('q'), 'react hooks')
    const previewBox = section.querySelector('[data-dssm-external-preview-box]')
    assert.ok(previewBox)
    assert.match(previewBox.textContent, /只读预览/)
    assert.match(previewBox.textContent, /# gh-skill/)
    assert.equal(section.querySelector('[data-dssm-external-install-repo]').value, 'owner/repo')
    assert.equal(section.querySelector('[data-dssm-external-install-path]').value, 'skills/demo')

    section.querySelector('[data-dssm-external-install-pin]').value = 'main'
    section.querySelector('[data-dssm-external-install-btn]').click()
    await tick(80)
    assert.equal(
      requests.filter((r) => r.pathname.endsWith('/catalog/install-one')).length,
      0,
      'mutable branch names must never be accepted as install pin',
    )
    assert.match(section.querySelector('[data-dssm-external-install-error]').textContent, /commit SHA/)

    const pin = '0123456789abcdef0123456789abcdef01234567'
    const catalogBeforeInstall = fetchCatalogCount
    section.querySelector('[data-dssm-external-install-pin]').value = pin
    section.querySelector('[data-dssm-external-install-target]').value = 'managed/demo'
    section.querySelector('[data-dssm-external-install-btn]').click()
    await tick(220)
    const installReq = requests.filter((r) => r.pathname.endsWith('/catalog/install-one')).at(-1)
    assert.ok(installReq, 'explicit SHA install must call installOneGitHubSkill')
    assert.equal(installReq.method, 'POST')
    assert.equal(installReq.headers['x-dsh-skill-picker'], '1')
    assert.deepEqual(installReq.body, {
      repo: 'owner/repo',
      path: 'skills/demo',
      confirm: true,
      pin,
      targetDir: 'managed/demo',
    })
    assert.ok(fetchCatalogCount > catalogBeforeInstall, 'successful install must refresh the catalog')
    assert.match(section.querySelector('[data-dssm-external-status]')?.textContent ?? '', /已安装/)

    fail404 = true
    section.querySelector('[data-dssm-external-ledger-refresh]').click()
    await tick(100)
    assert.match(section.querySelector('[data-dssm-external-ledger-error]')?.textContent ?? '', /404/)
    const searchInput404 = section.querySelector('[data-dssm-external-search-input]')
    assert.ok(searchInput404, 'Manager drawer must stay usable after a 404 ledger failure')
    searchInput404.value = 'react hooks'
    section.querySelector('[data-dssm-external-search]').click()
    await tick(100)
    assert.match(section.querySelector('[data-dssm-external-error]')?.textContent ?? '', /404/)
    assert.ok(section.querySelector('[data-dssm-external-panel]'), '404 external search must not break the catalog drawer')
  } finally {
    dispose()
    globalThis.fetch = originalFetch
  }
})
