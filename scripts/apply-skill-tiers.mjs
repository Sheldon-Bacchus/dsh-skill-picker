#!/usr/bin/env node
/**
 * Idempotent Skill Two-Tier Governance Script (T007).
 *
 * - Tier A (globalWhitelist, <= maxGlobalSkills): model-invocable, stays in model catalog.
 * - Tier B (all other skills): writes `disable-model-invocation: true` in SKILL.md frontmatter
 *   so 0 tokens are injected into model context, while remaining 100% user-invocable via ⚡ and `/`.
 *
 * Usage:
 *   node scripts/apply-skill-tiers.mjs --dry-run
 *   node scripts/apply-skill-tiers.mjs --apply
 *   node scripts/apply-skill-tiers.mjs --rollback <backup-dir>
 */

import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../config/skill-tiers.json')
const FORBIDDEN_LEGACY_KEYS = ['disableModelInvocation', 'modelInvocable', 'userInvocable']

function resolveDshHome() {
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '') {
    return process.env.DSH_HOME.trim()
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir()
  const idx = home.search(/[\\/]\.dsh(?:[\\/]|$)/)
  if (idx !== -1) {
    return home.slice(0, idx + 5)
  }
  return path.join(home, '.dsh')
}

function defaultSkillsDir() {
  return path.join(resolveDshHome(), 'skills')
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function parseFrontmatterName(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return undefined
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^name:\s*(.+)$/)
    if (kv) {
      return kv[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  return undefined
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

/**
 * Compute updated SKILL.md content for Tier A (ensure no `disable-model-invocation: true`)
 * or Tier B (ensure `disable-model-invocation: true`).
 * Never writes `user-invocable: false` or legacy camelCase keys.
 */
export function transformSkillFrontmatter(content, { tier, fallbackName }) {
  const eol = detectEol(content)
  const fmMatch = content.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))([\s\S]*)$/)

  if (!fmMatch) {
    if (tier === 'A') return { changed: false, next: content }
    const next = `---${eol}name: ${fallbackName}${eol}disable-model-invocation: true${eol}---${eol}${eol}${content}`
    return { changed: true, next }
  }

  const [, open, body, close, rest] = fmMatch
  const lines = body.split(/\r?\n/)

  // Guard against writing legacy keys; strip any legacy camelCase key if encountered? No, leave unrelated lines untouched unless matching key.
  for (const line of lines) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (kv && FORBIDDEN_LEGACY_KEYS.includes(kv[1])) {
      throw new Error(`Refusing to modify skill with legacy key "${kv[1]}" — please clean manually first.`)
    }
  }

  const idx = lines.findIndex((line) => /^disable-model-invocation:\s*/.test(line))

  if (tier === 'B') {
    if (idx >= 0) {
      const currentVal = lines[idx].replace(/^disable-model-invocation:\s*/, '').trim().toLowerCase()
      if (currentVal === 'true') {
        return { changed: false, next: content }
      }
      lines[idx] = 'disable-model-invocation: true'
    } else {
      lines.push('disable-model-invocation: true')
    }
    const next = `${open}${lines.join(eol)}${close}${rest}`
    return { changed: next !== content, next }
  }

  // Tier A: remove `disable-model-invocation` if present
  if (idx >= 0) {
    lines.splice(idx, 1)
    const next = `${open}${lines.join(eol)}${close}${rest}`
    return { changed: next !== content, next }
  }

  return { changed: false, next: content }
}

export async function loadTierConfig(configPath = DEFAULT_CONFIG_PATH) {
  const raw = await readFile(configPath, 'utf8')
  const config = JSON.parse(raw)
  if (!config || typeof config !== 'object') {
    throw new Error(`Invalid tier config: ${configPath}`)
  }
  if (config.version !== 1) {
    throw new Error(`Unsupported skill-tiers version: ${config.version} (expected 1)`)
  }
  if (!Number.isInteger(config.maxGlobalSkills) || config.maxGlobalSkills < 10 || config.maxGlobalSkills > 25) {
    throw new Error(`Invalid maxGlobalSkills: ${config.maxGlobalSkills} (must be integer 10..25)`)
  }
  if (!Array.isArray(config.globalWhitelist)) {
    throw new Error('globalWhitelist must be an array')
  }
  const uniqueWhitelist = [...new Set(config.globalWhitelist.map((s) => String(s).trim()).filter(Boolean))]
  if (uniqueWhitelist.length > config.maxGlobalSkills) {
    throw new Error(`globalWhitelist length (${uniqueWhitelist.length}) exceeds maxGlobalSkills (${config.maxGlobalSkills})`)
  }
  return {
    version: config.version,
    maxGlobalSkills: config.maxGlobalSkills,
    globalWhitelist: uniqueWhitelist,
  }
}

