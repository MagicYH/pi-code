/**
 * Content-level deduplication of the context files a turn delivers.
 *
 * pi loads one context file per directory from cwd up to the filesystem root, plus
 * the agent dir's own, and skips a file only when its path is already loaded. A user
 * who keeps the same guidelines in `~/AGENTS.md`, `~/Project/AGENTS.md` and
 * `~/Project/Source/AGENTS.md` gets three near-identical files in the prompt, and a
 * symlinked copy (an agent-dir `AGENTS.md` linked to `~/AGENTS.md`) is loaded twice
 * because the two paths differ.
 *
 * This pass removes repeated text while keeping every instruction in context:
 *
 * - `file`: an entry whose real path is the same as a later entry's is dropped; an
 *   entry whose content is the same as a later entry's becomes a one-line pointer to it.
 * - `section` (the default) also works inside files. A markdown section (heading and
 *   everything under it) whose text is the same as the section at the same heading path
 *   in a later file is replaced by a pointer; inside a section kept because it differs,
 *   each paragraph that the later file's same section also has is replaced the same way.
 *
 * The LAST copy is always the one kept. Context files are ordered from the most general
 * to the most specific, and where they disagree the later one wins; dropping a later copy
 * could let an intermediate, different version of the same section take over, while
 * dropping an earlier copy never changes which version is read last.
 *
 * Matching is exact after whitespace normalisation (line-end whitespace, blank-line runs),
 * fence-aware (a `#` line inside a code block is not a heading, a blank line inside one
 * does not end a paragraph), and scoped to the heading path, so the same paragraph under
 * two different headings is not a duplicate. A file's sole top-level heading is its title,
 * not a scope, so two files titled differently still match section by section. Units
 * shorter than MIN_UNIT_CHARS are left alone: a pointer would cost more than they do.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { type Fence, fenceMarker, stepFence } from './strip-comments.ts'
import { isRecord } from './values.ts'

export type DedupMode = 'off' | 'file' | 'section'

const MODES: ReadonlySet<string> = new Set(['off', 'file', 'section'])

/** The environment variable that overrides the setting, for one run or a test. */
export const DEDUP_ENV = 'PI_CODE_CONTEXT_DEDUP'

/** A section or paragraph shorter than this, once normalised, is never replaced. */
export const MIN_UNIT_CHARS = 48

export interface DedupFile {
  path: string
  content: string
}

export interface DedupOptions {
  /** Entries that are neither changed nor used to change others (managed memory). */
  pinned?: (file: DedupFile) => boolean
  /** The file's real path, for spotting one file loaded under two names. */
  realpath?: (file: string) => string
}

/** `PI_CODE_CONTEXT_DEDUP`, else `piCode.contextDedup` in pi's settings.json, else `section`. */
export function contextDedupMode(env: Record<string, string | undefined> = process.env, settingsFile: string = path.join(getAgentDir(), 'settings.json')): DedupMode {
  const fromEnv = env[DEDUP_ENV]?.trim().toLowerCase()
  if (fromEnv !== undefined && MODES.has(fromEnv)) return fromEnv as DedupMode
  try {
    const raw = fs.readFileSync(settingsFile, 'utf-8')
    const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
    const value = isRecord(parsed) && isRecord(parsed.piCode) ? parsed.piCode.contextDedup : undefined
    if (typeof value === 'string' && MODES.has(value)) return value as DedupMode
  } catch {
    // no settings file, or not JSON: the default
  }
  return 'section'
}

function defaultRealpath(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch {
    return file
  }
}

