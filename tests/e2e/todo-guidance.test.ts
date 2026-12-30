/**
 * End to end: the model is told when to use the todo tool. The prompt's rules say so, but a
 * custom output style replaces them, so the tool's own description has to say it too.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, runPi, workspace } from './helpers.ts'

describe.skipIf(!E2E_SUPPORTED)('when to use the todo tool (real pi)', () => {
  it.each([
    ['in the tool description and the rules by default', false, 'TRACKING description=yes rules=yes'],
    ['still in the tool description under an output style that replaces the rules', true, 'TRACKING description=yes rules=no'],
  ])('%s', { timeout: 90_000 }, async (_name, styled, report) => {
    const ws = workspace()
    if (styled) {
      const claudeDir = path.join(ws.root, 'home', '.claude')
      fs.mkdirSync(path.join(claudeDir, 'output-styles'), { recursive: true })
      fs.writeFileSync(path.join(claudeDir, 'output-styles', 'terse.md'), '---\nname: Terse\ndescription: Short answers\n---\nAnswer tersely.\n')
      fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ outputStyle: 'Terse' }))
    }

    const run = await runPi(ws, ws.project, 'TRACKING')

    expect(run.report, run.stderr).toBe(report)
    expect(leftovers(ws)).toEqual([])
  })
})
