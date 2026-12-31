/**
 * Preloaded into pi (`NODE_OPTIONS=--import`), and so into every subagent it starts: reads
 * of Claude's managed directory go to PI_CODE_E2E_MANAGED_DIR instead. The real path is
 * fixed per platform and needs root to write, and pi-code has no setting that moves it.
 */
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'

const MANAGED = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code'
const target = process.env.PI_CODE_E2E_MANAGED_DIR

const moved = (file) => (typeof file === 'string' && (file === MANAGED || file.startsWith(`${MANAGED}/`)) ? path.join(target, file.slice(MANAGED.length)) : file)

if (target) {
  for (const name of ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync', 'accessSync', 'openSync']) {
    const real = fs[name]
    fs[name] = Object.assign((file, ...rest) => real(moved(file), ...rest), real)
  }
  syncBuiltinESMExports()
}
