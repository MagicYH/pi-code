/**
 * Which file a tool call touched.
 *
 * pi's read, edit and write tools take `path`; `file_path`, Claude's name for it, is
 * read too when `path` is absent. This is the one reader (claude-rules, context-imports
 * and the command path-scope guard all go through it), and it resolves the value the way
 * pi's tools do before opening the file.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from '@earendil-works/pi-coding-agent'

import { isOlderPi } from './pi-floor.ts'

/** The tools that name a file pi-code acts on. */
const FILE_TOOLS: ReadonlySet<string> = new Set(['read', 'edit', 'write'])

/** The first pi whose file tools take a path as written. Before it they dropped a leading @
 * (which some models add) and turned Unicode spaces into plain ones. */
const KEEPS_PATHS_SINCE = '1.11.0'

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/** `~` expanded and a file:// URL decoded. */
function expanded(target: string): string {
  if (target === '~') return os.homedir()
  if (target.startsWith('~/') || (process.platform === 'win32' && target.startsWith('~\\'))) return path.join(os.homedir(), target.slice(2))
  if (!target.startsWith('file://')) return target
  try {
    return fileURLToPath(target)
  } catch {
    return target
  }
}

/** The spellings pi tries, in its order, when a tool needs an existing file: as written and
 * as macOS may spell the name (a narrow space before AM/PM, decomposed accents, a curly
 * apostrophe), then the same with plain spaces. */
function spellings(target: string): string[] {
  return [target, target.replace(UNICODE_SPACES, ' ')].flatMap((base) => {
    const decomposed = base.normalize('NFD')
    return [base, base.replace(/ (AM|PM)\./gi, '\u202F$1.'), decomposed, base.replace(/'/g, '\u2019'), decomposed.replace(/'/g, '\u2019')]
  })
}

/** Whether a name is taken. Like pi, only ENOENT counts as absent. */
function isTaken(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** `target` as pi's file tool `tool` reads it before resolving against `cwd`. pi does this
 * in dist/core/tools/path-utils, which the package does not export. A reader that differs
 * judges another file than the one pi opens: a command scoped to `Read(*.md)` allowed
 * `~/secret/notes.md`, read as <cwd>/~/secret.
 * Exported for the hook `if` filter, which judges the same paths against the same rules
 * but reaches them through tool names this module's FILE_TOOLS set does not cover. */
export function asPiReadsIt(target: string, tool: string, cwd: string, piVersion: string = VERSION): string {
  if (isOlderPi(piVersion, KEEPS_PATHS_SINCE)) return expanded(target.replace(UNICODE_SPACES, ' ').replace(/^@/, ''))
  // write creates what it is given; the other tools look for a file that is there.
  if (tool === 'write') return expanded(target)
  // A URL is decoded first: it is its path that is spelled differently.
  const written = target.startsWith('file://') ? expanded(target) : target
  const candidates = [...new Set(spellings(written))].map(expanded)
  if (candidates.length === 1) return candidates[0]
  return candidates.find((candidate) => isTaken(path.resolve(cwd, candidate))) ?? candidates[0]
}

/** The path a file tool call named, or undefined for any other tool, an errored call,
 * or a call that named none. Normalised as pi normalises it, and still relative when
 * the model gave a relative path: callers resolve it against `cwd` too. */
export function fileToolTarget(event: { toolName: string; input?: unknown; isError?: boolean }, cwd: string): string | undefined {
  if (event.isError === true) return undefined
  if (!FILE_TOOLS.has(event.toolName)) return undefined
  const input = event.input as { path?: unknown; file_path?: unknown } | undefined
  const target = typeof input?.path === 'string' ? input.path : input?.file_path
  return typeof target === 'string' && target.length > 0 ? asPiReadsIt(target, event.toolName, cwd) : undefined
}
