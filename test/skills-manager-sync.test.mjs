import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { scanSkills } from '../src/index.js'
import {
  isDisabledBySkillsManager,
  projectAgentsSourceKey,
  projectDshSourceKey,
  readSkillsManagerState,
  setSkillsManagerSkillEnabled,
  sourceKeyForSkillPath,
} from '../src/skills-manager-sync.js'

test('skills-manager-sync: reads and updates state.json and reflects in scanSkills', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'skill-picker-mgr-sync-'))
  const prevHome = process.env.DSH_HOME
  const prevAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = tmpHome
  process.env.DSH_AGENTS_HOME = path.join(tmpHome, '.agents')
  try {
    const skillDir = path.join(tmpHome, 'skills', 'demo-sync-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-sync-skill\ndescription: Sync demo\n---\nBody\n',
      'utf8',
    )

    let listed = await scanSkills()
    assert.equal(listed.find((s) => s.name === 'demo-sync-skill')?.disabled, false)

    await setSkillsManagerSkillEnabled('dsh', 'demo-sync-skill', false)
    const state = await readSkillsManagerState()
    assert.equal(isDisabledBySkillsManager(state, 'dsh', 'demo-sync-skill'), true)

    listed = await scanSkills()
    assert.equal(listed.find((s) => s.name === 'demo-sync-skill')?.disabled, true)

    // SKILL.md must remain intact on disk so dsh-skills-manager still sees it.
    const onDisk = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8')
    assert.match(onDisk, /demo-sync-skill/)

    await setSkillsManagerSkillEnabled('dsh', 'demo-sync-skill', true)
    listed = await scanSkills()
    assert.equal(listed.find((s) => s.name === 'demo-sync-skill')?.disabled, false)

    // Project-level .agents/skills sync
    const projRoot = path.join(tmpHome, 'proj-a')
    const projSkillDir = path.join(projRoot, '.agents', 'skills', 'proj-sync-skill')
    await mkdir(projSkillDir, { recursive: true })
    await writeFile(
      path.join(projSkillDir, 'SKILL.md'),
      '---\nname: proj-sync-skill\ndescription: Proj sync demo\n---\nBody\n',
      'utf8',
    )
    const projKey = await projectAgentsSourceKey(projRoot)
    await setSkillsManagerSkillEnabled(projKey, 'proj-sync-skill', false)
    listed = await scanSkills(projRoot)
    assert.equal(listed.find((s) => s.name === 'proj-sync-skill')?.disabled, true)

    // Project-level .dsh/skills sync (`project-dsh:<sha256_16>`)
    const projDshSkillDir = path.join(projRoot, '.dsh', 'skills', 'proj-dsh-skill')
    await mkdir(projDshSkillDir, { recursive: true })
    await writeFile(
      path.join(projDshSkillDir, 'SKILL.md'),
      '---\nname: proj-dsh-skill\ndescription: Proj dsh sync demo\n---\nBody\n',
      'utf8',
    )
    const projDshKey = await projectDshSourceKey(projRoot)
    assert.match(projDshKey, /^project-dsh:[0-9a-f]{16}$/)
    assert.equal(await sourceKeyForSkillPath(projDshSkillDir, projRoot), projDshKey)
    assert.equal(await sourceKeyForSkillPath(projDshSkillDir), projDshKey)

    listed = await scanSkills(projRoot)
    assert.equal(listed.find((s) => s.name === 'proj-dsh-skill')?.disabled, false)

    await setSkillsManagerSkillEnabled(projDshKey, 'proj-dsh-skill', false)
    listed = await scanSkills(projRoot)
    assert.equal(listed.find((s) => s.name === 'proj-dsh-skill')?.disabled, true)

    await setSkillsManagerSkillEnabled(projDshKey, 'proj-dsh-skill', true)
    listed = await scanSkills(projRoot)
    assert.equal(listed.find((s) => s.name === 'proj-dsh-skill')?.disabled, false)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = prevAgents
    await rm(tmpHome, { recursive: true, force: true })
  }
})
