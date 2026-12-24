import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { transform } from 'esbuild'

import { matchCatalogSkill } from '../src/client/skill-scope-client.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexSource = await readFile(path.join(root, 'src/client/index.jsx'), 'utf8')

/** Slice a top-level `function name(...) { ... }` definition out of a source string. */
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing function ${name}`)
  let depth = 0
  let seenOpen = false
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') {
      depth += 1
      seenOpen = true
    } else if (ch === '}') {
      depth -= 1
      if (seenOpen && depth === 0) {
        return source.slice(start, i + 1)
      }
    }
  }
  throw new Error(`unbalanced function ${name}`)
}

/** Slice the module-level `slashCatalogMetaCache` + `lookupSlashCatalogMeta` block. */
function extractMetaLookup(source) {
  const start = source.indexOf('let slashCatalogMetaCache = []')
  const end = source.indexOf('const EXTERNAL_PIN_PATTERN')
  assert.notEqual(start, -1, 'missing slashCatalogMetaCache')
  assert.notEqual(end, -1, 'missing EXTERNAL_PIN_PATTERN')
  assert.ok(end > start, 'meta lookup block must precede EXTERNAL_PIN_PATTERN')
  return source.slice(start, end)
}

test('index.jsx transpiles cleanly with esbuild JSX loader', async () => {
  const result = await transform(indexSource, {
    loader: 'jsx',
    format: 'esm',
    jsx: 'automatic',
    sourcefile: 'index.jsx',
    target: 'es2022',
  })
  // `transform` throws on syntax errors; a resolved result means the JSX parsed.
  assert.ok(result.code.length > 0)
})

test('index.jsx imports and calls all four external funnel helpers from skill-scope-client.js', () => {
  const importBlock = indexSource.slice(
    indexSource.indexOf("} from './skill-scope-client.js'") - 1400,
    indexSource.indexOf("} from './skill-scope-client.js'"),
  )
  for (const helper of ['searchGitHubSkills', 'drillGitHubSkill', 'fetchExternalLedger', 'installOneGitHubSkill']) {
    assert.match(importBlock, new RegExp(`\\b${helper}\\b`), `import must include ${helper}`)
  }
  assert.match(indexSource, /\bsearchGitHubSkills\(q\)/)
  assert.match(indexSource, /\bdrillGitHubSkill\(\{\s*repo,\s*path,\s*q:\s*searchQuery\s*\}\)/)
  assert.match(indexSource, /\bfetchExternalLedger\(\)/)
  assert.match(indexSource, /\binstallOneGitHubSkill\(\{\s*repo,\s*path,\s*pin,\s*targetDir:\s*cleanTarget,\s*confirm:\s*true\s*\}\)/)
})

test('install path requires an immutable 7-40 hex commit SHA and explicit confirm: true', () => {
  const literal = indexSource.match(/const EXTERNAL_PIN_PATTERN = (\/.*?\/[a-z]*)/)
  assert.ok(literal, 'EXTERNAL_PIN_PATTERN regex literal must exist')
  const [, patternSource, flags] = literal[1].match(/^\/(.*)\/([a-z]*)$/)
  const pinPattern = new RegExp(patternSource, flags)

  assert.equal(pinPattern.test('abcdef0'), true, '7 hex chars accepted')
  assert.equal(pinPattern.test('ABCDEF0123456789abcdef0123456789abcdef01'), true, '40 hex chars accepted')
  assert.equal(pinPattern.test('abcdef'), false, '6 hex chars rejected')
  assert.equal(pinPattern.test('a'.repeat(41)), false, '41 hex chars rejected')
  assert.equal(pinPattern.test('main'), false, 'branch names rejected')
  assert.equal(pinPattern.test('v1.2.3'), false, 'tags rejected')

  assert.match(indexSource, /if \(!EXTERNAL_PIN_PATTERN\.test\(pin\)\)/)
  assert.match(indexSource, /confirm:\s*true/)
  // Validation must guard before the network call.
  const validationIndex = indexSource.indexOf('if (!EXTERNAL_PIN_PATTERN.test(pin))')
  const callIndex = indexSource.indexOf('installOneGitHubSkill({ repo, path, pin, targetDir: cleanTarget, confirm: true })')
  assert.ok(validationIndex !== -1 && callIndex !== -1 && validationIndex < callIndex)
  // Ledger refresh + local catalog refresh after a successful install.
  assert.match(indexSource, /setLedgerTick\(\(tick\) => tick \+ 1\)\s*\n\s*onInstalled\?\.\(\)/)
  assert.match(indexSource, /void loadCatalog\(\)/)
  assert.match(indexSource, /void runBorrowSearch\(borrowQuery, \{ refresh: true \}\)/)
})

test('getCatalogMeta lookup resolves rating tier + Chinese oneLiner from catalog mirror', () => {
  const block = extractMetaLookup(indexSource)
  const factory = new Function(
    'matchCatalogSkill',
    `${block}\nreturn { lookupSlashCatalogMeta, setCache: (list) => { slashCatalogMetaCache = list } }`,
  )
  const { lookupSlashCatalogMeta, setCache } = factory(matchCatalogSkill)

  setCache([])
  assert.equal(lookupSlashCatalogMeta('alpha'), undefined)

  setCache([
    {
      name: 'alpha',
      stableSkillId: 'user-dsh/alpha',
      rating: { tier: 'a', score: 88.6 },
      summaryZh: { oneLiner: '把中文素材整理成规范笔记。' },
    },
    { name: 'bare', stableSkillId: 'user-dsh/bare', rating: {}, summaryZh: {} },
    { name: 'dup', stableSkillId: 'user-dsh/dup-1', rating: { tier: 'S' } },
    { name: 'dup', stableSkillId: 'user-dsh/dup-2', rating: { tier: 'C' } },
  ])
  assert.deepEqual(lookupSlashCatalogMeta('alpha'), {
    ratingTier: 'A',
    ratingScore: 89,
    oneLiner: '把中文素材整理成规范笔记。',
  })
  assert.deepEqual(lookupSlashCatalogMeta(' alpha '), {
    ratingTier: 'A',
    ratingScore: 89,
    oneLiner: '把中文素材整理成规范笔记。',
  })
  assert.equal(lookupSlashCatalogMeta('bare'), undefined, 'entry without tier or oneLiner is opaque')
  assert.equal(lookupSlashCatalogMeta('dup'), undefined, 'ambiguous duplicate names stay unadorned')
  assert.equal(lookupSlashCatalogMeta(''), undefined)
  assert.equal(lookupSlashCatalogMeta(undefined), undefined)
})

test('installSlashFuzzy receives getCatalogMeta and the catalogue mirror is warmed/updated', () => {
  assert.match(indexSource, /getCatalogMeta:\s*\(name\) => lookupSlashCatalogMeta\(name\)/)
  const applyIndex = indexSource.indexOf('installSlashFuzzy(inputTriggers, {')
  const metaIndex = indexSource.indexOf('getCatalogMeta: (name) => lookupSlashCatalogMeta(name)')
  assert.ok(applyIndex !== -1 && metaIndex > applyIndex, 'getCatalogMeta must sit inside the installSlashFuzzy hooks')
  // loadCatalog mirrors catalogue entries into the shared cache; warm effect fills it early.
  assert.match(indexSource, /setCatalogSkills\(res\.skills\)\s*\n\s*slashCatalogMetaCache = res\.skills/)
  assert.match(indexSource, /warm catalog metadata for \/ enrichment/)
  assert.match(indexSource, /fetchSkillCatalog\(\{\}, \{\}\)/)
})

test('external funnel normalizes search + ledger candidates and degrades gracefully on 404', () => {
  const normalize = new Function(
    `${extractFunction(indexSource, 'normalizeExternalCandidate')}\nreturn normalizeExternalCandidate`,
  )()
  const extract = new Function(
    `${extractFunction(indexSource, 'extractExternalList')}\nreturn extractExternalList`,
  )()
  const describe = new Function(
    `${extractFunction(indexSource, 'describeExternalPreview')}\nreturn describeExternalPreview`,
  )()

  assert.deepEqual(
    normalize({ skillName: 'gh-skill', repo: 'owner/repo', path: 'skills/demo', description: 'demo desc', stars: 42 }),
    { repo: 'owner/repo', path: 'skills/demo', name: 'gh-skill', description: 'demo desc', stars: 42 },
  )
  assert.deepEqual(
    normalize({ name: 'snake', repo_full_name: 'o/r', skill_path: 'skills/s', summary: 'sum', stargazers_count: 7 }),
    { repo: 'o/r', path: 'skills/s', name: 'snake', description: 'sum', stars: 7 },
  )
  assert.deepEqual(normalize(null), { repo: '', path: '', name: '', description: '', stars: null })

  const items = [{ name: 'a' }]
  assert.deepEqual(extract({ ok: true, items }), items)
  assert.deepEqual(extract({ ok: true, entries: items }), items)
  assert.deepEqual(extract({ ok: true, ledger: { entries: items } }), items)
  assert.deepEqual(extract({ ok: false, unavailable: true }), [])
  assert.deepEqual(extract(null), [])

  const preview = describe({
    preview: { name: 'gh-skill', repo: 'owner/repo', path: 'skills/demo', skillMd: '# Skill', files: ['SKILL.md', { path: 'refs/a.md' }] },
    repo: 'owner/repo',
    path: 'skills/demo',
  })
  assert.match(preview, /只读预览（尚未安装）/)
  assert.match(preview, /# Skill/)
  assert.match(preview, /refs\/a\.md/)

  // Graceful degradation: every external call site checks `unavailable === true`.
  const unavailableChecks = indexSource.match(/unavailable === true/g) ?? []
  assert.ok(unavailableChecks.length >= 4, `expected >= 4 unavailable checks, got ${unavailableChecks.length}`)
  assert.match(indexSource, /当前不可用（404）/)
  assert.match(indexSource, /promoteSuggested === true/)
  assert.match(indexSource, /建议转本地/)
  assert.match(indexSource, /uses \{uses\}/)
  assert.match(indexSource, /activeTab === 'external'/)
  assert.match(indexSource, /<ExternalFunnelTab/)
})

test('external tab keeps the top search input hidden and does not hijack Tab from the funnel inputs', () => {
  assert.match(indexSource, /\{activeTab !== 'external' && \(\s*\n\s*<input/)
  assert.match(
    indexSource,
    /event\.key === 'Tab' && \(activeTab === 'skills' \|\| activeTab === 'mcp'\)/,
  )
})
