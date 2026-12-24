/**
 * End to end: a PreToolUse hook that guards a folder is told the file real pi goes on to
 * open. pi 1.11 stopped dropping a leading @ from paths, and a guard told the old spelling
 * let the read through.
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, workspace } from './helpers.ts'

describe.skipIf(!E2E_SUPPORTED)('a hook that guards a path (real pi)', () => {
  it.each([
    ['blocks the read of a guarded folder whose name starts with @', '*/@secret/*', 'SECRET no entry'],
    ['lets that read through when another folder is guarded', '*/project/secret/*', 'SECRET hunter2'],
  ])('%s', { timeout: 90_000 }, (_name, guarded, report) => {
    const ws = workspace()
    const claudeDir = path.join(ws.root, 'home', '.claude')
    fs.mkdirSync(claudeDir)
    fs.mkdirSync(path.join(ws.project, '@secret'))
    fs.writeFileSync(path.join(ws.project, '@secret', 'key.txt'), 'hunter2')
    const command = `case "$(node -p 'JSON.parse(fs.readFileSync(0)).tool_input.file_path')" in ${guarded}) echo "no entry" >&2; exit 2;; esac`
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command }] }] } }))

    const answer = execFileSync(process.execPath, [PI_CLI, '--model', 'faux/faux-1', '-p', 'SECRET'], { cwd: ws.project, env: piEnv(ws), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })

    expect(answer).toContain(report)
    expect(leftovers(ws)).toEqual([])
  })
})