/** Text compared for identity: line-end whitespace and blank-line runs do not count. */
function normalize(lines: readonly string[]): string {
  return lines
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

interface Section {
  /** The heading line as written; undefined for the text before the first heading. */
  heading?: string
  /** The heading path that scopes this section's matches. */
  key: string
  /** Lines directly under the heading, before the first subsection. */
  body: string[]
  children: Section[]
}

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/

function headingKey(level: number, text: string): string {
  return `${level}:${text
    .replace(/[ \t]+#+$/, '')
    .replace(/\s+/g, ' ')
    .trim()}`
}

/** The file as a heading tree, ATX headings only and none inside fenced code. */
function parse(content: string): Section {
  const root: Section = { key: '', body: [], children: [] }
  const stack: Array<{ level: number; node: Section }> = [{ level: 0, node: root }]
  let fence: Fence | null = null
  for (const line of content.split('\n')) {
    const trimmed = line.trimStart()
    const step = stepFence(fence, trimmed, fenceMarker(trimmed))
    fence = step.fence
    const match = step.fenced ? null : HEADING.exec(line)
    if (match === null) {
      stack[stack.length - 1].node.body.push(line)
      continue
    }
    const level = match[1].length
    while (stack[stack.length - 1].level >= level) stack.pop()
    const parent = stack[stack.length - 1].node
    const node: Section = { heading: line, key: `${parent.key}\0${headingKey(level, match[2] ?? '')}`, body: [], children: [] }
    parent.children.push(node)
    stack.push({ level, node })
  }
  // A sole top-level heading with nothing before it is the document's title. It names
  // the file rather than a scope, so the sections under it match those of a file titled
  // differently: its subtree's keys drop the title.
  const [only] = root.children
  if (root.children.length === 1 && only.heading !== undefined && normalize(root.body) === '') rekey(only, '')
  return root
}

function rekey(node: Section, key: string): void {
  node.key = key
  for (const child of node.children) {
    const own = child.key.slice(child.key.lastIndexOf('\0'))
    rekey(child, `${key}${own}`)
  }
}

function sectionLines(node: Section): string[] {
  return [...(node.heading === undefined ? [] : [node.heading]), ...node.body, ...node.children.flatMap(sectionLines)]
}

/** Body lines as paragraphs: runs of non-blank lines, a fenced block never split. */
function paragraphs(lines: readonly string[]): Array<{ lines: string[]; blank: boolean }> {
  const out: Array<{ lines: string[]; blank: boolean }> = []
  let fence: Fence | null = null
  for (const line of lines) {
    const trimmed = line.trimStart()
    const step = stepFence(fence, trimmed, fenceMarker(trimmed))
    fence = step.fence
    const blank = !step.fenced && trimmed.length === 0
    const last = out[out.length - 1]
    if (last !== undefined && last.blank === blank) last.lines.push(line)
    else out.push({ lines: [line], blank })
  }
  return out
}

/** Text seen in files later in the context, each with the path of its last copy. */
interface LaterText {
  real: Map<string, string>
  files: Map<string, string>
  sections: Map<string, string>
  paragraphs: Map<string, string>
}

/** Record a file's own text, after it has been compared with the files after it. The
 * first path recorded for a text is kept: walking backwards, that is the last copy, the
 * one nothing later replaced. */
function remember(later: LaterText, file: DedupFile, real: string, tree: Section): void {
  const put = (map: Map<string, string>, key: string): void => {
    if (!map.has(key)) map.set(key, file.path)
  }
  put(later.real, real)
  put(later.files, normalize(file.content.split('\n')))
  const walk = (node: Section, isRoot: boolean): void => {
    if (!isRoot) put(later.sections, `${node.key}\0${normalize(sectionLines(node))}`)
    for (const paragraph of paragraphs(node.body)) {
      if (!paragraph.blank) put(later.paragraphs, `${node.key}\0${normalize(paragraph.lines)}`)
    }
    for (const child of node.children) walk(child, false)
  }
  walk(tree, true)
}

function quoted(heading: string): string {
  return `"${heading
    .replace(/^ {0,3}#+[ \t]*/, '')
    .replace(/[ \t]+#+[ \t]*$/, '')
    .trim()}"`
}

function sectionPointer(headings: string[], where: string): string {
  const named = headings.map(quoted).join(', ')
  return `[${headings.length === 1 ? 'Section' : 'Sections'} ${named} omitted: same text in ${where}, later in this context.]`
}

function paragraphPointer(count: number, where: string): string {
  return `[${count === 1 ? 'Paragraph' : `${count} paragraphs`} omitted: same text in this section of ${where}, later in this context.]`
}

/** A render in progress: the lines written so far, and how many of them are pointers
 * (none means the file came through whole). */
interface Output {
  lines: string[]
  pointers: number
}

/** Push a pointer on lines of its own, separated from what is around it. */
function pushPointer(out: Output, pointer: string): void {
  out.pointers += 1
  const last = out.lines[out.lines.length - 1]
  if (last !== undefined && last.trim() !== '') out.lines.push('')
  out.lines.push(pointer, '')
}

/** A body with each paragraph a later file's same section also has replaced by a pointer;
 * consecutive replaced paragraphs from the same file share one. */
function renderBody(node: Section, later: LaterText, out: Output): void {
  const pending: { count: number; where?: string } = { count: 0 }
  const flush = (): void => {
    if (pending.count > 0 && pending.where !== undefined) pushPointer(out, paragraphPointer(pending.count, pending.where))
    pending.count = 0
    pending.where = undefined
  }
  for (const paragraph of paragraphs(node.body)) {
    if (paragraph.blank) {
      // Blank runs between two replaced paragraphs fold into the one pointer.
      if (pending.count === 0) out.lines.push(...paragraph.lines)
      continue
    }
    const text = normalize(paragraph.lines)
    const where = text.length >= MIN_UNIT_CHARS ? later.paragraphs.get(`${node.key}\0${text}`) : undefined
    if (where === undefined) {
      flush()
      out.lines.push(...paragraph.lines)
      continue
    }
    if (pending.where !== undefined && pending.where !== where) flush()
    pending.count += 1
    pending.where = where
  }
  flush()
}

/** A section with its repeated subsections and paragraphs replaced by pointers. */
function renderSection(node: Section, later: LaterText, out: Output): void {
  if (node.heading !== undefined) out.lines.push(node.heading)
  renderBody(node, later, out)
  const pending: { headings: string[]; where?: string } = { headings: [] }
  const flush = (): void => {
    if (pending.headings.length > 0 && pending.where !== undefined) pushPointer(out, sectionPointer(pending.headings, pending.where))
    pending.headings = []
    pending.where = undefined
  }
  for (const child of node.children) {
    const text = normalize(sectionLines(child))
    const where = text.length >= MIN_UNIT_CHARS ? later.sections.get(`${child.key}\0${text}`) : undefined
    if (where === undefined || child.heading === undefined) {
      flush()
      renderSection(child, later, out)
      continue
    }
    if (pending.where !== undefined && pending.where !== where) flush()
    pending.headings.push(child.heading)
    pending.where = where
  }
  flush()
}

/** The file's text with its repeats replaced, or undefined when nothing repeats. */
function render(tree: Section, later: LaterText): string | undefined {
  const out: Output = { lines: [], pointers: 0 }
  renderSection(tree, later, out)
  return out.pointers === 0
    ? undefined
    : out.lines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
}

/**
 * The context files with repeated text removed, in the same order. Entries are dropped
 * only when they are the same file as a later entry; otherwise every entry stays, its text
 * possibly shortened, so every file that was loaded is still named in the prompt.
 */
export function dedupeContextFiles(files: readonly DedupFile[], mode: DedupMode, options: DedupOptions = {}): DedupFile[] {
  if (mode === 'off' || files.length < 2) return [...files]
  const pinned = options.pinned ?? (() => false)
  const realpath = options.realpath ?? defaultRealpath
  const later: LaterText = { real: new Map(), files: new Map(), sections: new Map(), paragraphs: new Map() }
  const result: Array<DedupFile | undefined> = new Array(files.length)
  for (let index = files.length - 1; index >= 0; index--) {
    const file = files[index]
    if (pinned(file)) {
      result[index] = file
      continue
    }
    const real = realpath(file.path)
    const tree = parse(file.content)
    result[index] = dedupeOne(file, real, tree, later, mode)
    remember(later, file, real, tree)
  }
  return result.filter((file): file is DedupFile => file !== undefined)
}

function dedupeOne(file: DedupFile, real: string, tree: Section, later: LaterText, mode: DedupMode): DedupFile | undefined {
  // The same file under another name: the later entry carries all of it.
  if (later.real.has(real)) return undefined
  const whole = normalize(file.content.split('\n'))
  if (whole.length === 0) return file
  const sameFile = later.files.get(whole)
  if (sameFile !== undefined) return { path: file.path, content: `[Omitted: same content as ${sameFile}, later in this context.]` }
  if (mode !== 'section') return file
  const content = render(tree, later)
  // Pointers cost text too; keep the file as it was unless the result is shorter.
  return content !== undefined && content.length < file.content.trim().length ? { path: file.path, content } : file
}
