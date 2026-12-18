import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IDENTIFIER_PATTERN } from './types.js'

export interface PresetCard {
  readonly agent: string
  readonly pack: string
  readonly content: string
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/

function parseFrontmatterName(raw: string): string | null {
  const match = FRONTMATTER_RE.exec(raw)
  if (match === null) return null
  const frontmatter = match[1] ?? ''
  const nameMatch = /^name:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(frontmatter)
  return nameMatch?.[1]?.trim() ?? null
}

function stripFrontmatter(raw: string): string {
  return raw.replace(FRONTMATTER_RE, '').trim()
}

export function defaultCastPluginDirs(
  cwd = process.cwd(),
  homeDir = os.homedir(),
): readonly string[] {
  const dirs: string[] = []
  const envDirs = process.env.THEATER_CAST_DIRS
  if (typeof envDirs === 'string' && envDirs.trim() !== '') {
    for (const part of envDirs.split(path.delimiter)) {
      const trimmed = part.trim()
      if (trimmed !== '') dirs.push(path.resolve(trimmed))
    }
  }
  dirs.push(path.resolve(cwd, '.agents', 'plugins'))
  dirs.push(path.resolve(homeDir, '.gemini', 'config', 'plugins'))
  return [...new Set(dirs)]
}

/**
 * Look up a read-only preset character card from installed Antigravity plugin
 * directories (`<pluginDir>/<pack>/agents/*.md`) by agent name.
 * Validates `agentName` strictly against IDENTIFIER_PATTERN to prevent path traversal.
 */
export function findPresetCard(
  agentName: string,
  pluginDirs: readonly string[] = defaultCastPluginDirs(),
): PresetCard | null {
  const trimmed = agentName.trim()
  if (!IDENTIFIER_PATTERN.test(trimmed)) return null

  for (const rootDir of pluginDirs) {
    if (!fs.existsSync(rootDir)) continue
    let packEntries: fs.Dirent[]
    try {
      packEntries = fs.readdirSync(rootDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const packEntry of packEntries) {
      if (!packEntry.isDirectory()) continue
      const agentsDir = path.join(rootDir, packEntry.name, 'agents')
      if (!fs.existsSync(agentsDir)) continue

      // Fast path: filename matches `<agentName>.md`
      const directFile = path.join(agentsDir, `${trimmed}.md`)
      if (fs.existsSync(directFile)) {
        try {
          const raw = fs.readFileSync(directFile, 'utf8')
          const declaredName = parseFrontmatterName(raw)
          if (declaredName === null || declaredName === trimmed) {
            const content = stripFrontmatter(raw)
            if (content !== '') {
              return { agent: trimmed, pack: packEntry.name, content }
            }
          }
        } catch {
          // Ignore unreadable files and continue searching
        }
      }

      // Fallback: match YAML frontmatter `name:` inside the same agents/ directory
      let agentFiles: fs.Dirent[]
      try {
        agentFiles = fs.readdirSync(agentsDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const fileEntry of agentFiles) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue
        if (fileEntry.name === `${trimmed}.md`) continue
        try {
          const raw = fs.readFileSync(path.join(agentsDir, fileEntry.name), 'utf8')
          if (parseFrontmatterName(raw) === trimmed) {
            const content = stripFrontmatter(raw)
            if (content !== '') {
              return { agent: trimmed, pack: packEntry.name, content }
            }
          }
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }

  return null
}
