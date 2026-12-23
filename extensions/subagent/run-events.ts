/**
 * Fold a child's RPC events into the run's bookkeeping: usage, the current tool, the
 * text tail, the activity log, the child's queue. Nothing here changes a run's state;
 * the run manager decides transitions (docs/wiki/subagents/messaging-design.md §6.10).
 */

import type { RpcEvent } from './rpc-child.ts'
import type { ActivityItem, Run, WorkEntry } from './run-types.ts'
import type { UsageStats } from './types.ts'

const TEXT_TAIL_CHARS = 64 * 1024
const ACTIVITY_MAX = 200
const PREVIEW_CHARS = 120
const WORK_LOG_MAX = 40
const THINKING_TAIL_CHARS = 1000
const WORK_TEXT_CHARS = 160

interface WireUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  totalTokens?: number
  cost?: { total?: number }
}

interface WireAssistant {
  role?: string
  content?: Array<{ type?: string; text?: string }>
  usage?: WireUsage
  stopReason?: string
  errorMessage?: string
}

function addUsage(target: UsageStats, usage: WireUsage | undefined, countTurn: boolean): void {
  if (countTurn) target.turns++
  if (!usage) return
  target.input += usage.input ?? 0
  target.output += usage.output ?? 0
  target.cacheRead += usage.cacheRead ?? 0
  target.cacheWrite += usage.cacheWrite ?? 0
  target.cost += usage.cost?.total ?? 0
  if (usage.totalTokens) target.contextTokens = usage.totalTokens
}

export function pushActivity(run: Run, item: Omit<ActivityItem, 'at'>, now: number): ActivityItem {
  const entry = { at: now, ...item }
  run.activity.push(entry)
  if (run.activity.length > ACTIVITY_MAX) run.activity.splice(0, run.activity.length - ACTIVITY_MAX)
  return entry
}

function preview(value: unknown): string {
  let text: string
  if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value) ?? ''
    } catch {
      text = String(value)
    }
  }
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat
}

/** A tool call's most telling argument (a command, a path, a pattern), else all of them. */
function argsPreview(args: unknown): string {
  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>
    for (const key of ['command', 'path', 'file_path', 'pattern', 'url', 'query']) {
      if (typeof record[key] === 'string') return preview(record[key])
    }
  }
  return preview(args)
}

function appendTail(run: Run, text: string): void {
  if (!text) return
  run.textTail = (run.textTail + text).slice(-TEXT_TAIL_CHARS)
}

function onAssistantEnd(run: Run, message: WireAssistant): void {
  // An abort closes the turn with an empty "aborted" message; it is not a turn of work.
  const countTurn = !(message.stopReason === 'aborted' && (message.content ?? []).length === 0)
  addUsage(run.usage, message.usage, countTurn)
  const text = (message.content ?? [])
    .filter((part) => part.type === 'text' && part.text)
    .map((part) => part.text as string)
    .join('\n')
  const segment = run.segment
  if (segment) {
    addUsage(segment.usage, message.usage, countTurn)
    if (countTurn) segment.turns++
    if (text) segment.lastText = text
    if (countTurn) segment.lastStopReason = message.stopReason
    segment.lastErrorMessage = message.errorMessage
  }
  if (text) appendTail(run, `${text}\n`)
}

/** The child was heard from, or given work: it is not quiet. */
export function markActive(run: Run, now: number): void {
  run.lastEventAt = now
  run.stalled = false
}

function onThinking(run: Run, record: RpcEvent): void {
  const event = record.assistantMessageEvent as { type?: string; delta?: string } | undefined
  if (event?.type === 'thinking_start') run.thinkingTail = ''
  else if (event?.type === 'thinking_delta') run.thinkingTail = (run.thinkingTail + (event.delta ?? '')).slice(-THINKING_TAIL_CHARS)
}

/** Apply one event's bookkeeping. Returns true for an assistant message_end, the turn
 * boundary the maxTurns cap is checked at. */
