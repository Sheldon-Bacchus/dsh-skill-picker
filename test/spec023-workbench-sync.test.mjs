import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  applyInvocationPolicyWithLockConfirm,
  computeContextMenuPosition,
  fetchPolicyBundles,
  fetchSkillScopePolicy,
  getSkillContextMenuItemCount,
  setSkillInvocationPolicy,
  setSkillScopePolicy,
  updateSkillBundles,
} from '../src/client/skill-scope-client.js'
import {
  cleanupSkillsManagerDom,
  computeCalibratedTokenSummary,
  formatScopeLayerBadge,
  installSkillsManagerBridge,
  isPolicySkillBorrowable,
  matchPolicySkill,
  normalizeBridgeSkillPath,
  syncSkillsManagerSectionDom,
  validateBundleDraft,
} from '../src/client/skills-manager-bridge-core.js'
import {
  applyMcpScopeChange,
  clearMcpCatalogCache,
  createMcpStatusSubscription,
  fetchMcpSlashCatalog,
  getMcpServerActionState,
  planMcpScopeChange,
  setMcpInjectionMode,
  setMcpToolAlways,
} from '../src/client/mcp-slash-source.js'
import {
  __resetSlashStateForTests,
  invalidateSlashSkillCache,
  wrapSkillSource,
} from '../src/client/slash-source.js'

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

/** Minimal DOM shim for testing Option B DOM decoration without jsdom/browser. */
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

    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }

    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child)
      const idx = this.childNodes.indexOf(ref)
      if (idx < 0) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.splice(idx, 0, child)
      return child
    }

    removeChild(child) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }

    remove() {
      if (this.parentNode) this.parentNode.removeChild(this)
    }

    setAttribute(k, v) {
      const str = String(v)
      this.attrs.set(k, str)
      if (k === 'class') this.className = str
      if (k === 'id') this.id = str
    }

    getAttribute(k) {
      if (k === 'class') return this.className || null
      if (k === 'id') return this.id || null
      return this.attrs.has(k) ? this.attrs.get(k) : null
    }

    hasAttribute(k) {
      return this.attrs.has(k) || (k === 'id' && this.id !== '')
    }

    removeAttribute(k) {
      this.attrs.delete(k)
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }

    click() {
      for (const fn of this.listeners.get('click') ?? []) {
        fn({ target: this, currentTarget: this, stopPropagation() {} })
      }
    }

    matches(selector) {
      const s = selector.trim()
      if (s.startsWith('.')) {
        const bracket = s.indexOf('[')
        const cls = bracket > 0 ? s.slice(1, bracket) : s.slice(1)
        const classes = String(this.className ?? '').split(/\s+/).filter(Boolean)
        if (!classes.includes(cls)) return false
        if (bracket < 0) return true
        return this.matches(s.slice(bracket))
      }
      const attrMatch = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
      if (attrMatch) {
        const [, attr, val] = attrMatch
        if (!this.hasAttribute(attr)) return false
        return val === undefined ? true : this.getAttribute(attr) === val
      }
      return false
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
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child)
            visit(child)
          }
        }
      }
      visit(this)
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

  const doc = {
    head: new MiniNode(1, 'head'),
    body: new MiniNode(1, 'body'),
    createElement: (tag) => new MiniNode(1, tag),
    createTextNode: (text) => createTextNode(text),
    getElementById(id) {
      const all = [...this.head.querySelectorAll(`[id="${id}"]`), ...this.body.querySelectorAll(`[id="${id}"]`)]
      return all[0] ?? null
    },
    querySelector(sel) {
      return this.body.querySelector(sel)
    },
  }
  return { doc, MiniNode, createTextNode }
}

test('T003: dynamic context menu height avoids viewport clipping', () => {
  const disabledCount = getSkillContextMenuItemCount(true)
  const activeCount = getSkillContextMenuItemCount(false)
  assert.equal(disabledCount, 2)
  assert.equal(activeCount, 7)

  const disabledPos = computeContextMenuPosition({
    clientX: 900,
    clientY: 700,
    itemCount: disabledCount,
    hasDivider: false,
    viewportWidth: 1024,
    viewportHeight: 768,
    menuWidth: 208,
  })
  const activePos = computeContextMenuPosition({
    clientX: 900,
    clientY: 700,
    itemCount: activeCount,
    hasDivider: true,
    viewportWidth: 1024,
    viewportHeight: 768,
    menuWidth: 208,
  })

  assert.ok(activePos.height > disabledPos.height)
  assert.ok(activePos.height > 168, 'active menu height must accommodate all 7 items dynamically')
  assert.ok(activePos.y + activePos.height <= 768 - 8, 'menu bottom must clamp inside viewport')
  assert.ok(activePos.x + activePos.width <= 1024 - 8, 'menu right must clamp inside viewport')

  // Tiny viewport still clamps y >= 8 without producing NaN/negative
  const tinyPos = computeContextMenuPosition({
    clientX: 10,
    clientY: 300,
    itemCount: activeCount,
    hasDivider: true,
    viewportWidth: 320,
    viewportHeight: 240,
  })
  assert.equal(tinyPos.y, 8)
})

