/**
 * Bidirectional state synchronization between `dsh-skill-picker` (小闪电) and
 * `@michengai/dsh-skills-manager` (`$DSH_HOME/skills-manager/state.json`).
 *
 * @module dsh-skill-picker/skills-manager-sync
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { dshHome } from './patch-ui-skill.js'

let stateWriteQueue = Promise.resolve()

function enqueueWrite(task) {
  const run = stateWriteQueue.then(task, task)
  stateWriteQueue = run.catch(() => {})
  return run
}

/** Path to `@michengai/dsh-skills-manager`'s `state.json`. */
export function skillsManagerStatePath() {
  return path.join(dshHome(), 'skills-manager', 'state.json')
}

/** Read `skills-manager/state.json`, or null when missing/unreadable. */
export async function readSkillsManagerState() {
  try {
    const raw = await readFile(skillsManagerStatePath(), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Whether `skillName` in `sourceKey` is disabled by `skills-manager/state.json`. */
export function isDisabledBySkillsManager(state, sourceKey, skillName) {
  if (!state || !sourceKey || !skillName) return false
  if (state.sources && state.sources[sourceKey] === false) return true
  const list = state.disabledSkills?.[sourceKey]
  return Array.isArray(list) && list.includes(skillName)
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Compute a `skills-manager` project source key (`<prefix>:<sha256_16>`)
 * for a workspace root (`normalizePathForCompare(realpath(cwd))`).
 */
async function projectSourceKey(prefix, cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  let canonical = path.resolve(cwd)
  try {
    canonical = await realpath(canonical)
  } catch {
    // Keep resolved path when cwd does not exist on disk yet.
  }
  const identity = normalizePathForCompare(canonical)
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 16)
  return `${prefix}:${hash}`
}

/**
 * Compute `@michengai/dsh-skills-manager`'s `project-agents:<sha256_16>` key
 * for a workspace root (`projectIdentity(realpath(cwd))`).
 */
export function projectAgentsSourceKey(cwd) {
  return projectSourceKey('project-agents', cwd)
}

/**
 * Compute `@michengai/dsh-skills-manager`'s `project-dsh:<sha256_16>` key
 * for a workspace root (`projectIdentity(realpath(cwd))`).
 */
export function projectDshSourceKey(cwd) {
  return projectSourceKey('project-dsh', cwd)
}

/**
 * Map a skill path (`~/.dsh/skills/x`, `~/.agents/skills/x`, `<cwd>/.agents/skills/x`,
 * or `<cwd>/.dsh/skills/x`) to its `skills-manager` source key.
 */
export async function sourceKeyForSkillPath(targetPath, cwd) {
  if (typeof targetPath !== 'string' || targetPath === '') return undefined
  const parent = normalizePathForCompare(path.dirname(targetPath))
  const dshRoot = normalizePathForCompare(path.join(dshHome(), 'skills'))
  if (parent === dshRoot) return 'dsh'
  const agentsHome = process.env.DSH_AGENTS_HOME ?? path.join(os.homedir(), '.agents')
  const agentsRoot = normalizePathForCompare(path.join(agentsHome, 'skills'))
  if (parent === agentsRoot) return 'agents'
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    let canonicalCwd = path.resolve(cwd)
    try {
      canonicalCwd = await realpath(canonicalCwd)
    } catch {
      // Keep resolved path when cwd does not exist on disk yet.
    }
    const candidates = new Set([normalizePathForCompare(cwd), normalizePathForCompare(canonicalCwd)])
    for (const root of candidates) {
      if (parent === normalizePathForCompare(path.join(root, '.agents', 'skills'))) {
        return projectAgentsSourceKey(cwd)
      }
      if (parent === normalizePathForCompare(path.join(root, '.dsh', 'skills'))) {
        return projectDshSourceKey(cwd)
      }
    }
  }
  const agentsMarker = `${path.sep}.agents${path.sep}skills`
  if (parent.endsWith(agentsMarker)) {
    const projectRoot = parent.slice(0, -agentsMarker.length)
    if (projectRoot !== '') return projectAgentsSourceKey(projectRoot)
  }
  const dshMarker = `${path.sep}.dsh${path.sep}skills`
  if (parent.endsWith(dshMarker)) {
    const projectRoot = parent.slice(0, -dshMarker.length)
    if (projectRoot !== '') return projectDshSourceKey(projectRoot)
  }
  return undefined
}

/**
 * Update `disabledSkills[sourceKey]` and `enabledSkills[sourceKey]` in
 * `$DSH_HOME/skills-manager/state.json` atomically without touching `SKILL.md`.
 */
export function setSkillsManagerSkillEnabled(sourceKey, skillName, enabled) {
  return enqueueWrite(async () => {
    const file = skillsManagerStatePath()
    let current = await readSkillsManagerState()
    if (!current) {
      current = {
        version: 1,
        sources: {},
        disabledSkills: {},
        enabledSkills: {},
        categories: {},
        categoryMembers: {},
        categoryOrder: {},
        customNotes: {},
      }
    }
    const disabledSkills = { ...(current.disabledSkills ?? {}) }
    const enabledSkills = { ...(current.enabledSkills ?? {}) }
    const disabledSet = new Set(Array.isArray(disabledSkills[sourceKey]) ? disabledSkills[sourceKey] : [])
    const enabledSet = new Set(Array.isArray(enabledSkills[sourceKey]) ? enabledSkills[sourceKey] : [])

    if (enabled) {
      disabledSet.delete(skillName)
      enabledSet.add(skillName)
    } else {
      enabledSet.delete(skillName)
      disabledSet.add(skillName)
    }

    disabledSkills[sourceKey] = [...disabledSet].sort()
    enabledSkills[sourceKey] = [...enabledSet].sort()

    const next = {
      ...current,
      version: current.version ?? 1,
      disabledSkills,
      enabledSkills,
    }

    await mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`
    try {
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      await rename(tmp, file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
    return { sourceKey, name: skillName, enabled: enabled === true }
  })
}
