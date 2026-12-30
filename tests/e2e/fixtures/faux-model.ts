/**
 * A scripted model for tests/e2e/subagent.test.ts. Real pi loads it as an extension in
 * both the orchestrating process and every subagent child (they share the agent dir),
 * so one script plays both sides; PI_CODE_SUBAGENT tells them apart. No network.
 *
 * The orchestrator's script is picked by a keyword in the user's prompt:
 *   ASK       delegate WORK to w1, answer its NEEDS_INPUT question, then report
 *   PARALLEL  start two QUICK subagents in one call, then report what they said
 *   CANCEL    start a LONG subagent, wait a moment, cancel it, then say so
 *   STALL     start a LONG subagent, and answer without its result when told it is quiet
 *   WIDGET    start QUICK subagent a and LONG subagent b in one call (for the TUI widget)
 *   MANY      start LONG subagent b and QUICK subagents c1 to c6 in one call, seven in all,
 *             more than the TUI widget lists before folding the rest away
 *   ROUTE     start QUICK subagent a; on its notice start an unrelated QUICK subagent b;
 *             on b's notice list the subagents with status, then report whether its own
 *             system prompt carried the routing rules, listed subagent among its tools and
 *             had the rules on when to use subagents
 *   QUEUE     (parent in rpc mode) start a, b and c, which all ask a question, then stay
 *             busy: sleep until all three have asked, answer c unasked, say BUSY DONE. The
 *             questions of a and b must come after that, merged into one notice; answer
 *             them, then report
 *   TODO      add three todos, complete #1, start #2 and #3 and end the turn with both in
 *             progress (PLANNED). On the next prompt complete both and say whether the system
 *             prompt carried the todo reminder (FINISHED reminded=yes|no)
 *   TRACKING  answer at once with where the model is told when to use the todo tool: the
 *             tool's description, the prompt's rules (TRACKING description=yes rules=no)
 *   PANELS    start LONG subagent b, stay busy in a bash command for five seconds, add a
 *             todo, then say PANELS UP (for the order of the widgets and the round time line)
 *   MCPTOOL <name>  call that MCP tool, declared upfront, with the text "ping", then report
 *             what it returned (MCP SAID <<...>>), or MCP MISSING when it is not declared
 *   CONTEXT   answer at once with how often each `MARK-<name>` token and each dedup
 *             pointer occur in the system prompt (CONTEXT a=1 b=3 pointers=2)
 *   SUBCTX    delegate `CONTEXT` to a subagent, which answers with the same counts for its
 *             own system prompt, then report its answer
 *   ATTACH    read sub/notes.txt, then count the marks and pointers the read's result
 *             carries, which is where memory attached on a file touch lands (ATTACH a=1 pointers=2)
 *   TRIO      start three subagents in one call: QUICK a (ends idle), LONG b (stays busy) and
 *             WORK c (ends asking a question), and leave c's question open. Later prompts in
 *             the same session: `LIST` calls status; `TELL <to> <message>` sends a message;
 *             `SEE` answers with what the system prompt says of restored subagents
 *             (SEES restored=yes interrupted=b idle=a asking=c). Notices are answered with
 *             the finals they carry (GOT <<...>>)
 *   FORKS     remember the prompt (NOTED). On a prompt with `GO` add a todo and start fork f in
 *             the same turn; answer its notice with its final (REPORT <<...>>). `PAIR` starts two
 *             forks in one call. A later
 *             `TELL <to> <message>` sends a message
 *   IDLE      answer `IDLE READY <n>` (n counts the IDLE prompts so far) with a few thousand
 *             characters of filler, so the context has something to compact
 *
 * pi's compaction summary request (its summarization system prompt) is answered with
 * `IDLE SUMMARY`; when the conversation holds `SLOWSUM` the answer takes eight seconds,
 * so a test can act while the compaction runs.
 *
 * A fork tries to start a subagent of its own, then reports the first prompt of the
 * conversation it was copied from, whether the attempt was refused, and whether it sees the
 * todo the main agent added.
 *
 * A subagent told RECALL answers with the first task in its history and whether it was told
 * it had been interrupted.
 *
 * A subagent's final answer starts with "final:" and, for ASK, records which tools and
 * prompt note the child was given, so the test can check its isolation. A QUICK answer
 * ends with a SUMMARY line that says whether the child was asked to write one.
 */
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai'