test('T003: policy client helpers send x-dsh-skill-picker header and handle 409 FILE_LOCKED_ON_DEMAND confirmation flow', async () => {
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : null,
      })
      if (String(url).startsWith('/dsh-skill-scope/policy/invocation')) {
        const body = JSON.parse(init.body)
        if (!body.clearFileLock && body.stableSkillId === 'dsh-projects/locked-skill') {
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'FILE_LOCKED_ON_DEMAND',
              stableSkillId: 'dsh-projects/locked-skill',
              filePath: 'E:/proj/.dsh/skills/locked-skill/SKILL.md',
              canClearFileLock: true,
              error: 'locked by SKILL.md',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        }
        if (body.stableSkillId === 'bio-lib/readonly-skill') {
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'FILE_LOCKED_ON_DEMAND',
              stableSkillId: 'bio-lib/readonly-skill',
              filePath: 'E:/bio-lib/readonly-skill/SKILL.md',
              canClearFileLock: false,
              error: 'borrowable library is read-only',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ ok: true, modelInvocable: body.target !== 'on-demand' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url).startsWith('/dsh-skill-scope/policy/bundles')) {
        return new Response(JSON.stringify({ ok: true, bundles: [{ id: 'b1', label: '@b1', skills: ['p/s'] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, skills: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    await fetchSkillScopePolicy({ workspaceId: 'ws-1' })
    assert.equal(calls.at(-1).url, '/dsh-skill-scope/policy?workspaceId=ws-1')

    await fetchPolicyBundles()
    assert.equal(calls.at(-1).url, '/dsh-skill-scope/policy/bundles')

    await setSkillScopePolicy({ stableSkillId: 'user-dsh/a', action: 'add-shared' })
    assert.equal(calls.at(-1).headers['x-dsh-skill-picker'], '1')
    assert.equal(calls.at(-1).headers['content-type'], 'application/json')

    await updateSkillBundles({ op: 'upsert', bundle: { id: 'b1', label: '@b1', skills: ['p/s'] } })
    assert.equal(calls.at(-1).headers['x-dsh-skill-picker'], '1')

    // 1. User cancels 409 unlock -> does not retry with clearFileLock
    const prevCallCount = calls.length
    const cancelled = await applyInvocationPolicyWithLockConfirm({
      payload: { stableSkillId: 'dsh-projects/locked-skill', target: 'project-always' },
      setPolicy: setSkillInvocationPolicy,
      confirmUnlock: () => false,
    })
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.cancelled, true)
    assert.equal(calls.length, prevCallCount + 1)

    // 2. User confirms 409 unlock -> retries with clearFileLock: true
    let confirmedPrompt = null
    const unlocked = await applyInvocationPolicyWithLockConfirm({
      payload: { stableSkillId: 'dsh-projects/locked-skill', target: 'project-always' },
      setPolicy: setSkillInvocationPolicy,
      confirmUnlock: (info) => {
        confirmedPrompt = info
        return true
      },
    })
    assert.equal(confirmedPrompt.filePath, 'E:/proj/.dsh/skills/locked-skill/SKILL.md')
    assert.equal(unlocked.ok, true)
    assert.equal(calls.at(-1).body.clearFileLock, true)
    assert.equal(calls.at(-1).body.stableSkillId, 'dsh-projects/locked-skill')
    assert.equal(calls.at(-1).headers['x-dsh-skill-picker'], '1')

    // 3. Read-only / non-unlockable 409 (canClearFileLock: false) -> never calls confirmUnlock or retries
    let confirmCalled = false
    const readOnlyRes = await applyInvocationPolicyWithLockConfirm({
      payload: { stableSkillId: 'bio-lib/readonly-skill', target: 'global-always' },
      setPolicy: setSkillInvocationPolicy,
      confirmUnlock: () => {
        confirmCalled = true
        return true
      },
    })
    assert.equal(readOnlyRes.ok, false)
    assert.equal(readOnlyRes.readOnly, true)
    assert.equal(confirmCalled, false)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('Wave 2 Option B: path matching, token calibration, bundle validation, 404 silent fallback, and Observer cleanup', async () => {
  // 1. Path normalization & matching priority
  assert.equal(
    normalizeBridgeSkillPath('E:\\All-Agent\\Proj\\.dsh\\skills\\my-skill\\SKILL.md'),
    'e:/all-agent/proj/.dsh/skills/my-skill',
  )
  // Fixture mirrors the REAL `GET /dsh-skill-scope/policy` DTO produced by
  // `getPolicyOverview` (plugins/dsh-skill-scope/src/index.js): a library skill
  // is `scopeLayer: 'library'` + `source: 'library'`, and the manager source
  // key is published as `managerSourceKey` (never `rootKey`).
  const policySkills = [
    {
      stableSkillId: 'dsh-projects/helper',
      name: 'helper',
      canonicalPath: 'E:/proj/.dsh/skills/helper/SKILL.md',
      scopeLayer: 'project',
      source: 'project-dsh',
      projectName: 'dsh-projects',
      managerSourceKey: 'project-dsh:1234',
      descriptionTokens: 150,
      borrowable: true,
      disabled: false,
      invocation: { modelInvocable: true, userInvocable: true, fileLocked: false },
    },
    {
      stableSkillId: 'user-dsh/helper',
      name: 'helper',
      canonicalPath: 'C:/Users/me/.dsh/skills/helper/SKILL.md',
      scopeLayer: 'shared',
      source: 'shared',
      managerSourceKey: 'dsh',
      descriptionTokens: 90,
      borrowable: true,
      disabled: false,
      invocation: { modelInvocable: false, userInvocable: true, fileLocked: false },
    },
    {
      stableSkillId: 'bio-lib/scvi',
      name: 'scvi',
      canonicalPath: 'E:/libs/bio-lib/scvi/SKILL.md',
      scopeLayer: 'library',
      source: 'library',
      projectName: 'bio-lib',
      managerSourceKey: null,
      descriptionTokens: 800,
      borrowable: true,
      disabled: false,
      invocation: { modelInvocable: false, userInvocable: true, fileLocked: false },
    },
  ]

  const matchByPath = matchPolicySkill(
    { rowName: 'helper', rootKey: 'project-dsh:1234', rootPath: 'E:\\proj\\.dsh\\skills' },
    policySkills,
  )
  assert.equal(matchByPath?.stableSkillId, 'dsh-projects/helper')
  assert.equal(formatScopeLayerBadge(matchByPath).label, '本项目')

  const matchByRootKey = matchPolicySkill(
    { rowName: 'helper', rootKey: 'dsh', rootPath: 'C:\\other\\path' },
    policySkills,
  )
  assert.equal(matchByRootKey?.stableSkillId, 'user-dsh/helper')
  assert.equal(formatScopeLayerBadge(matchByRootKey).label, '全局')

  // `managerSourceKey` is what the service publishes; it must match the
  // manager row's data-source-key exactly (no `rootKey` field exists upstream).
  const matchByManagerKey = matchPolicySkill(
    { rowName: 'helper', rootKey: 'dsh', rootPath: '' },
    policySkills.map((skill) => ({ ...skill, rootKey: undefined })),
  )
  assert.equal(matchByManagerKey?.stableSkillId, 'user-dsh/helper')

  // Ambiguous bare name with unknown rootPath & rootKey must NOT guess
  const ambiguousNoGuess = matchPolicySkill({ rowName: 'helper', rootKey: 'unknown', rootPath: '' }, policySkills)
  assert.equal(ambiguousNoGuess, null)

  // Cross-project libraries are `scopeLayer: 'library'` — never reported as 全局
  const librarySkill = policySkills[2]
  assert.equal(isPolicySkillBorrowable(librarySkill), true)
  const libraryBadge = formatScopeLayerBadge(librarySkill)
  assert.equal(libraryBadge.kind, 'borrowable')
  assert.equal(libraryBadge.label, '跨项目库')
  assert.ok(libraryBadge.title.includes('bio-lib'))

  // 2. Token calibration excludes on-demand & borrowable libraries
  const summary = computeCalibratedTokenSummary({
    policy: { skills: policySkills },
  })
  assert.equal(summary.totalTokens, 150)
  assert.equal(summary.alwaysCount, 1)
  assert.equal(summary.activeScopeCount, 2)

  // 3. Bundle validation (max 12 skills, exact stableSkillId, no wildcards)
  assert.equal(validateBundleDraft({ id: 'bad pack', label: 'x', skills: ['a/b'] }).ok, false)
  assert.equal(validateBundleDraft({ id: 'wild', label: 'x', skills: ['a/*'] }).ok, false)
  assert.equal(validateBundleDraft({ id: 'bare', label: 'x', skills: ['onlyname'] }).ok, false)
  const tooMany = Array.from({ length: 13 }, (_, i) => `proj/s-${i}`)
  assert.equal(validateBundleDraft({ id: 'many', label: 'x', skills: tooMany }).ok, false)
  const validBundle = validateBundleDraft({ id: 'bio-pack', label: '@生信', skillsText: 'bio-lib/scvi, dsh/review' })
  assert.equal(validBundle.ok, true)
  assert.deepEqual(validBundle.bundle.skills, ['bio-lib/scvi', 'dsh/review'])

  // 4. DOM bridge: 404 silent fallback (NO-OP) vs active decoration + dispose cleanup
  const { doc, createTextNode } = createMiniDom()
  const section = doc.createElement('section')
  section.className = 'dssm-section'
  const tokenSummary = doc.createElement('div')
  tokenSummary.className = 'dssm-token-summary'
  const summaryBadge = doc.createElement('span')
  summaryBadge.className = 'dssm-token-badge dssm-token-summary-badge'
  summaryBadge.textContent = '\u22489,999'
  tokenSummary.appendChild(summaryBadge)
  section.appendChild(tokenSummary)

  const srcSection = doc.createElement('section')
  srcSection.className = 'dssm-source'
  srcSection.setAttribute('data-source-key', 'dsh')
  const srcPath = doc.createElement('span')
  srcPath.className = 'dssm-source-path'
  srcPath.textContent = 'C:\\Users\\me\\.dsh\\skills'
  srcSection.appendChild(srcPath)

  const row = doc.createElement('div')
  row.className = 'dssm-skill-row'
  const copy = doc.createElement('div')
  copy.className = 'dssm-skill-copy'
  const nameDiv = doc.createElement('div')
  nameDiv.className = 'dssm-name'
  nameDiv.appendChild(createTextNode('helper'))
  const rowTok = doc.createElement('span')
  rowTok.className = 'dssm-token-badge'
  rowTok.textContent = '≈90'
  nameDiv.appendChild(rowTok)
  copy.appendChild(nameDiv)
  const actions = doc.createElement('div')
  actions.className = 'dssm-skill-actions'
  row.appendChild(copy)
  row.appendChild(actions)
  srcSection.appendChild(row)
  section.appendChild(srcSection)

  // Second row: a cross-project library skill (service: scopeLayer 'library').
  const libSection = doc.createElement('section')
  libSection.className = 'dssm-source'
  const libRow = doc.createElement('div')
  libRow.className = 'dssm-skill-row'
  const libName = doc.createElement('div')
  libName.className = 'dssm-name'
  libName.appendChild(createTextNode('scvi'))
  const libTok = doc.createElement('span')
  libTok.className = 'dssm-token-badge'
  libTok.textContent = '≈800'
  libName.appendChild(libTok)
  const libActions = doc.createElement('div')
  libActions.className = 'dssm-skill-actions'
  libRow.appendChild(libName)
  libRow.appendChild(libActions)
  libSection.appendChild(libRow)
  section.appendChild(libSection)

  doc.body.appendChild(section)

  // 4a. When policy API returns 404 unavailable, bridge NO-OPs completely
  let observerDisconnected = false
  class FakeObserver {
    constructor(cb) {
      this.cb = cb
    }
    observe() {}
    disconnect() {
      observerDisconnected = true
    }
  }
  const dispose404 = installSkillsManagerBridge({
    doc,
    root: doc.body,
    MutationObserverImpl: FakeObserver,
    fetchPolicy: async () => ({ ok: false, unavailable: true }),
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(section.querySelectorAll('[data-dssm-scope-bridge]').length, 0)
  assert.equal(summaryBadge.textContent, '≈9,999')
  dispose404()
  assert.equal(observerDisconnected, true)

  // 4b. When policy API is available, bridge injects badges, calibrates token summary, and cleans up on dispose
  const decorated = syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ok: true, skills: policySkills, borrowableLibraries: [{ name: 'bio-lib', count: 800 }] },
    bundles: [{ id: 'core', label: '@核心', skills: ['dsh-projects/helper'] }],
    drawerState: { open: true, statusText: '', statusKind: 'info' },
  })
  assert.equal(decorated.matchedCount, 2)
  assert.equal(decorated.calibratedTokens, 150)
  assert.equal(summaryBadge.textContent, '≈150')
  assert.equal(row.querySelector('.dssm-scope-badge')?.textContent, '全局')

  // Library row: badged 跨项目库 and both policy switches disabled (read-only).
  assert.equal(libRow.querySelector('.dssm-scope-badge')?.textContent, '跨项目库')
  const libSegButtons = libRow.querySelectorAll('.dssm-scope-seg-btn')
  assert.equal(libSegButtons.length, 2)
  assert.equal(libSegButtons.every((button) => button.disabled === true), true)
  assert.ok(section.querySelector('[data-dssm-scope-bridge="drawer"]'))

  cleanupSkillsManagerDom(section)
  assert.equal(section.querySelectorAll('[data-dssm-scope-bridge]').length, 0)
  assert.equal(summaryBadge.textContent, '≈9,999')
})

test('T008: MCP EventSource lifecycle closes on hide/unmount and backs off exponentially on error', async () => {
  const created = []
  let hidden = false
  const docListeners = new Map()
  const fakeDoc = {
    get hidden() {
      return hidden
    },
    addEventListener(type, fn) {
      docListeners.set(type, fn)
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type)
    },
  }

  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.closed = false
      this.listeners = new Map()
      created.push(this)
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn)
    }
    emit(type, payload) {
      this.listeners.get(type)?.(payload)
    }
    close() {
      this.closed = true
    }
  }

  let reloadCount = 0
  const sub = createMcpStatusSubscription({
    sessionId: 'sess_1',
    active: true,
    EventSourceImpl: FakeEventSource,
    doc: fakeDoc,
    onReload: () => {
      reloadCount += 1
    },
    debounceMs: 15,
    baseBackoffMs: 20,
    maxBackoffMs: 100,
  })

  assert.equal(created.length, 1)
  assert.equal(sub.isConnected(), true)

  // Whitelisted status events trigger debounced reload; unknown event types are ignored
  created[0].emit('status', { data: JSON.stringify({ type: 'unknown' }) })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(reloadCount, 0)

  created[0].emit('status', { data: JSON.stringify({ type: 'connections' }) })
  created[0].emit('status', { data: JSON.stringify({ type: 'scope' }) })
  await new Promise((r) => setTimeout(r, 35))
  assert.equal(reloadCount, 1, 'multiple rapid status events should debounce into one reload')

  // Hiding document immediately closes EventSource
  hidden = true
  docListeners.get('visibilitychange')?.()
  assert.equal(created[0].closed, true)
  assert.equal(sub.isConnected(), false)

  // Becoming visible again reconnects cleanly
  hidden = false
  docListeners.get('visibilitychange')?.()
  assert.equal(created.length, 2)
  assert.equal(sub.isConnected(), true)

  // Error triggers close + exponential backoff reconnect
  created[1].emit('error', {})
  assert.equal(created[1].closed, true)
  assert.equal(sub.getRetryCount(), 1)
  await new Promise((r) => setTimeout(r, 35))
  assert.equal(created.length, 3)

  // Dispose strictly closes active EventSource and removes visibilitychange listener
  sub.dispose()
  assert.equal(created[2].closed, true)
  assert.equal(docListeners.size, 0)

  // Never connects when document starts hidden
  const createdBeforeHidden = created.length
  hidden = true
  const hiddenSub = createMcpStatusSubscription({
    sessionId: 'sess_1',
    EventSourceImpl: FakeEventSource,
    doc: fakeDoc,
    onReload: () => {},
  })
  assert.equal(created.length, createdBeforeHidden)
  hiddenSub.dispose()
})