export function foldEvent(run: Run, event: RpcEvent, now: number): boolean {
  markActive(run, now)
  onThinking(run, event)
  switch (event.type) {
    case 'message_end': {
      const message = event.message as WireAssistant | undefined
      if (message?.role !== 'assistant') return false
      onAssistantEnd(run, message)
      return message.stopReason !== 'aborted'
    }
    case 'tool_execution_start': {
      const name = String(event.toolName ?? 'tool')
      const text = `${name} ${argsPreview(event.args)}`.trim()
      run.currentTool = { name, startedAt: now, preview: text }
      pushActivity(run, { kind: 'tool', text }, now)
      return false
    }
    case 'tool_execution_end': {
      run.currentTool = undefined
      if (run.segment) run.segment.toolCalls++
      const open = [...run.activity].reverse().find((item) => item.kind === 'tool' && !item.done)
      if (open) {
        open.done = true
        open.error = event.isError === true
      }
      return false
    }
    case 'queue_update':
      run.queue = { steering: Array.isArray(event.steering) ? (event.steering as string[]) : [], followUp: Array.isArray(event.followUp) ? (event.followUp as string[]) : [] }
      return false
    case 'compaction_start':
      pushActivity(run, { kind: 'compaction', text: `compacting context (${String(event.reason ?? 'threshold')})` }, now)
      return false
    case 'compaction_end':
      pushActivity(run, { kind: 'compaction', text: event.aborted ? 'compaction aborted' : 'context compacted' }, now)
      return false
    case 'auto_retry_start':
      pushActivity(run, { kind: 'retry', text: `retry ${String(event.attempt ?? '')}: ${preview(event.errorMessage ?? '')}` }, now)
      return false
    case 'auto_retry_end':
      if (event.success === false) pushActivity(run, { kind: 'retry', text: `retries exhausted: ${preview(event.finalError ?? '')}` }, now)
      return false
    case 'extension_error':
      pushActivity(run, { kind: 'extension_error', text: `${preview(event.extensionPath ?? '')}: ${preview(event.error ?? '')}` }, now)
      return false
    case 'ui_request_cancelled':
      pushActivity(run, { kind: 'ui', text: `dialog cancelled (no human in a subagent): ${String(event.method)} ${preview(event.title ?? '')}` }, now)
      return false
    case 'ui_notify':
      pushActivity(run, { kind: 'ui', text: `notice: ${preview(event.message ?? '')}` }, now)
      return false
    case 'rpc_bad_line':
      pushActivity(run, { kind: 'lifecycle', text: `unparseable output line: ${preview(event.text ?? '')}` }, now)
      return false
    default:
      return false
  }
}

/** The text after a `NEEDS_INPUT:` line, if the reply asks the orchestrator something. */
export function needsInputOf(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const match = /^\s*NEEDS_INPUT:\s*(.*)$/.exec(line)
    if (match) return match[1].trim() || '(no question given)'
  }
  return undefined
}

/** Whitespace collapsed to one line, capped at `max` characters. */
export function oneLine(text: string, max = WORK_TEXT_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const SUMMARY_LINE = /^\s*[*_]*SUMMARY:[*_]*\s*(.*?)\s*$/
const MARKER_LINE = /^[*_]*(SUMMARY|NEEDS_INPUT):/

/** The reply's last `SUMMARY:` line, else its first line of prose; undefined for a reply
 * with no text. Markdown emphasis around the marker is tolerated. */
export function summaryOf(text: string): string | undefined {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = SUMMARY_LINE.exec(lines[index])
    if (match?.[1]) return oneLine(match[1])
  }
  const first = lines.map((line) => line.replace(/^[\s#>*-]+/, '').trim()).find((line) => line !== '' && !MARKER_LINE.test(line))
  return first ? oneLine(first) : undefined
}

/** Append to the run's work record, keeping it bounded but never dropping the first task. */
export function pushWork(run: Run, entry: WorkEntry): void {
  run.log.push({ ...entry, text: oneLine(entry.text) })
  if (run.log.length > WORK_LOG_MAX) run.log.splice(1, run.log.length - WORK_LOG_MAX)
}
