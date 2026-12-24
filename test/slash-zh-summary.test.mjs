import assert from 'node:assert/strict'
import test from 'node:test'

import {
  __resetSlashStateForTests,
  formatSlashSkillDescription,
  installSlashFuzzy,
  warmSlashSkill,
  wrapSkillSource,
} from '../src/client/slash-source.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('formatSlashSkillDescription prefers rating tier + Chinese oneLiner and clamps length', () => {
  assert.equal(
    formatSlashSkillDescription({
      ratingTier: 'A',
      ratingScore: 91,
      oneLiner: '撰写玩法和系统设计提案',
      description: 'Write gameplay and system design proposals',
    }),
    '[A] 撰写玩法和系统设计提案',
  )

  assert.equal(
    formatSlashSkillDescription({
      ratingTier: 's',
      oneLiner: '制定跨项目架构方案',
      prefix: '跨项目 · ',
    }),
    '跨项目 · [S] 制定跨项目架构方案',
  )

  // Tier without a Chinese summary keeps the original (English) description.
  assert.equal(
    formatSlashSkillDescription({
      ratingTier: 'B',
      description: 'English fallback description',
    }),
    '[B] English fallback description',
  )

  // Chinese summary without a tier still replaces the original description.
  assert.equal(
    formatSlashSkillDescription({
      oneLiner: '纯中文摘要',
      description: 'plain description',
    }),
    '纯中文摘要',
  )

  // No metadata at all falls back to the original description unchanged.
  assert.equal(
    formatSlashSkillDescription({ description: 'Only original description' }),
    'Only original description',
  )

  // Identical oneLiner and description are never repeated.
  const identical = '完全相同的一句话'
  assert.equal(
    formatSlashSkillDescription({
      ratingTier: 'A',
      oneLiner: identical,
      description: identical,
    }),
    `[A] ${identical}`,
  )

  // Whitespace/newlines are collapsed for a single-line popup entry.
  assert.equal(
    formatSlashSkillDescription({ oneLiner: '  第一行\n  第二行  ', description: 'x' }),
    '第一行 第二行',
  )

  // Over-long display text is clamped to 160 chars with an ellipsis.
  const long = '长'.repeat(300)
  const clamped = formatSlashSkillDescription({ ratingTier: 'A', oneLiner: long })
  assert.equal(clamped.length, 160)
  assert.ok(clamped.startsWith('[A] '))
  assert.ok(clamped.endsWith('…'))
})

test('borrow candidate shows [tier] + Chinese oneLiner while insertion stays /name ', async () => {
  __resetSlashStateForTests()
  try {
    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates() {
        return [{ name: 'local-skill', description: '本地技能' }]
      },
      onPick(args) {
        return { text: `/${args.candidate.name} ` }
      },
    }

    const unwrap = wrapSkillSource(source, {
      rank: (items) => items,
      order: -1,
      borrowSource: async () => ({
        ok: true,
        items: [
          {
            stableSkillId: 'gdd:proposal',
            name: 'proposal',
            projectName: 'gdd',
            description: 'Write gameplay and system design proposals',
            ratingTier: 'A',
            ratingScore: 91,
            oneLiner: '撰写玩法和系统设计提案',
            alreadyVisible: false,
            alreadyGranted: false,
            duplicateId: false,
            ambiguous: false,
          },
        ],
      }),
    })

    warmSlashSkill('sess_borrow_zh')
    await sleep(80)

    const items = await source.candidates({ sessionId: 'sess_borrow_zh' }, { query: '' })
    const borrowed = items.find((item) => item.borrowCandidate === true)
    assert.ok(borrowed, 'borrowed candidate should be appended')
    assert.equal(borrowed.name, 'proposal')
    assert.equal(
      borrowed.description,
      '[跨项目·gdd] [A] 撰写玩法和系统设计提案',
    )
    assert.equal(borrowed.insertText, '/proposal ')
    assert.equal(borrowed.stableSkillId, 'gdd:proposal')

    const picked = source.onPick({
      candidate: borrowed,
      projection: { sessionId: 'sess_borrow_zh' },
    })
    assert.deepEqual(picked, { text: '/proposal ' })

    unwrap()
  } finally {
    __resetSlashStateForTests()
  }
})