test('T008: MCP workspaceId === null disables project binding and multi-project scope uses copy preservation', async () => {
  clearMcpCatalogCache()
  const prevFetch = globalThis.fetch
  const calls = []
  try {
    // 1. workspaceId === null disables "绑定当前项目"
    const nullWsState = getMcpServerActionState(
      { connectionKey: 'k1', serverName: 'gitnexus', injectionMode: 'session', scope: { global: true, projects: [], label: '全局' } },
      null,
    )
    assert.equal(nullWsState.bindProjectDisabled, true)
    assert.equal(nullWsState.setGlobalDisabled, true)

    const noWsPlan = await planMcpScopeChange({
      currentScope: { global: true, projects: [] },
      targetAction: 'project',
      workspaceId: null,
    })
    assert.equal(noWsPlan.ok, false)
    assert.equal(noWsPlan.disabled, true)

    // 2. Multi-project scope preservation: existing ['ws-other'] MUST NOT be wiped when binding ws-current
    const multiProjPlan = await planMcpScopeChange({
      currentScope: { global: false, projects: ['ws-other'], label: '项目：other' },
      targetAction: 'project',
      workspaceId: 'ws-current',
    })
    assert.equal(multiProjPlan.ok, true)
    assert.equal(multiProjPlan.mode, 'copy')
    assert.deepEqual(multiProjPlan.targetWorkspaceIds, ['ws-current'])
    assert.deepEqual(multiProjPlan.preservedProjects, ['ws-other'])

    // Single-project (no other projects) uses clean 'move'
    const singleProjPlan = await planMcpScopeChange({
      currentScope: { global: true, projects: [] },
      targetAction: 'project',
      workspaceId: 'ws-current',
    })
    assert.equal(singleProjPlan.ok, true)
    assert.equal(singleProjPlan.mode, 'move')

    // 3. Full HTTP integration for slash-catalog, setInjectionMode, preview/applyConnectionScope, and setToolAlways
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null
      calls.push({ url: String(url), method: init?.method ?? 'GET', body })
      if (String(url).startsWith('/mcp-connector/slash-catalog')) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'sess_1',
            workspaceId: null,
            supportsToolAlways: true,
            groups: [],
            servers: [
              {
                connectionKey: 'conn_git',
                serverName: 'gitnexus',
                injectionMode: 'session',
                enabled: true,
                scope: { global: false, projects: ['ws-other'], label: '项目：other' },
                domainGroups: ['@编程'],
                tools: [
                  { publicName: 'mcp__gitnexus__query', toolName: 'query', status: 'enableable', alwaysOverride: false },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (body?.method === 'previewConnectionScope') {
        return new Response(
          JSON.stringify({ ok: true, message: 'ok', detail: { canApply: true, changed: true, baseRevision: 7 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, message: 'updated' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const cat = await fetchMcpSlashCatalog('sess_1', { force: true })
    assert.equal(cat.ok, true)
    assert.equal(cat.workspaceId, null)
    assert.equal(cat.supportsToolAlways, true)

    const modeRes = await setMcpInjectionMode({ connectionKey: 'conn_git', mode: 'always' })
    assert.equal(modeRes.ok, true)
    assert.deepEqual(calls.at(-1).body, {
      method: 'setInjectionMode',
      params: { key: 'conn_git', mode: 'always' },
    })

    const scopeRes = await applyMcpScopeChange({
      connectionKey: 'conn_git',
      currentScope: { global: false, projects: ['ws-other'] },
      targetAction: 'project',
      workspaceId: 'ws-current',
    })
    assert.equal(scopeRes.ok, true)
    assert.deepEqual(calls.at(-2).body, {
      method: 'previewConnectionScope',
      params: { key: 'conn_git', mode: 'copy', targetScope: 'project', targetWorkspaceIds: ['ws-current'] },
    })
    assert.deepEqual(calls.at(-1).body, {
      method: 'applyConnectionScope',
      params: {
        key: 'conn_git',
        mode: 'copy',
        targetScope: 'project',
        targetWorkspaceIds: ['ws-current'],
        expectedRevision: 7,
      },
    })

    const toolAlwaysRes = await setMcpToolAlways({
      connectionKey: 'conn_git',
      publicName: 'mcp__gitnexus__query',
      always: true,
    })
    assert.equal(toolAlwaysRes.ok, true)
    assert.deepEqual(calls.at(-1).body, {
      method: 'setToolAlways',
      params: {
        key: 'conn_git',
        connectionKey: 'conn_git',
        publicName: 'mcp__gitnexus__query',
        always: true,
      },
    })
  } finally {
    globalThis.fetch = prevFetch
    clearMcpCatalogCache()
  }
})

test('built lib/client.js bundles Spec 023 policy, Option B bridge, and MCP SSE routes', async () => {
  const clientCode = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(clientCode.includes('/dsh-skill-scope/policy/invocation'))
  assert.ok(clientCode.includes('/dsh-skill-scope/policy/bundles'))
  assert.ok(clientCode.includes('/mcp-connector/events'))
  assert.ok(clientCode.includes('/mcp-connector/api'))
  assert.ok(clientCode.includes('dssm-section'))
})


/** Build a minimal Skills Manager section with one token summary and one row. */
function buildSectionFixture(doc, createTextNode, { skillName = 'helper', tokenText = '\u224890' } = {}) {
  const section = doc.createElement('section')
  section.className = 'dssm-section'
  const tokenSummary = doc.createElement('div')
  tokenSummary.className = 'dssm-token-summary'
  const summaryBadge = doc.createElement('span')
  summaryBadge.className = 'dssm-token-badge dssm-token-summary-badge'
  summaryBadge.textContent = '\u22489,999'
  tokenSummary.appendChild(summaryBadge)
  section.appendChild(tokenSummary)

  const src = doc.createElement('section')
  src.className = 'dssm-source'
  src.setAttribute('data-source-key', 'dsh')
  const srcPath = doc.createElement('span')
  srcPath.className = 'dssm-source-path'
  srcPath.textContent = 'C:\\Users\\me\\.dsh\\skills'
  src.appendChild(srcPath)

  const row = doc.createElement('div')
  row.className = 'dssm-skill-row'
  const nameDiv = doc.createElement('div')
  nameDiv.className = 'dssm-name'
  nameDiv.appendChild(createTextNode(skillName))
  const tok = doc.createElement('span')
  tok.className = 'dssm-token-badge'
  tok.textContent = tokenText
  nameDiv.appendChild(tok)
  const actions = doc.createElement('div')
  actions.className = 'dssm-skill-actions'
  row.appendChild(nameDiv)
  row.appendChild(actions)
  src.appendChild(row)
  section.appendChild(src)
  doc.body.appendChild(section)
  return { section, row, summaryBadge }
}

const BRIDGE_POLICY = {
  ok: true,
  skills: [
    {
      stableSkillId: 'user-dsh/helper',
      name: 'helper',
      canonicalPath: 'C:/Users/me/.dsh/skills/helper/SKILL.md',
      scopeLayer: 'shared',
      source: 'shared',
      managerSourceKey: 'dsh',
      descriptionTokens: 90,
      invocation: { modelInvocable: true, userInvocable: true, fileLocked: false },
    },
  ],
}

test('P1-17: bridge observes only .dssm-section, discards its own records, and ignores outside mutations', async () => {
  const { doc, createTextNode } = createMiniDom()
  const { section } = buildSectionFixture(doc, createTextNode)
  const observers = []

  class FakeObserver {
    constructor(cb) {
      this.cb = cb
      this.target = null
      this.disconnects = 0
      this.takes = 0
      observers.push(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
    }
    disconnect() {
      this.disconnects += 1
    }
    takeRecords() {
      this.takes += 1
      return []
    }
  }

  let policyFetches = 0
  const dispose = installSkillsManagerBridge({
    doc,
    root: doc.body,
    MutationObserverImpl: FakeObserver,
    fetchPolicy: async () => {
      policyFetches += 1
      return { ...BRIDGE_POLICY, borrowableLibraries: [] }
    },
    fetchBundles: async () => ({ ok: true, bundles: [] }),
  })
  await tick(20)

  try {
    // Two observers by design: the content observer follows the live section,
    // the lifecycle observer watches root for section mount/unmount/replacement.
    assert.equal(observers.length, 2)
    // Narrowed from document.body to the Skills Manager section container.
    assert.equal(observers[0].target, section)
    assert.deepEqual(observers[0].options, { childList: true, subtree: true })
    assert.equal(observers[1].target, doc.body)
    assert.deepEqual(observers[1].options, { childList: true, subtree: true })
    // Our own render records were discarded via takeRecords() on both.
    assert.ok(observers[0].takes >= 1)
    assert.ok(observers[1].takes >= 1)

    const takesAfterMount = observers[0].takes
    let insideSyncs = 0

    // Unrelated document churn (chat streaming) must not schedule a rebuild.
    const outside = doc.createElement('div')
    doc.body.appendChild(outside)
    observers[0].cb([{ target: outside, addedNodes: [outside], removedNodes: [] }])
    await tick(60)
    assert.equal(observers[0].takes, takesAfterMount, 'outside mutations must not re-render the bridge')

    // A real change inside the section does schedule one.
    const inside = doc.createElement('span')
    section.appendChild(inside)
    observers[0].cb([{ target: section, addedNodes: [inside], removedNodes: [] }])
    await tick(70)
    assert.ok(observers[0].takes > takesAfterMount, 'section mutations must re-run the guarded sync')
    insideSyncs += 1
    assert.equal(insideSyncs, 1)
  } finally {
    dispose()
  }
})

test('P1-17: unchanged badges are not rewritten and a drawer being edited survives re-sync', () => {
  const { doc, createTextNode } = createMiniDom()
  const { section, summaryBadge } = buildSectionFixture(doc, createTextNode)
  const drawerState = { open: true, statusText: '', statusKind: 'info' }

  syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ...BRIDGE_POLICY, borrowableLibraries: [] },
    bundles: [],
    drawerState,
  })

  const badgeTextNode = summaryBadge.childNodes[0]
  const drawerBody = section.querySelector('[data-dssm-scope-bridge="drawer-body"]')
  const inputs = section.querySelectorAll('.dssm-scope-input')
  assert.equal(inputs.length, 3)
  const idInput = inputs[0]
  idInput.value = 'draft-pack'

  // A policy refresh arrives while the user is typing: same token total, new
  // library list. The drawer body signature changed, but the form must survive.
  syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ...BRIDGE_POLICY, borrowableLibraries: [{ name: 'bio-lib', count: 3 }] },
    bundles: [],
    drawerState,
  })

  assert.equal(summaryBadge.children?.[0] ?? summaryBadge.childNodes[0], badgeTextNode, 'unchanged badge text must not be rewritten')
  assert.equal(section.querySelector('[data-dssm-scope-bridge="drawer-body"]'), drawerBody, 'drawer body must not be rebuilt mid-edit')
  assert.equal(section.querySelector('.dssm-scope-input'), idInput)
  assert.equal(idInput.value, 'draft-pack')

  // With empty inputs (not editing), the same refresh does rebuild the body.
  idInput.value = ''
  syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ...BRIDGE_POLICY, borrowableLibraries: [{ name: 'bio-lib', count: 4 }] },
    bundles: [],
    drawerState,
  })
  assert.notEqual(section.querySelector('[data-dssm-scope-bridge="drawer-body"]'), drawerBody)

  // Collapse with an empty form removes the body; expanding it builds a new one.
  drawerState.open = false
  syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ...BRIDGE_POLICY, borrowableLibraries: [] },
    bundles: [],
    drawerState,
  })
  assert.equal(section.querySelector('[data-dssm-scope-bridge="drawer-body"]'), null)
  drawerState.open = true
  syncSkillsManagerSectionDom(section, {
    doc,
    policy: { ...BRIDGE_POLICY, borrowableLibraries: [] },
    bundles: [],
    drawerState,
  })
  assert.ok(section.querySelector('[data-dssm-scope-bridge="drawer-body"]'))
})

