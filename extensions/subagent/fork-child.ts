/**
 * What the subagent extension does inside a fork (docs/wiki/subagents/fork-design.md §4).
 *
 * A model API reuses its cache of the main conversation only when the fork's requests begin
 * exactly like the main agent's: same tools, same system prompt, same messages. So the fork
 * declares the subagent tools although they refuse to run, and its system prompt stays as its
 * session recorded it.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../internal/values.ts'
import { forkOrigin } from './fork.ts'
import { SUBAGENT_MESSAGE_TOOL, SUBAGENT_TOOL } from './tools.ts'

/** The system prompt's sections as a session last recorded them. pi stores each change as a
 * system message, with null for a section that went away. */
function recordedSections(branch: ReadonlyArray<unknown>): Record<string, string> {
  const sections = new Map<string, string>()
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== 'message' || !isRecord(entry.message) || entry.message.role !== 'system' || !isRecord(entry.message.sections)) continue
    for (const [name, text] of Object.entries(entry.message.sections)) {
      if (typeof text === 'string') sections.set(name, text)
      else sections.delete(name)
    }
  }
  return Object.fromEntries(sections)
}

/** pi records a section as it renders it, inside a tag of its name. */
function sectionContent(name: string, text: string): string {
  const open = `<${name}>\n`
  const close = `\n</${name}>`
  return text.startsWith(open) && text.endsWith(close) ? text.slice(open.length, -close.length) : text
}

const REFUSAL = 'Not available: you are a fork, and a subagent cannot start or message subagents. Do the work yourself.'

export function registerForkChild(pi: ExtensionAPI): void {
  const refuse = async () => ({ content: [{ type: 'text' as const, text: REFUSAL }], details: { runs: [] } })
  pi.registerTool({ ...SUBAGENT_TOOL, execute: refuse })
  pi.registerTool({ ...SUBAGENT_MESSAGE_TOOL, execute: refuse })

  pi.on('before_agent_start', (event, ctx) => {
    const branch = ctx.sessionManager.getBranch()
    // A tool the main agent does not have, because it was turned off there, is not the fork's.
    const tools = forkOrigin(branch)?.tools
    const active = pi.getActiveTools()
    if (tools && active.some((name) => !tools.includes(name))) pi.setActiveTools(active.filter((name) => tools.includes(name)))

    const { preamble, ...sections } = recordedSections(branch)
    const options = event.systemPromptOptions
    if (preamble === undefined || options?.sections === undefined) return
    options.customPrompt = preamble
    for (const name of Object.keys(options.sections)) if (!(name in sections)) delete options.sections[name]
    for (const [name, text] of Object.entries(sections)) options.sections[name] = sectionContent(name, text)
  })

  // OpenAI routes a request to a cache by this key, which pi sets to the session's id.
  pi.on('before_provider_request', (event, ctx) => {
    const { payload } = event
    const parent = forkOrigin(ctx.sessionManager.getBranch())?.parentSessionId
    if (!parent || !isRecord(payload) || typeof payload.prompt_cache_key !== 'string') return
    // The API accepts 64 characters, and pi cuts its own key the same way.
    return { ...payload, prompt_cache_key: Array.from(parent).slice(0, 64).join('') }
  })
}
