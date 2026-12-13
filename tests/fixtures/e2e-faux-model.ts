/**
 * A scripted model for tests/subagent-e2e.test.ts. Real pi loads it as an extension in
 * both the orchestrating process and every subagent child (they share the agent dir),
 * so one script plays both sides; PI_CODE_SUBAGENT tells them apart. No network.
 *
 * The orchestrator's script is picked by a keyword in the user's prompt:
 *   ASK       delegate WORK to w1, answer its NEEDS_INPUT question, then report
 *   PARALLEL  start two QUICK subagents in one call, then report what they said
 *   CANCEL    start a LONG subagent, wait a moment, cancel it, then say so
 *
 * A subagent's final answer starts with "final:" and, for ASK, records which tools and
 * prompt note the child was given, so the test can check its isolation.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'

type Message = { role: string; content?: unknown; sections?: Record<string, string | null>; toolName?: string; toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }
type Context = { messages: Message[] }

const textOf = (message: Message | undefined): string => {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text as string)
    .join('\n')
}

const toolNames = (context: Context): Set<string> => {
  const names = new Set<string>()
  for (const message of context.messages) {
    if (message.role !== 'system') continue
    for (const tool of message.toolsAdded ?? []) names.add(tool.name)
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name)
  }
  return names
}

const yesNo = (value: boolean): string => (value ? 'yes' : 'no')

function child(context: Context) {
  const last = context.messages.at(-1)
  const text = textOf(last)
  if (last?.role === 'toolResult') return fauxAssistantMessage('Need a decision.\nNEEDS_INPUT: which color?')
  if (text.includes('ANSWER')) {
    const tools = toolNames(context)
    // pi puts --append-system-prompt in the addendum section, not in the content.
    const system = context.messages
      .filter((message) => message.role === 'system')
      .map((message) => [textOf(message), ...Object.values(message.sections ?? {})].join('\n'))
      .join('\n')
    const color = /ANSWER: (\w+)/.exec(text)?.[1]
    return fauxAssistantMessage(`final: painted ${color} [subagent=${yesNo(tools.has('subagent'))} question=${yesNo(tools.has('question'))} note=${yesNo(system.includes('NEEDS_INPUT'))}]`)
  }
  if (text.includes('QUICK')) return fauxAssistantMessage(`final: done ${/QUICK (\w+)/.exec(text)?.[1]}`)
  if (text.includes('LONG')) return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 47; echo never' })])
  return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 1; echo working' })])
}

function orchestrator(context: Context) {
  const messages = context.messages
  const first = textOf(messages.find((message) => message.role === 'user'))
  const last = messages.at(-1)
  const text = textOf(last)

  if (last?.role === 'toolResult') {
    if (first.includes('CANCEL')) {
      if (last.toolName === 'subagent' && text.startsWith('Started')) return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 3' })])
      if (last.toolName === 'bash') return fauxAssistantMessage([fauxToolCall('subagent', { cancel: 'w1' })])
      return fauxAssistantMessage(`cancelled: ${text}`)
    }
    return fauxAssistantMessage(`ok: ${text.slice(0, 40)}`)
  }
  if (text.includes('<subagent-notification>')) {
    if (text.includes('Needs your input')) return fauxAssistantMessage([fauxToolCall('subagent_message', { to: 'w1', message: 'ANSWER: blue' })])
    const finals = messages.flatMap((message) => textOf(message).match(/final: [^\n|<>]*[^\n|<> ]/g) ?? [])
    return fauxAssistantMessage(`REPORT <<${[...new Set(finals)].sort().join(' | ')}>>`)
  }
  if (first.includes('PARALLEL')) {
    return fauxAssistantMessage([
      fauxToolCall('subagent', {
        tasks: [
          { agent: 'general-purpose', task: 'QUICK one', name: 'a' },
          { agent: 'general-purpose', task: 'QUICK two', name: 'b' },
        ],
      }),
    ])
  }
  if (first.includes('CANCEL')) return fauxAssistantMessage([fauxToolCall('subagent', { agent: 'general-purpose', task: 'LONG job', name: 'w1' })])
  return fauxAssistantMessage([fauxToolCall('subagent', { agent: 'general-purpose', task: 'WORK please', name: 'w1' })])
}

export default function (pi: { registerProvider: (provider: unknown) => void }) {
  const isChild = process.env.PI_CODE_SUBAGENT === '1'
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', contextWindow: 100_000, maxTokens: 1000 }], tokensPerSecond: 10_000 })
  const step = (context: unknown) => (isChild ? child(context as Context) : orchestrator(context as Context))
  faux.setResponses(Array.from({ length: 200 }, () => step))
  pi.registerProvider(faux.provider)
}