test('P1-18: cached slash hits dedupe and throttle the background catalogue refresh', async () => {
  __resetSlashStateForTests()
  let calls = 0
  const source = {
    trigger: '/',
    name: 'skill',
    order: 2,
    async candidates() {
      calls += 1
      return [{ name: 'alpha', description: '' }]
    },
    onPick() {},
  }
  const unwrap = wrapSkillSource(source, { rank: (items) => items, order: -1 })
  try {
    // Cache miss primes the cache (1 call).
    await source.candidates({ sessionId: 'sess_throttle' }, { query: '' })
    assert.equal(calls, 1)

    // First cache hit starts the background refresh (2 calls)...
    await source.candidates({ sessionId: 'sess_throttle' }, { query: '' })
    await tick(10)
    assert.equal(calls, 2)

    // ...further keystrokes inside the throttle window must not fire more RPCs.
    for (let i = 0; i < 5; i += 1) {
      await source.candidates({ sessionId: 'sess_throttle' }, { query: 'a' })
    }
    await tick(20)
    assert.equal(calls, 2, 'keystrokes must not each trigger a full catalogue RPC')

    // Explicit invalidation clears both guards so the next miss is immediate.
    invalidateSlashSkillCache('sess_throttle')
    await source.candidates({ sessionId: 'sess_throttle' }, { query: '' })
    assert.equal(calls, 3)
  } finally {
    unwrap()
    __resetSlashStateForTests()
  }
})

