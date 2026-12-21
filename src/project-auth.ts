import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, parse, resolve } from 'node:path'

/**
 * Per-project auth file support.
 *
 * A project can pin its own Claude account(s) by placing a file at
 * `<project>/.opencode/anthropic-auth.json`. The file uses the same format as
 * the global `accounts.json` (see `AccountStore`). When present, requests made
 * from that project use ONLY the accounts in it — they never fall back to the
 * global pool, so a work project can't silently bill a personal subscription.
 * When absent, the global login is used exactly as before.
 */

export const PROJECT_AUTH_DIR = '.opencode'
export const PROJECT_AUTH_FILE = 'anthropic-auth.json'

/** The directories OpenCode reports for the current project. */
export type ProjectRoots = {
  /** The directory OpenCode was started in (may be a subfolder of the repo). */
  directory?: string
  /** The git worktree root; OpenCode reports `/` for non-git folders. */
  worktree?: string
}

/** Normalize a directory, rejecting empty values and the filesystem root. */
function usableRoot(dir: string | undefined): string | undefined {
  if (!dir) return undefined
  const abs = resolve(dir)
  // OpenCode reports the worktree as `/` outside a git repository. Treat any
  // filesystem root as "no project" rather than scanning `/.opencode`.
  if (abs === parse(abs).root) return undefined
  return abs
}

function authPathIn(root: string): string {
  return join(root, PROJECT_AUTH_DIR, PROJECT_AUTH_FILE)
}

/**
 * Locate an existing project auth file. The launch directory is checked first
 * (so a subfolder can override the repo root), then the worktree root.
 * Returns `undefined` when the project has no auth file.
 */
export function findProjectAuthPath(roots: ProjectRoots): string | undefined {
  const seen = new Set<string>()
  for (const dir of [roots.directory, roots.worktree]) {
    const root = usableRoot(dir)
    if (!root || seen.has(root)) continue
    seen.add(root)
    const path = authPathIn(root)
    if (existsSync(path)) return path
  }
  return undefined
}

/**
 * Where a project-scoped login should be written: an existing project auth file
 * if there is one, otherwise `<workspace root>/.opencode/anthropic-auth.json`
 * (the git worktree when known, else the launch directory). Returns
 * `undefined` when OpenCode gave us no usable project directory.
 */
export function resolveProjectAuthWritePath(
  roots: ProjectRoots,
): string | undefined {
  const existing = findProjectAuthPath(roots)
  if (existing) return existing
  const root = usableRoot(roots.worktree) ?? usableRoot(roots.directory)
  return root ? authPathIn(root) : undefined
}

/**
 * Make sure the project auth file (and the temp files used for atomic writes)
 * are git-ignored, so a token can't be committed by accident. Appends to
 * `.opencode/.gitignore`, creating it if needed. Idempotent; never throws.
 */
export function ensureGitignored(authPath: string): void {
  try {
    const dir = dirname(authPath)
    const name = basename(authPath)
    const gitignorePath = join(dir, '.gitignore')
    const pattern = `${name}*`

    let current = ''
    try {
      current = readFileSync(gitignorePath, 'utf8')
    } catch {
      // No .gitignore yet — we'll create one.
    }

    const covered = new Set([name, `/${name}`, pattern, `/${pattern}`])
    if (current.split(/\r?\n/).some((line) => covered.has(line.trim()))) return

    mkdirSync(dir, { recursive: true })
    const separator = current && !current.endsWith('\n') ? '\n' : ''
    writeFileSync(gitignorePath, `${current}${separator}${pattern}\n`)
  } catch {
    // Best effort — a .gitignore problem must never break login.
  }
}
