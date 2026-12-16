import test from 'node:test'
import assert from 'node:assert/strict'
import { createPickerCatalogMatcher } from '../src/client/skills-manager-bridge-core.js'
import { matchCatalogSkill } from '../src/client/skill-scope-client.js'

test('picker catalog resolves identity before name, never guesses duplicate names', () => {
  const skills = [
    { name: 'alpha', stableSkillId: 'dsh/a', path: 'D:/A' },
    { name: 'alpha', stableSkillId: 'agents/a', path: 'D:/other' },
    { name: 'beta', stableSkillId: 'dsh/b' },
  ]
  const lookup = createPickerCatalogMatcher(skills)
  for (const target of [
    { name: 'alpha', stableSkillId: 'dsh/a', path: 'D:/other' },
    { name: 'alpha', path: 'd:/OTHER/SKILL.md' },
    { name: 'alpha', rootKey: 'agents' },
    { name: 'alpha' }, { name: 'BETA' }, { name: 'missing' },
  ]) assert.equal(lookup(target), matchCatalogSkill(target, skills))
})
