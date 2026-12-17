/**
 * Content-level deduplication of the memory files a turn delivers, and of the ones a
 * tool result attaches later.
 *
 * pi loads one context file per directory from cwd up to the filesystem root, plus the
 * agent dir's own, and skips a file only when its path is already loaded. A user who keeps
 * the same guidelines in `~/AGENTS.md`, `~/Project/AGENTS.md` and
 * `~/Project/Source/AGENTS.md` gets three near-identical files in the prompt; a
 * `CLAUDE.md` linked or copied to the `AGENTS.md` beside it, or a `~/.claude/CLAUDE.md`
 * that repeats `~/AGENTS.md`, is delivered twice. Every memory file is one kind of thing
 * here, whatever its name: `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, a rule, an import.
 *
 * The pass, over the files in delivery order, keeps the LAST copy of anything repeated.
 * Files run from the most general to the most specific and the later one wins where they
 * disagree: with versions X, X', X of a section, dropping the last X would make X' the
 * last word, while dropping the first changes nothing the model reads last.
 *
 * - `file`: a file whose real path or whose normalised text (its hash) is a later file's
 *   is skipped entirely.
 * - `section` (the default) also works inside files: a markdown section (a heading and all
 *   under it) whose text a later file has at the same heading path becomes a one-line
 *   pointer to that file, and inside a section kept because it differs, so does each
 *   paragraph the later file's same section repeats.
 *
 * Normalisation, used for comparing only: no byte order mark, no line-end whitespace, no
 * runs of blank lines, and outside fenced code a run of spaces or tabs after a line's
 * indentation counts as one space. Indentation and fenced code are compared as written.
 * Matching is fence-aware (a `#` line inside a code block is not a heading, a blank line
 * inside one does not end a paragraph) and scoped to the heading path. A file's sole
 * top-level heading is its title, not a scope. Units shorter than MIN_UNIT_CHARS are left
 * alone, and a file whose result would not be shorter is delivered as it was.
 *
 * Text a tool result attaches later (a subdirectory CLAUDE.md, a path-scoped rule) is
 * compared with what the prompt already holds: a whole file or whole section that is
 * already there becomes a pointer to it. Only whole units, since that copy can only be
 * dropped from the later side.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { sharedSlot } from './shared-slot.ts'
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

/** `piCode.<key>` from pi's settings.json, or undefined. */
function piCodeSetting(key: string, settingsFile: string): unknown {
  try {
    const raw = fs.readFileSync(settingsFile, 'utf-8')
    const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
    return isRecord(parsed) && isRecord(parsed.piCode) ? parsed.piCode[key] : undefined
  } catch {
    return undefined // no settings file, or not JSON
  }
}

const piSettingsFile = (): string => path.join(getAgentDir(), 'settings.json')

/** `PI_CODE_CONTEXT_DEDUP`, else `piCode.contextDedup` in pi's settings.json, else `section`. */
export function contextDedupMode(env: Record<string, string | undefined> = process.env, settingsFile: string = piSettingsFile()): DedupMode {
  const fromEnv = env[DEDUP_ENV]?.trim().toLowerCase()
  if (fromEnv !== undefined && MODES.has(fromEnv)) return fromEnv as DedupMode
  const value = piCodeSetting('contextDedup', settingsFile)
  return typeof value === 'string' && MODES.has(value) ? (value as DedupMode) : 'section'
}

/** `piCode.contextReport` in pi's settings.json: whether the startup report is shown. */
export function contextReportEnabled(settingsFile: string = piSettingsFile()): boolean {
  return piCodeSetting('contextReport', settingsFile) !== 'off'
}

function defaultRealpath(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch {
    return file
  }
}

/** Text compared for identity (see the header): whitespace that changes no meaning is
 * dropped, indentation and fenced code are kept. */
