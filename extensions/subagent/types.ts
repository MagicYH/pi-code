/**
 * The result of a synchronous print-mode child run (run.ts), which agent hooks and
 * fork skills use.
 */

import type { Message } from '@earendil-works/pi-ai'

export interface UsageStats {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
  contextTokens: number
  turns: number
}

export interface SingleResult {
  agent: string
  agentSource: 'user' | 'project' | 'builtin' | 'plugin' | 'unknown'
  task: string
  exitCode: number
  messages: Message[]
  stderr: string
  usage: UsageStats
  model?: string
  stopReason?: string
  errorMessage?: string
  /** Claude's partial marker: the run stopped at its maxTurns limit. */
  partial?: boolean
}