type ToolArgs = Parameters<typeof fauxToolCall>[1]

type Message = { role: string; content?: unknown; sections?: Record<string, string | null>; toolName?: string; toolsAdded?: Array<{ name: string; description?: string }>; toolsRemoved?: Array<{ name: string }> }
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

/** Every system message's text, including the sections pi keeps outside `content`
 * (--append-system-prompt lands in the addendum section). */
const systemText = (context: Context): string =>
  context.messages
    .filter((message) => message.role === 'system')
    .map((message) => [textOf(message), ...Object.values(message.sections ?? {})].join('\n'))
    .join('\n')

/** One section of the system prompt as it stands now. pi records each change as a further
 * system message, null for a section that went away, so the history also holds old ones. */
const currentSection = (context: Context, name: string): string => {
  let text = ''
  for (const message of context.messages) if (message.role === 'system' && message.sections && name in message.sections) text = message.sections[name] ?? ''
  return text
}

function child(context: Context) {
  const last = context.messages.at(-1)
  const text = textOf(last)
  if (text.includes('You are now a fork')) return fauxAssistantMessage([fauxToolCall('subagent', { agent: 'general-purpose', task: 'QUICK nested' })])
  if (last?.role === 'toolResult' && context.messages.some((message) => textOf(message).includes('You are now a fork'))) {
    const history = textOf(context.messages.find((message) => message.role === 'user'))
    const todo = context.messages.some((message) => message.role === 'toolResult' && message.toolName === 'todo')
    return fauxAssistantMessage(`final: forked from [${history}] nested=${text.startsWith('Not available: you are a fork') ? 'refused' : 'allowed'} todo=${yesNo(todo)}\nSUMMARY: forked`)
  }
  if (last?.role === 'toolResult') return fauxAssistantMessage('Need a decision.\nNEEDS_INPUT: which color?')
  if (text.includes('RECALL')) {
    const task = textOf(context.messages.find((message) => message.role === 'user')).replace(/\s+/g, ' ')
    return fauxAssistantMessage(`final: recalled [${task.slice(0, 40)}] interrupted=${yesNo(text.includes('the main process exited while you were working'))}\nSUMMARY: recalled`)
  }
  if (text.includes('ANSWER')) {
    const tools = toolNames(context)
    const system = systemText(context)
    const color = /ANSWER: (\w+)/.exec(text)?.[1]
    return fauxAssistantMessage(`final: painted ${color} [subagent=${yesNo(tools.has('subagent'))} question=${yesNo(tools.has('question'))} note=${yesNo(system.includes('NEEDS_INPUT'))} delegate=${yesNo(system.includes('Use the Explore subagent'))}]`)
  }
  if (text.includes('CONTEXT')) return fauxAssistantMessage(`final: ${contextCounts('CONTEXT', systemText(context))}`)
  if (text.includes('QUICK')) {
    const what = /QUICK (\w+)/.exec(text)?.[1]
    return fauxAssistantMessage(`final: done ${what}\nSUMMARY: did ${what} [asked=${yesNo(systemText(context).includes('SUMMARY:'))}]`)
  }
  if (text.includes('LONG')) return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 47; echo never' })])
  return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 1; echo working' })])
}

const quick = (what: string, name: string): ToolArgs => ({ agent: 'general-purpose', task: `QUICK ${what}`, name })

