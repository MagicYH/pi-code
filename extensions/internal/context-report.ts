/**
 * The context-file report: which memory files a session loads, what the dedup pass did to
 * each, and how alike they are. A short form is shown when an interactive session starts;
 * `/context-files` shows the long form, with every file's sections.
 */

import * as path from 'node:path'
import type { FileOutcome, PairSimilarity, SectionReport } from './context-dedup.ts'

const fmt = (n: number): string => n.toLocaleString('en-US')

const percent = (ratio: number): string => `${Math.floor(ratio * 1000) / 10}%`.replace('.0%', '%')

/** A path as the user wrote it: under home, `~/...`. */
export function displayPath(file: string, home: string): string {
  // Either separator after home: Windows accepts both, and a path can arrive with '/'.
  const under = file === home || file.startsWith(home + path.sep) || file.startsWith(`${home}/`)
  return under ? `~${file.slice(home.length)}` : file
}

function outcomeLines(outcomes: readonly FileOutcome[], home: string): string[] {
  const names = outcomes.map((outcome) => displayPath(outcome.path, home))
  const width = Math.max(...names.map((name) => name.length))
  return outcomes.map((outcome, at) => {
    const name = names[at].padEnd(width)
    if (outcome.skipped !== undefined) {
      const why = outcome.skipped.reason === 'same-file' ? 'same file as' : 'same content as'
      return `  ${name}  ${fmt(outcome.before).padStart(7)}  skipped: ${why} ${displayPath(outcome.skipped.as, home)}`
    }
    const sizes = outcome.after === outcome.before ? fmt(outcome.before).padStart(7) : `${fmt(outcome.before).padStart(7)} → ${fmt(outcome.after)}`
    return `  ${name}  ${sizes}`
  })
}

function summary(outcomes: readonly FileOutcome[], mode: string): string {
  const before = outcomes.reduce((sum, outcome) => sum + outcome.before, 0)
  const after = outcomes.reduce((sum, outcome) => sum + outcome.after, 0)
  const count = `${outcomes.length} context file${outcomes.length === 1 ? '' : 's'}`
  if (mode === 'off') return `${count}, ${fmt(before)} chars (repeated text is not removed: piCode.contextDedup is off)`
  return after === before ? `${count}, ${fmt(before)} chars, nothing repeated` : `${count}, ${fmt(before)} → ${fmt(after)} chars after removing repeated text`
}

function pairLines(pairs: readonly PairSimilarity[], home: string): string[] {
  if (pairs.length === 0) return []
  return ['Similar files (≥ 50%):', ...pairs.map((pair) => `  ${displayPath(pair.a, home)} ↔ ${displayPath(pair.b, home)}  ${percent(pair.ratio)}`)]
}

/** The report shown when a session starts. */
export function startupReport(outcomes: readonly FileOutcome[], pairs: readonly PairSimilarity[], home: string, mode: string): string {
  return [summary(outcomes, mode), ...outcomeLines(outcomes, home), ...pairLines(pairs, home), 'Details: /context-files'].join('\n')
}

function sectionLine(section: SectionReport, home: string): string {
  const other = section.other === undefined ? '' : displayPath(section.other, home)
  switch (section.status) {
    case 'omitted':
      return `    ${section.heading}: same in ${other}, delivered there`
    case 'repeated':
      return `    ${section.heading}: delivered here, also in ${other}`
    case 'similar':
      return `    ${section.heading}: ${percent(section.ratio ?? 0)} like ${other}, ${section.linesOnlyHere ?? 0} line(s) only here`
    default:
      return `    ${section.heading}: only here`
  }
}

/** The `/context-files` report: the startup report plus every file's sections. */
export function fullReport(outcomes: readonly FileOutcome[], pairs: readonly PairSimilarity[], sections: ReadonlyArray<{ path: string; sections: SectionReport[] }>, home: string, mode: string): string {
  const lines = [summary(outcomes, mode), ...outcomeLines(outcomes, home), ...pairLines(pairs, home)]
  // A file skipped whole has its line above saying where its text is delivered.
  const skipped = new Set(outcomes.filter((outcome) => outcome.skipped !== undefined).map((outcome) => outcome.path))
  const withSections = sections.filter((file) => file.sections.length > 0 && !skipped.has(file.path))
  if (withSections.length > 0) lines.push('Sections:')
  for (const file of withSections) {
    lines.push(`  ${displayPath(file.path, home)}`, ...file.sections.map((section) => sectionLine(section, home)))
  }
  return lines.join('\n')
}
