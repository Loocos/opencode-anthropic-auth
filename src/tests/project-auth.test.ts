import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import {
  ensureGitignored,
  findProjectAuthPath,
  resolveProjectAuthWritePath,
} from '../project-auth'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-auth-unit-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function authPathIn(dir: string) {
  return join(dir, '.opencode', 'anthropic-auth.json')
}

function touchAuthFile(dir: string) {
  mkdirSync(join(dir, '.opencode'), { recursive: true })
  writeFileSync(authPathIn(dir), '{}')
}

describe('findProjectAuthPath', () => {
  test('returns undefined when no project file exists', () => {
    expect(findProjectAuthPath({ directory: root })).toBeUndefined()
  })

  test('returns undefined when no roots are given', () => {
    expect(findProjectAuthPath({})).toBeUndefined()
  })

  test('finds the file in the launch directory', () => {
    touchAuthFile(root)
    expect(findProjectAuthPath({ directory: root })).toBe(authPathIn(root))
  })

  test('falls back to the worktree root when started in a subfolder', () => {
    touchAuthFile(root)
    const sub = join(root, 'packages', 'app')
    expect(findProjectAuthPath({ directory: sub, worktree: root })).toBe(
      authPathIn(root),
    )
  })

  test('a subfolder file overrides the worktree root file', () => {
    const sub = join(root, 'packages', 'app')
    touchAuthFile(root)
    touchAuthFile(sub)
    expect(findProjectAuthPath({ directory: sub, worktree: root })).toBe(
      authPathIn(sub),
    )
  })

  test('ignores the filesystem root that OpenCode reports for non-git folders', () => {
    const fsRoot = parse(root).root
    expect(findProjectAuthPath({ directory: root, worktree: fsRoot })).toBe(
      undefined,
    )
    // And a launch directory that IS the filesystem root is never scanned.
    expect(findProjectAuthPath({ directory: fsRoot })).toBeUndefined()
  })
})

describe('resolveProjectAuthWritePath', () => {
  test('prefers an existing project file', () => {
    const sub = join(root, 'packages', 'app')
    touchAuthFile(sub)
    expect(
      resolveProjectAuthWritePath({ directory: sub, worktree: root }),
    ).toBe(authPathIn(sub))
  })

  test('defaults to the worktree root', () => {
    const sub = join(root, 'packages', 'app')
    expect(
      resolveProjectAuthWritePath({ directory: sub, worktree: root }),
    ).toBe(authPathIn(root))
  })

  test('uses the launch directory when there is no usable worktree', () => {
    expect(
      resolveProjectAuthWritePath({
        directory: root,
        worktree: parse(root).root,
      }),
    ).toBe(authPathIn(root))
  })

  test('returns undefined without a usable project directory', () => {
    expect(resolveProjectAuthWritePath({})).toBeUndefined()
    expect(
      resolveProjectAuthWritePath({ worktree: parse(root).root }),
    ).toBeUndefined()
  })
})

describe('ensureGitignored', () => {
  const gitignore = () => join(root, '.opencode', '.gitignore')

  test('creates .opencode/.gitignore with the auth file pattern', () => {
    ensureGitignored(authPathIn(root))
    expect(readFileSync(gitignore(), 'utf8')).toBe('anthropic-auth.json*\n')
  })

  test('appends to an existing .gitignore without clobbering it', () => {
    mkdirSync(join(root, '.opencode'), { recursive: true })
    writeFileSync(gitignore(), 'node_modules\nbun.lock')
    ensureGitignored(authPathIn(root))
    expect(readFileSync(gitignore(), 'utf8')).toBe(
      'node_modules\nbun.lock\nanthropic-auth.json*\n',
    )
  })

  test('is idempotent', () => {
    ensureGitignored(authPathIn(root))
    ensureGitignored(authPathIn(root))
    expect(readFileSync(gitignore(), 'utf8')).toBe('anthropic-auth.json*\n')
  })

  test('leaves a .gitignore that already covers the file alone', () => {
    mkdirSync(join(root, '.opencode'), { recursive: true })
    writeFileSync(gitignore(), '/anthropic-auth.json\r\n')
    ensureGitignored(authPathIn(root))
    expect(readFileSync(gitignore(), 'utf8')).toBe('/anthropic-auth.json\r\n')
  })

  test('never throws when the directory cannot be written', () => {
    // A path under a regular FILE can't be created as a directory.
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'x')
    expect(() =>
      ensureGitignored(join(blocker, '.opencode', 'anthropic-auth.json')),
    ).not.toThrow()
  })
})