/** The orchestrator's first tool call, by the keyword in the user's prompt. */
const FIRST_CALL: Array<[string, ToolArgs]> = [
  ['PARALLEL', { tasks: [quick('one', 'a'), quick('two', 'b')] }],
  ['WIDGET', { tasks: [quick('one', 'a'), { agent: 'general-purpose', task: 'LONG job', name: 'b' }] }],
  ['MANY', { tasks: [{ agent: 'general-purpose', task: 'LONG job', name: 'b' }, ...[1, 2, 3, 4, 5, 6].map((n) => quick(`c${n}`, `c${n}`))] }],
  ['CANCEL', { agent: 'general-purpose', task: 'LONG job', name: 'w1' }],
  ['STALL', { agent: 'general-purpose', task: 'LONG job', name: 'w1' }],
  ['SUBCTX', { agent: 'general-purpose', task: 'CONTEXT please', name: 'c1' }],
]

/** CANCEL after a tool result: wait a moment, cancel w1, then report the answer. */
function cancelStep(last: Message, text: string) {
  if (last.toolName === 'subagent' && text.startsWith('Started')) return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 3' })])
  if (last.toolName === 'bash') return fauxAssistantMessage([fauxToolCall('subagent', { cancel: 'w1' })])
  return fauxAssistantMessage(`cancelled: ${text}`)
}

/** What the orchestrator does with a notice, for the scripts without one of their own. */
function onNotice(messages: Message[], first: string, text: string) {
  if (first.includes('STALL')) return fauxAssistantMessage(`STALLED: ${/w1 .*still running/.exec(text)?.[0] ?? text}`)
  if (text.includes('Needs your input')) return fauxAssistantMessage([fauxToolCall('subagent_message', { to: 'w1', message: 'ANSWER: blue' })])
  const finals = messages.flatMap((message) => textOf(message).match(/final: [^\n|<>]*[^\n|<> ]/g) ?? [])
  return fauxAssistantMessage(`REPORT <<${[...new Set(finals)].sort().join(' | ')}>>`)
}

function orchestrator(context: Context) {
  const messages = context.messages
  const first = textOf(messages.find((message) => message.role === 'user'))
  const last = messages.at(-1)
  const text = textOf(last)

  if (first.includes('FORKS')) return forks(context)
  if (first.includes('TRIO')) return trio(context)
  if (first.includes('ROUTE')) return route(context)
  if (first.includes('QUEUE')) return queue(context)
  if (first.includes('PANELS')) return panels(context)
  if (first.includes('MCPTOOL')) return mcpTool(context, first)
  if (first.includes('TRACKING')) return trackingScript(context)
  if (first.includes('TODO')) return todoScript(context)
  if (first.includes('CONTEXT')) return contextScript(context)
  if (first.includes('ATTACH')) return attachScript(context)
  if (first.includes('IDLE')) return idleScript(context)
  if (first.includes('SECRET')) return secretScript(context)
  if (first.includes('PLAIN')) return fauxAssistantMessage('PLAIN ANSWER')
  if (last?.role === 'toolResult') return first.includes('CANCEL') ? cancelStep(last, text) : fauxAssistantMessage(`ok: ${text.slice(0, 40)}`)
  if (text.includes('<subagent-notification>')) return onNotice(messages, first, text)
  const call = FIRST_CALL.find(([keyword]) => first.includes(keyword))?.[1] ?? { agent: 'general-purpose', task: 'WORK please', name: 'w1' }
  return fauxAssistantMessage([fauxToolCall('subagent', call)])
}

/** FORKS: something to remember first, then a fork, started after a todo in the same turn. */
function forks(context: Context) {
  const last = context.messages.at(-1)
  const text = textOf(last)
  if (last?.role === 'toolResult') return fauxAssistantMessage(last.toolName === 'todo' ? [fauxToolCall('subagent', { agent: 'fork', task: 'FORKTASK', name: 'f' })] : `RESULT ${text}`)
  if (text.includes('<subagent-notification>')) return fauxAssistantMessage(`REPORT <<${(text.match(/final: [^\n]*/g) ?? []).join(' | ')}>>`)
  const tell = /TELL (\S+) (.*)/.exec(text)
  if (tell) return fauxAssistantMessage([fauxToolCall('subagent_message', { to: tell[1], message: tell[2] })])
  if (text.includes('PAIR')) return fauxAssistantMessage([fauxToolCall('subagent', { tasks: ['one', 'two'].map((name) => ({ agent: 'fork', task: `FORKTASK ${name}`, name })) })])
  return fauxAssistantMessage(text.includes('GO') ? [fauxToolCall('todo', { action: 'add', text: 'Main work' })] : 'NOTED')
}