export function normalizeText(lines: readonly string[]): string {
  const out: string[] = []
  let fence: Fence | null = null
  for (const [index, raw] of lines.entries()) {
    const line = index === 0 && raw.startsWith('\uFEFF') ? raw.slice(1) : raw
    const trimmed = line.trimStart()
    const step = stepFence(fence, trimmed, fenceMarker(trimmed))
    fence = step.fence
    if (step.fenced) {
      out.push(line.trimEnd())
      continue
    }
    const indent = line.slice(0, line.length - trimmed.length)
    out.push(`${indent}${trimmed.replace(/[ \t]+/g, ' ')}`.trimEnd())
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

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
  // A sole `#` heading with nothing before it is the document's title. It names the file
  // rather than a scope, so the sections under it match those of a file titled differently:
  // its subtree's keys drop the title. A lone `##` is a section, as in a rule file that is
  // one section of an AGENTS.md.
  const [only] = root.children
  if (root.children.length === 1 && /^ {0,3}#(?:[ \t]|$)/.test(only.heading ?? '') && normalizeText(root.body) === '') rekey(only, '')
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

/** The sections a report lists for a file: the top level, under the title if it has one. */
function topSections(tree: Section): Section[] {
  const [only] = tree.children
  return tree.children.length === 1 && only.key === '' ? only.children : tree.children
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

/** Text seen in other files, by hash, each with the path of the copy that stays in context. */
export interface ContextIndex {
  real: Map<string, string>
  files: Map<string, string>
  sections: Map<string, string>
  paragraphs: Map<string, string>
}

const emptyIndex = (): ContextIndex => ({ real: new Map(), files: new Map(), sections: new Map(), paragraphs: new Map() })

/** Record a file's own text. The first path recorded for a text is kept: walking
 * backwards, that is the last copy, the one nothing later replaced. */
function remember(index: ContextIndex, file: DedupFile, real: string, tree: Section): void {
  const put = (map: Map<string, string>, key: string): void => {
    if (!map.has(key)) map.set(key, file.path)
  }
  put(index.real, real)
  put(index.files, hash(normalizeText(file.content.split('\n'))))
  const walk = (node: Section, isRoot: boolean): void => {
    if (!isRoot) put(index.sections, hash(`${node.key}\0${normalizeText(sectionLines(node))}`))
    for (const paragraph of paragraphs(node.body)) {
      if (!paragraph.blank) put(index.paragraphs, hash(`${node.key}\0${normalizeText(paragraph.lines)}`))
    }
    for (const child of node.children) walk(child, false)
  }
  walk(tree, true)
}

/** Where the kept copy sits, relative to the text being replaced. */
type Place = 'later' | 'earlier'

function quoted(heading: string): string {
  return `"${heading
    .replace(/^ {0,3}#+[ \t]*/, '')
    .replace(/[ \t]+#+[ \t]*$/, '')
    .trim()}"`
}

function sectionPointer(headings: string[], where: string, place: Place): string {
  const named = headings.map(quoted).join(', ')
  return `[${headings.length === 1 ? 'Section' : 'Sections'} ${named} omitted: same text in ${where}, ${place} in this context.]`
}

function paragraphPointer(count: number, where: string): string {
  return `[${count === 1 ? 'Paragraph' : `${count} paragraphs`} omitted: same text in this section of ${where}, later in this context.]`
}

/** A render in progress: the lines written so far, how many of them are pointers (none
 * means the file came through whole), and whether paragraphs are compared too. */
interface Output {
  lines: string[]
  pointers: number
  paragraphs: boolean
  place: Place
}

/** Push a pointer on lines of its own, separated from what is around it. */
function pushPointer(out: Output, pointer: string): void {
  out.pointers += 1
  const last = out.lines[out.lines.length - 1]
  if (last !== undefined && last.trim() !== '') out.lines.push('')
  out.lines.push(pointer, '')
}

/** A body with each paragraph another file's same section also has replaced by a pointer;
 * consecutive replaced paragraphs from the same file share one. */
function renderBody(node: Section, index: ContextIndex, out: Output): void {
  if (!out.paragraphs) {
    out.lines.push(...node.body)
    return
  }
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
    const text = normalizeText(paragraph.lines)
    const where = text.length >= MIN_UNIT_CHARS ? index.paragraphs.get(hash(`${node.key}\0${text}`)) : undefined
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
function renderSection(node: Section, index: ContextIndex, out: Output): void {
  if (node.heading !== undefined) out.lines.push(node.heading)
  renderBody(node, index, out)
  const pending: { headings: string[]; where?: string } = { headings: [] }
  const flush = (): void => {
    if (pending.headings.length > 0 && pending.where !== undefined) pushPointer(out, sectionPointer(pending.headings, pending.where, out.place))
    pending.headings = []
    pending.where = undefined
  }
  for (const child of node.children) {
    const text = normalizeText(sectionLines(child))
    const where = text.length >= MIN_UNIT_CHARS ? index.sections.get(hash(`${child.key}\0${text}`)) : undefined
    if (where === undefined || child.heading === undefined) {
      flush()
      renderSection(child, index, out)
      continue
    }
    if (pending.where !== undefined && pending.where !== where) flush()
    pending.headings.push(child.heading)
    pending.where = where
  }
  flush()
}

/** The file's text with its repeats replaced, or undefined when nothing repeats or the
 * pointers would cost more than they save. */
function render(content: string, tree: Section, index: ContextIndex, options: { paragraphs: boolean; place: Place }): string | undefined {
  const out: Output = { lines: [], pointers: 0, ...options }
  renderSection(tree, index, out)
  if (out.pointers === 0) return undefined
  const text = out.lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text.length < content.trim().length ? text : undefined
}

/** What happened to one file. */
export interface FileOutcome {
  path: string
  /** Characters as loaded. */
  before: number
  /** Characters delivered: 0 when skipped. */
  after: number
  /** Why it was skipped, and which file carries its text. */
  skipped?: { reason: 'same-file' | 'same-content'; as: string }
}

export interface DedupResult {
  /** The files to deliver, in the same order, skipped ones left out. */
  files: DedupFile[]
  outcomes: FileOutcome[]
  /** Every text the delivered files hold, for comparing what a tool result attaches. */
  index: ContextIndex
}

/** The files with repeated text removed (see the header), what happened to each, and an
 * index of what is in context. */
export function dedupeWithOutcomes(files: readonly DedupFile[], mode: DedupMode, options: DedupOptions = {}): DedupResult {
  const pinned = options.pinned ?? (() => false)
  const realpath = options.realpath ?? defaultRealpath
  const index = emptyIndex()
  const results: Array<{ file?: DedupFile; outcome: FileOutcome }> = new Array(files.length)
  const trees = new Array<Section>(files.length)
  for (let at = files.length - 1; at >= 0; at--) {
    const file = files[at]
    const before = file.content.trim().length
    trees[at] = parse(file.content)
    if (pinned(file) || mode === 'off') {
      results[at] = { file, outcome: { path: file.path, before, after: before } }
      continue
    }
    const real = realpath(file.path)
    results[at] = dedupeOne(file, real, trees[at], index, mode)
    remember(index, file, real, trees[at])
  }
  // Pinned files are in context too: a tool result that repeats one can point at it. They
  // join after the pass, so they never shorten a file the pass delivers.
  for (const [at, file] of files.entries()) {
    if (pinned(file) || mode === 'off') remember(index, file, realpath(file.path), trees[at])
  }
  return {
    files: results.flatMap((result) => (result.file === undefined ? [] : [result.file])),
    outcomes: results.map((result) => result.outcome),
    index,
  }
}

/** The files with repeated text removed, in the same order (see dedupeWithOutcomes). */
export function dedupeContextFiles(files: readonly DedupFile[], mode: DedupMode, options: DedupOptions = {}): DedupFile[] {
  return dedupeWithOutcomes(files, mode, options).files
}

function dedupeOne(file: DedupFile, real: string, tree: Section, later: ContextIndex, mode: DedupMode): { file?: DedupFile; outcome: FileOutcome } {
  const before = file.content.trim().length
  const kept = { file, outcome: { path: file.path, before, after: before } }
  // The same file under another name: the later entry carries all of it.
  const sameFile = later.real.get(real)
  if (sameFile !== undefined) return { outcome: { path: file.path, before, after: 0, skipped: { reason: 'same-file', as: sameFile } } }
  const whole = normalizeText(file.content.split('\n'))
  if (whole.length === 0) return kept
  const sameContent = later.files.get(hash(whole))
  if (sameContent !== undefined) return { outcome: { path: file.path, before, after: 0, skipped: { reason: 'same-content', as: sameContent } } }
  if (mode !== 'section') return kept
  const content = render(file.content, tree, later, { paragraphs: true, place: 'later' })
  return content === undefined ? kept : { file: { path: file.path, content }, outcome: { path: file.path, before, after: content.length } }
}

/**
 * The text a tool result should attach for a memory file, given what is already in
 * context: the body as it is, a one-line pointer when the whole file is already there, or
 * the body with each whole section that is already there replaced by a pointer. Paragraphs
 * are not compared: the copy in context comes first, so only the later one can go.
 */
export function attachmentText(file: DedupFile, index: ContextIndex | undefined, mode: DedupMode): string {
  if (index === undefined || mode === 'off') return file.content
  const whole = normalizeText(file.content.split('\n'))
  if (whole.length === 0) return file.content
  const sameContent = index.files.get(hash(whole))
  if (sameContent !== undefined && sameContent !== file.path) return `[Omitted: same content as ${sameContent}, already in this context.]`
  if (mode !== 'section') return file.content
  return render(file.content, parse(file.content), index, { paragraphs: false, place: 'earlier' }) ?? file.content
}

/** The index of the text the last turn delivered, shared between the extension that
 * builds it (context-imports) and the ones that attach memory to tool results. */
export const deliveredContext = sharedSlot<ContextIndex>('context-dedup.delivered')

/** The unscoped rule files claude-rules adds to a run's context files, for a report made
 * outside a run (context-imports cannot import claude-rules, which imports it). */
export const inlineRules = sharedSlot<() => DedupFile[]>('context-dedup.inline-rules')

// ---------------------------------------------------------------------------
// Similarity, for the report. Never used to decide what is removed.

/** Normalised non-blank lines, the unit similarity is counted in. */
function comparableLines(content: string): string[] {
  return normalizeText(content.split('\n'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
}

/** The longest common subsequence of two line lists, weighted by line length: the
 * characters the two share in the same order. */
function sharedCharacters(a: readonly string[], b: readonly string[]): number {
  let previous = new Int32Array(b.length + 1)
  let current = new Int32Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      current[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + a[i - 1].length : Math.max(previous[j], current[j - 1])
    }
    ;[previous, current] = [current, previous]
  }
  return previous[b.length]
}

const totalLength = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + line.length, 0)

/** How alike two texts are, 0 to 1: twice the characters of the lines they share (in
 * order) over the characters of both, after normalisation. The ratio a line diff gives. */
export function similarity(a: string, b: string): number {
  const left = comparableLines(a)
  const right = comparableLines(b)
  const total = totalLength(left) + totalLength(right)
  return total === 0 ? 1 : (2 * sharedCharacters(left, right)) / total
}

/** Lines of `a` that `b` does not have, in a line diff of the two. */
function linesOnlyIn(a: readonly string[], b: readonly string[]): number {
  const rows = a.length + 1
  const cols = b.length + 1
  const table = new Int32Array(rows * cols)
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      table[i * cols + j] = a[i - 1] === b[j - 1] ? table[(i - 1) * cols + j - 1] + 1 : Math.max(table[(i - 1) * cols + j], table[i * cols + j - 1])
    }
  }
  return a.length - table[rows * cols - 1]
}

export interface PairSimilarity {
  a: string
  b: string
  ratio: number
}

/** Every pair of files at least `threshold` alike, most alike first. */
export function similarPairs(files: readonly DedupFile[], threshold = 0.5): PairSimilarity[] {
  const pairs: PairSimilarity[] = []
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      const ratio = similarity(files[i].content, files[j].content)
      if (ratio >= threshold) pairs.push({ a: files[i].path, b: files[j].path, ratio })
    }
  }
  return pairs.sort((x, y) => y.ratio - x.ratio)
}

export interface SectionReport {
  heading: string
  /** omitted: a later file has it and carries it; repeated: kept here, earlier files repeat
   * it; similar: another file has the same heading with different text; unique: only here. */
  status: 'omitted' | 'repeated' | 'similar' | 'unique'
  /** The file that carries it (omitted), repeats it (repeated) or differs from it (similar). */
  other?: string
  ratio?: number
  /** Lines this file's copy has that the other's does not (similar). */
  linesOnlyHere?: number
}

/** Each file's top-level sections, compared with every other file's section at the same
 * heading path. Pinned files are left out. */
export function sectionReports(files: readonly DedupFile[]): Array<{ path: string; sections: SectionReport[] }> {
  const parsed = files.map((file) => ({ path: file.path, sections: topSections(parse(file.content)).map((node) => ({ node, text: normalizeText(sectionLines(node)) })) }))
  return parsed.map((file, at) => ({
    path: file.path,
    sections: file.sections.map(({ node, text }): SectionReport => {
      const heading = quoted(node.heading ?? '').slice(1, -1)
      const counterparts = parsed.flatMap((other, otherAt) => (otherAt === at ? [] : other.sections.filter((section) => section.node.key === node.key).map((section) => ({ at: otherAt, path: other.path, text: section.text }))))
      const laterSame = counterparts.filter((other) => other.at > at && other.text === text)
      if (laterSame.length > 0) return { heading, status: 'omitted', other: laterSame[laterSame.length - 1].path }
      const earlierSame = counterparts.find((other) => other.at < at && other.text === text)
      if (earlierSame !== undefined) return { heading, status: 'repeated', other: earlierSame.path }
      if (counterparts.length === 0) return { heading, status: 'unique' }
      const best = counterparts.map((other) => ({ ...other, ratio: similarity(text, other.text) })).sort((x, y) => y.ratio - x.ratio)[0]
      return { heading, status: 'similar', other: best.path, ratio: best.ratio, linesOnlyHere: linesOnlyIn(comparableLines(text), comparableLines(best.text)) }
    }),
  }))
}