export async function runTierMigration({
  mode = 'dry-run',
  configPath = DEFAULT_CONFIG_PATH,
  skillsDir = defaultSkillsDir(),
  backupRoot = path.join(resolveDshHome(), 'skill-backups'),
} = {}) {
  const config = await loadTierConfig(configPath)
  const whitelist = new Set(config.globalWhitelist)

  const entries = await readdir(skillsDir, { withFileTypes: true })
  const plan = []
  const seenTierA = new Set()

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dirPath = path.join(skillsDir, entry.name)
    try {
      if (!(await stat(dirPath)).isDirectory()) continue
    } catch {
      continue
    }
    const skillMdPath = path.join(dirPath, 'SKILL.md')
    let content
    try {
      content = await readFile(skillMdPath, 'utf8')
    } catch {
      continue
    }
    const skillName = parseFrontmatterName(content) || entry.name
    const tier = whitelist.has(skillName) || whitelist.has(entry.name) ? 'A' : 'B'
    if (tier === 'A') {
      seenTierA.add(skillName)
      seenTierA.add(entry.name)
    }

    const { changed, next } = transformSkillFrontmatter(content, { tier, fallbackName: skillName })
    plan.push({
      dirName: entry.name,
      skillName,
      tier,
      skillMdPath,
      changed,
      original: content,
      next,
    })
  }

  plan.sort((a, b) => a.skillName.localeCompare(b.skillName))
  const tierACount = plan.filter((p) => p.tier === 'A').length
  const tierBCount = plan.filter((p) => p.tier === 'B').length
  const toChange = plan.filter((p) => p.changed)
  const missingWhitelist = config.globalWhitelist.filter((name) => !seenTierA.has(name))

  let backupDir = null
  if (mode === 'apply' && toChange.length > 0) {
    backupDir = path.join(backupRoot, `tier-migration-${timestampSlug()}`)
    await mkdir(backupDir, { recursive: true })
    const manifestEntries = []

    for (const item of toChange) {
      const itemBackupDir = path.join(backupDir, item.dirName)
      await mkdir(itemBackupDir, { recursive: true })
      const itemBackupPath = path.join(itemBackupDir, 'SKILL.md')
      await copyFile(item.skillMdPath, itemBackupPath)
      manifestEntries.push({
        dirName: item.dirName,
        skillName: item.skillName,
        tier: item.tier,
        originalPath: item.skillMdPath,
        backupPath: itemBackupPath,
      })
    }

    await writeFile(
      path.join(backupDir, 'manifest.json'),
      `${JSON.stringify({ createdAt: new Date().toISOString(), configPath, skillsDir, entries: manifestEntries }, null, 2)}\n`,
      'utf8',
    )

    for (const item of toChange) {
      await writeFile(item.skillMdPath, item.next, 'utf8')
    }
  }

  return {
    mode,
    skillsDir,
    totalScanned: plan.length,
    tierACount,
    tierBCount,
    maxGlobalSkills: config.maxGlobalSkills,
    changedCount: toChange.length,
    unchangedCount: plan.length - toChange.length,
    missingWhitelist,
    backupDir,
    changes: toChange.map((c) => ({ skillName: c.skillName, tier: c.tier, path: c.skillMdPath })),
  }
}

export async function rollbackTierMigration(backupDir, skillsDir = defaultSkillsDir()) {
  if (!backupDir) throw new Error('--rollback requires <backup-dir>')
  const resolvedBackup = path.resolve(backupDir)
  const manifestPath = path.join(resolvedBackup, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const targetRoot = path.resolve(manifest.skillsDir || skillsDir)
  const restored = []

  for (const entry of manifest.entries ?? []) {
    const dest = path.resolve(entry.originalPath)
    const rel = path.relative(targetRoot, dest)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Refusing to restore outside skillsDir: ${dest}`)
    }
    await copyFile(entry.backupPath, dest)
    restored.push(dest)
  }

  return { backupDir: resolvedBackup, restoredCount: restored.length, restored }
}

function parseCliArgs(argv) {
  const args = { mode: 'dry-run', configPath: DEFAULT_CONFIG_PATH, skillsDir: defaultSkillsDir(), rollbackDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') args.mode = 'dry-run'
    else if (arg === '--apply') args.mode = 'apply'
    else if (arg === '--rollback') {
      args.mode = 'rollback'
      args.rollbackDir = argv[++i] ?? ''
    } else if (arg === '--config') {
      args.configPath = path.resolve(argv[++i] ?? DEFAULT_CONFIG_PATH)
    } else if (arg === '--skills-dir') {
      args.skillsDir = path.resolve(argv[++i] ?? defaultSkillsDir())
    }
  }
  return args
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const cli = parseCliArgs(process.argv.slice(2))
  if (cli.mode === 'rollback') {
    const res = await rollbackTierMigration(cli.rollbackDir, cli.skillsDir)
    console.log(JSON.stringify(res, null, 2))
  } else {
    const res = await runTierMigration({
      mode: cli.mode,
      configPath: cli.configPath,
      skillsDir: cli.skillsDir,
    })
    console.log(JSON.stringify(res, null, 2))
  }
}