/** TRIO: three subagents in three states, then whatever the last prompt asks. A notice can
 * reach the model in the same request as a prompt or a tool result, so all of what is new
 * since its last answer is answered. */
function trio(context: Context) {
  const isNotice = (text: string): boolean => text.includes('<subagent-notification>')
  const fresh = context.messages.slice(context.messages.map((message) => message.role).lastIndexOf('assistant') + 1)
  const said = fresh.flatMap((message) => {
    const text = textOf(message)
    if (message.role === 'toolResult') return [`RESULT ${text}`]
    return message.role === 'user' && isNotice(text) ? [`GOT <<${(text.match(/final: [^\n]*/g) ?? []).join(' | ')}>>`] : []
  })
  const prompt = fresh.filter((message) => message.role === 'user' && !isNotice(textOf(message))).at(-1)
  if (!prompt) return fauxAssistantMessage(said.join('\n'))
  const text = textOf(prompt)
  if (text.includes('SEE')) {
    const system = currentSection(context, 'subagents')
    const names = (pattern: RegExp): string => [...system.matchAll(pattern)].map((match) => match[1]).join(',') || 'none'
    return fauxAssistantMessage([...said, `SEES restored=${yesNo(system.includes('Restored from before'))} interrupted=${names(/\((\w+), general-purpose\) interrupted/g)} idle=${names(/\((\w+), general-purpose\) idle/g)} asking=${names(/\((\w+), general-purpose\) asks:/g)}`].join('\n'))
  }
  const tell = /TELL (\S+) (.*)/.exec(text)
  const start = { tasks: [quick('one', 'a'), { agent: 'general-purpose', task: 'LONG job', name: 'b' }, { agent: 'general-purpose', task: 'WORK please', name: 'c' }] }
  const call = tell ? fauxToolCall('subagent_message', { to: tell[1], message: tell[2] }) : fauxToolCall('subagent', text.includes('LIST') ? { status: true } : start)
  return fauxAssistantMessage([...(said.length > 0 ? [fauxText(said.join('\n'))] : []), call])
}

/** ROUTE: two unrelated pieces of work, so two subagents; then a status listing. */
function route(context: Context) {
  const messages = context.messages
  const last = messages.at(-1)
  const text = textOf(last)
  if (last?.role === 'toolResult') {
    if (text.startsWith('ID')) {
      const system = systemText(context)
      const section = (name: string): string => system.split(`<${name}>`)[1]?.split(`</${name}>`)[0] ?? ''
      const listed = section('tools').includes('\n- subagent: ')
      const when = section('rules').includes('Use the Explore subagent when')
      return fauxAssistantMessage(`ROUTED guide=${yesNo(system.includes('Routing work:'))} listed=${yesNo(listed)} when=${yesNo(when)}`)
    }
    return fauxAssistantMessage('waiting for the subagent')
  }
  const notices = messages.filter((message) => textOf(message).includes('<subagent-notification>')).length
  if (notices === 0) return fauxAssistantMessage([fauxToolCall('subagent', { agent: 'general-purpose', task: 'QUICK one', name: 'a' })])
  if (notices === 1) return fauxAssistantMessage([fauxToolCall('subagent', { agent: 'general-purpose', task: 'QUICK two', name: 'b' })])
  return fauxAssistantMessage([fauxToolCall('subagent', { status: true })])
}