test('P1-19: MCP catalog timeout is distinguishable from caller cancellation', async () => {
  clearMcpCatalogCache()
  const prevFetch = globalThis.fetch
  try {
    globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
      const signal = init?.signal
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })

    const timed = await fetchMcpSlashCatalog('sess_timeout', { force: true, timeoutMs: 5 })
    assert.equal(timed.ok, false)
    assert.equal(timed.timedOut, true)
    assert.equal(timed.aborted, false)
    assert.match(timed.error, /\u8d85\u65f6/)

    const controller = new AbortController()
    const pending = fetchMcpSlashCatalog('sess_cancel', { force: true, timeoutMs: 0, signal: controller.signal })
    controller.abort()
    const cancelled = await pending
    assert.equal(cancelled.timedOut, false)
    assert.equal(cancelled.aborted, true)
  } finally {
    globalThis.fetch = prevFetch
    clearMcpCatalogCache()
  }
})

test('P1-19: SSE fallback binds onstatus, reloads after being hidden, and caps 503 backoff retries', async () => {
  const created = []
  let hidden = false
  const listeners = new Map()
  const fakeDoc = {
    get hidden() {
      return hidden
    },
    addEventListener(type, fn) {
      listeners.set(type, fn)
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type)
    },
  }

  // Legacy/dummy EventSource: no addEventListener, only on<event> properties.
  class FallbackEventSource {
    constructor(url) {
      this.url = url
      this.closed = false
      created.push(this)
    }
    close() {
      this.closed = true
    }
  }

  let reloads = 0
  const sub = createMcpStatusSubscription({
    sessionId: 'sess_sse',
    EventSourceImpl: FallbackEventSource,
    doc: fakeDoc,
    onReload: () => {
      reloads += 1
    },
    debounceMs: 5,
    baseBackoffMs: 5,
    maxBackoffMs: 10,
    maxRetries: 2,
  })

  try {
    assert.equal(created.length, 1)
    assert.equal(typeof created[0].onstatus, 'function', 'fallback branch must bind onstatus')

    created[0].onstatus({ data: JSON.stringify({ type: 'connections' }) })
    await tick(25)
    assert.equal(reloads, 1)

    // Hidden -> visible closes the stream and pulls the state missed meanwhile.
    hidden = true
    listeners.get('visibilitychange')?.()
    assert.equal(created[0].closed, true)
    hidden = false
    listeners.get('visibilitychange')?.()
    await tick(25)
    assert.equal(reloads, 2)
    assert.equal(created.length, 2)

    // 503-ish errors: exponential backoff, but only maxRetries attempts.
    for (let i = 0; i < 6; i += 1) {
      created.at(-1).onerror?.({})
      await tick(25)
    }
    assert.equal(sub.isRetriesExhausted(), true)
    const connectedAfterCap = created.length
    await tick(40)
    assert.equal(created.length, connectedAfterCap, 'no reconnect after the retry cap')
  } finally {
    sub.dispose()
  }
})