test('local candidate enrichment via getCatalogMeta never mutates host objects and survives throwing callbacks', async () => {
  __resetSlashStateForTests()
  try {
    const originals = [
      {
        name: 'proposal',
        description: 'English original',
        text: '/proposal ',
        marker: 'keep-me',
      },
      { name: 'no-meta', description: 'Unchanged description', text: '/no-meta ' },
      { name: 'boom', description: 'Survives a throw', text: '/boom ' },
      { name: 'tier-only', description: 'English description', text: '/tier-only ' },
    ]
    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates() {
        return originals
      },
      onPick(args) {
        return { text: `/${args.candidate.name} ` }
      },
    }

    const metaCalls = []
    const unwrap = wrapSkillSource(source, {
      rank: (items) => items,
      getCatalogMeta: (name) => {
        metaCalls.push(name)
        if (name === 'boom') throw new Error('catalogue unavailable')
        if (name === 'no-meta') return undefined
        if (name === 'tier-only') return { ratingTier: 'B', description: 'ignored' }
        return {
          ratingTier: 'A',
          ratingScore: 91,
          oneLiner: '撰写玩法和系统设计提案',
        }
      },
    })

    // First call: cache miss path (returns enriched copies).
    const first = await source.candidates({ sessionId: 'sess_local_zh' }, { query: '' })
    // Second call: cache hit path (must also return enriched copies).
    const second = await source.candidates({ sessionId: 'sess_local_zh' }, { query: '' })

    for (const items of [first, second]) {
      const byName = (name) => items.find((item) => item.name === name)

      const enriched = byName('proposal')
      assert.equal(enriched.description, '[A] 撰写玩法和系统设计提案')
      assert.equal(enriched.name, 'proposal')
      assert.equal(enriched.text, '/proposal ')
      assert.equal(enriched.marker, 'keep-me')
      assert.notEqual(enriched, originals[0], 'enriched candidate must be a copy')

      assert.equal(byName('no-meta').description, 'Unchanged description')
      assert.equal(byName('boom').description, 'Survives a throw')
      assert.equal(byName('tier-only').description, '[B] English description')
    }

    // Host's original candidate objects remain untouched.
    assert.equal(originals[0].description, 'English original')
    assert.equal(originals[0].text, '/proposal ')
    assert.equal(originals[2].description, 'Survives a throw')
    assert.deepEqual(source.onPick({ candidate: first[0] }), { text: '/proposal ' })
    assert.ok(metaCalls.length > 0)

    unwrap()
  } finally {
    __resetSlashStateForTests()
  }

  // A getCatalogMeta that always throws must not break the / menu.
  __resetSlashStateForTests()
  try {
    const source = {
      trigger: '/',
      name: 'skill',
      async candidates() {
        return [{ name: 'alpha', description: 'Alpha description', text: '/alpha ' }]
      },
    }
    wrapSkillSource(source, {
      rank: (items) => items,
      getCatalogMeta: () => {
        throw new Error('metadata lookup failed')
      },
    })
    const items = await source.candidates({ sessionId: 'sess_meta_throw' }, { query: '' })
    assert.deepEqual(items, [{ name: 'alpha', description: 'Alpha description', text: '/alpha ' }])
  } finally {
    __resetSlashStateForTests()
  }
})

test('installSlashFuzzy accepts getCatalogMeta in options and forwards it to local candidates', async () => {
  __resetSlashStateForTests()
  try {
    const source = {
      trigger: '/',
      name: 'skill',
      order: 2,
      async candidates() {
        return [{ name: 'alpha', description: 'Alpha English' }]
      },
      onPick(args) {
        return { text: `/${args.candidate.name} ` }
      },
    }
    const service = { live: { sources: [source] } }
    const dispose = installSlashFuzzy(
      service,
      { rank: (items) => items, order: -1 },
      {
        attempts: 0,
        intervalMs: 1,
        getCatalogMeta: (name) => (name === 'alpha'
          ? { ratingTier: 'S', ratingScore: 98, oneLiner: '测试选项元数据' }
          : undefined),
      },
    )

    const items = await source.candidates({ sessionId: 'sess_options_meta' }, { query: '' })
    assert.equal(items[0].description, '[S] 测试选项元数据')
    assert.equal(items[0].name, 'alpha')
    assert.deepEqual(source.onPick({ candidate: items[0] }), { text: '/alpha ' })
    dispose()
  } finally {
    __resetSlashStateForTests()
  }
})