/** TODO: one todo call per request, chosen by how many todo results the history holds. */
const TODO_STEPS: ToolArgs[] = [
  { action: 'add', text: 'Build the API' },
  { action: 'add', text: 'Write the docs' },
  { action: 'add', text: 'Ship it', activeForm: 'Shipping it' },
  { action: 'complete', id: 1 },
  { action: 'start', id: 2 },
  { action: 'start', id: 3 },
]
const TODO_FINISH: ToolArgs[] = [
  { action: 'complete', id: 2 },
  { action: 'complete', id: 3 },
]

function todoScript(context: Context) {
  const messages = context.messages
  const done = messages.filter((message) => message.role === 'toolResult' && message.toolName === 'todo').length
  if (done < TODO_STEPS.length) return fauxAssistantMessage([fauxToolCall('todo', TODO_STEPS[done])])
  if (done === TODO_STEPS.length && messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('PLANNED')
  const finishing = done - TODO_STEPS.length
  if (finishing < TODO_FINISH.length) return fauxAssistantMessage([fauxToolCall('todo', TODO_FINISH[finishing])])
  return fauxAssistantMessage(`FINISHED reminded=${yesNo(systemText(context).includes('The todo list has unfinished items'))}`)
}

/** TRACKING: which of the two places that say when to use the todo tool reached the model. */
function trackingScript(context: Context) {
  const description =
    context.messages
      .flatMap((message) => message.toolsAdded ?? [])
      .filter((tool) => tool.name === 'todo')
      .at(-1)?.description ?? ''
  const rules = currentSection(context, 'rules')
  return fauxAssistantMessage(`TRACKING description=${yesNo(/3 or more distinct steps/.test(description))} rules=${yesNo(rules.includes('Use the todo tool'))}`)
}

/** PANELS: one tool call per request, so the todo list appears after the subagents. */
function panels(context: Context) {
  const steps = [fauxToolCall('subagent', { agent: 'general-purpose', task: 'LONG job', name: 'b' }), fauxToolCall('bash', { command: 'sleep 5' }), fauxToolCall('todo', { action: 'add', text: 'Ship it' })]
  const step = steps[context.messages.filter((message) => message.role === 'toolResult').length]
  return fauxAssistantMessage(step ? [step] : 'PANELS UP')
}

/** MCPTOOL: one call of the named tool. */
function mcpTool(context: Context, prompt: string) {
  const last = context.messages.at(-1)
  if (last?.role === 'toolResult') return fauxAssistantMessage(`MCP SAID <<${textOf(last)}>>`)
  const name = /MCPTOOL (\S+)/.exec(prompt)?.[1] ?? ''
  return fauxAssistantMessage(toolNames(context).has(name) ? [fauxToolCall(name, { text: 'ping' })] : `MCP MISSING ${name}`)
}

/** How often each `MARK-<name>` token and each dedup pointer occurs in `text`. */
function contextCounts(label: string, text: string): string {
  const counts = new Map<string, number>()
  for (const [, name] of text.matchAll(/MARK-([\w-]+)/g)) counts.set(name, (counts.get(name) ?? 0) + 1)
  const marks = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => `${name}=${count}`)
  const pointers = text.match(/omitted: same (?:text|content)/gi)?.length ?? 0
  return `${label} ${[...marks, `pointers=${pointers}`].join(' ')}`
}

/** CONTEXT: what reached the system prompt, counted, so a test can see repeats go. */
function contextScript(context: Context) {
  return fauxAssistantMessage(contextCounts('CONTEXT', systemText(context)))
}

/** SECRET: read a file below a folder whose name starts with @, then repeat what came back. */
function secretScript(context: Context) {
  const last = context.messages.at(-1)
  if (last?.role !== 'toolResult') return fauxAssistantMessage([fauxToolCall('read', { path: '@secret/key.txt' })])
  return fauxAssistantMessage(`SECRET ${textOf(last)}`)
}

/** ATTACH: touch a file below cwd, then count what its tool result carried. */
function attachScript(context: Context) {
  const last = context.messages.at(-1)
  if (last?.role !== 'toolResult') return fauxAssistantMessage([fauxToolCall('read', { path: 'sub/notes.txt' })])
  return fauxAssistantMessage(contextCounts('ATTACH', textOf(last)))
}

