/** How long one MCP connect may take. The MCP client waits that long for a server, and the
 * subagent manager must wait longer for a child that does. */

import { parseNumericEnv } from './values.ts'

// Claude's MCP_TIMEOUT default: 30 seconds per connect attempt.
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000

/** The longest delay setTimeout holds: it keeps the delay in 32 bits, and a larger one fires
 * after 1 ms. A user's "never" (3000000000) made every call time out at once, so a timeout
 * is clamped to this, about 24.8 days. */
export const MAX_TIMER_MS = 2_147_483_647

/** A positive-integer env override, or the default when unset or unparseable. Scientific
 * notation and digit separators count, as in Claude (2e3 as 2000, 64_000 as 64000). */
export function envTimeout(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const value = parseNumericEnv(raw)
  return value !== undefined && value > 0 ? Math.min(Math.floor(value), MAX_TIMER_MS) : fallback
}

/** Claude's MCP_TIMEOUT, in ms. */
export const connectTimeoutMs = (): number => envTimeout('MCP_TIMEOUT', DEFAULT_CONNECT_TIMEOUT_MS)