const ASKING = 'waiting for your answer'

/** QUEUE's busy turn: sleep and list the subagents in turns until all three have asked,
 * however slowly they started, then answer c. Two lists in a row must show it: a question
 * takes up to 4 seconds to become a held notice (the stats call, then the batch window). */
function busyStep(sleeps: number, lists: Message[]) {
  if (sleeps > lists.length) return fauxAssistantMessage([fauxToolCall('subagent', { status: true })])
  const allAsked = (list: Message): boolean => textOf(list).match(/asks: which color\?/g)?.length === 3
  if (lists.length < 2 || !lists.slice(-2).every(allAsked)) return fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 4' })])
  return fauxAssistantMessage([fauxToolCall('subagent_message', { to: 'c', message: 'ANSWER: red' })])
}

/** QUEUE, decided from the whole history: notices steered into the busy turn land after
 * tool results, so the last message alone does not say where the script is. */
function queue(context: Context) {
  const messages = context.messages
  const results = (tool: string) => messages.filter((message) => message.role === 'toolResult' && message.toolName === tool)
  if (results('subagent').length === 0) {
    const ask = (name: string): ToolArgs => ({ agent: 'general-purpose', task: 'WORK please', name })
    return fauxAssistantMessage([fauxToolCall('subagent', { tasks: [ask('a'), ask('b'), ask('c')] })])
  }
  if (results('subagent_message').length === 0) return busyStep(results('bash').length, results('subagent').slice(1))
  let asked = -1
  messages.forEach((message, index) => {
    if (message.role !== 'system' && textOf(message).includes(ASKING)) asked = index
  })
  if (asked === -1) return fauxAssistantMessage('BUSY DONE')
  const answered = messages.slice(asked).some((message) => message.role === 'toolResult' && message.toolName === 'subagent_message')
  if (!answered) {
    const names = ['a', 'b', 'c'].filter((name) => textOf(messages[asked]).includes(`(${name}, general-purpose) asks:`))
    const color: Record<string, string> = { a: 'blue', b: 'green', c: 'red' }
    return fauxAssistantMessage(names.map((name) => fauxToolCall('subagent_message', { to: name, message: `ANSWER: ${color[name]}` })))
  }
  const finals = [...new Set(messages.flatMap((message) => textOf(message).match(/final: painted \w+/g) ?? []))].sort()
  return fauxAssistantMessage(finals.length === 3 ? `REPORT <<${finals.join(' | ')}>>` : `noted ${finals.length}`)
}

/** IDLE: a long answer, numbered by how many IDLE prompts the user has sent. */
function idleScript(context: Context) {
  const prompts = context.messages.filter((message) => message.role === 'user' && textOf(message).includes('IDLE')).length
  return fauxAssistantMessage(`IDLE READY ${prompts}\n${'filler text for the context. '.repeat(150)}`)
}

/** pi's compaction (and turn-prefix) summary requests carry its summarization system prompt. */
const isSummaryRequest = (context: Context & { systemPrompt?: string }): boolean => `${context.systemPrompt ?? ''}\n${systemText(context)}`.includes('context summarization assistant')

async function summary(context: Context) {
  if (context.messages.some((message) => textOf(message).includes('SLOWSUM'))) await new Promise((resolve) => setTimeout(resolve, 8000))
  return fauxAssistantMessage('IDLE SUMMARY')
}

export default function (pi: { registerProvider: (provider: unknown) => void }) {
  const isChild = process.env.PI_CODE_SUBAGENT === '1'
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', contextWindow: 100_000, maxTokens: 1000 }], tokensPerSecond: 10_000 })
  const step = (context: unknown) => {
    if (isSummaryRequest(context as Context)) return summary(context as Context)
    return isChild ? child(context as Context) : orchestrator(context as Context)
  }
  faux.setResponses(Array.from({ length: 200 }, () => step))
  pi.registerProvider(faux.provider)
}
