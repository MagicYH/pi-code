/**
 * Todo Extension - Claude Code style todo tracking with a live overlay
 *
 * This extension:
 * - Registers a `todo` tool for the LLM (add, start, complete, delete, clear, list)
 * - Registers `/todos` to view the list and `/todos-widget` to choose its display
 * - Shows the full list above the editor by default, or one progress line on request
 *
 * Todos move through a status machine: pending -> in_progress -> completed.
 * Several todos can be in_progress at once, as in Claude Code's task list: work
 * handed to subagents runs in parallel. An optional activeForm label (present
 * continuous, e.g. "Writing tests") is shown while a todo is in_progress.
 *
 * The list is kept from going stale the way Claude Code keeps its own: while
 * any todo is unfinished, each run's system prompt carries the list and asks
 * the model to update it, and once a run settles with every todo completed the
 * list clears itself (the widget hides with it).
 *
 * Mutations persist copied snapshots in branch-local custom session entries,
 * including calls nested inside other tools. Legacy tool result details still
 * replay on older branches. The same replay runs on session_start, session_tree,
 * and session_compact, so the list survives compaction without external files.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, SessionEntry, Theme } from '@earendil-works/pi-coding-agent'
import { matchesKey, Text, type TUI, truncateToWidth } from '@earendil-works/pi-tui'
import { type Static, Type } from 'typebox'
import { hasHumanUI } from './internal/human-ui.ts'
import { addPromptSection } from './internal/prompt-options.ts'

import { stringEnum } from './internal/string-enum.ts'
import { setOrderedWidget } from './internal/widget-order.ts'

type TodoStatus = 'pending' | 'in_progress' | 'completed'
type TodoAction = 'add' | 'start' | 'complete' | 'delete' | 'clear' | 'list'

export interface Todo {
  id: number
  text: string
  status: TodoStatus
  activeForm?: string
}

interface PersistedTodoState {
  todos?: LegacyTodo[]
  nextId: number
}

interface TodoDetails {
  action: TodoAction
  todos: Todo[]
  nextId: number
  error?: string
}

/** Pre-status-machine persisted shape (`done` boolean) still replays. */
export interface LegacyTodo {
  id: number
  text: string
  status?: TodoStatus
  activeForm?: string
  done?: boolean
}

const TodoParams = Type.Object({
  action: stringEnum(['add', 'start', 'complete', 'delete', 'clear', 'list'] as const),
  text: Type.Optional(Type.String({ description: 'Todo text (for add)' })),
  activeForm: Type.Optional(
    Type.String({
      description: "Present-continuous label shown while in_progress, e.g. 'Writing tests' (for add/start)",
    }),
  ),
  id: Type.Optional(Type.Number({ description: 'Todo ID (for start, complete, delete)' })),
})

type TodoParamsType = Static<typeof TodoParams>

/** When to use the tool is said here, as in Claude Code's TaskCreate, and not only in the
 * prompt rules: a custom output style or system prompt replaces the rules, while the tool's
 * description always goes out with the tool. */
export const TODO_DESCRIPTION = `Keep a todo list for the work in this session. It tracks your progress, keeps multi-step work organized, and shows the user what you are doing and what is left.

When to use it, without being asked:
- The work takes 3 or more distinct steps or actions, including steps you hand to subagents.
- The work needs planning or touches several parts of the project.
- The user gives you several things to do (numbered, comma-separated or in prose), or asks for a todo list.
- New instructions arrive while you work: add them as todos right away.
- You find follow-up work along the way: add it instead of keeping it in mind.

When not to use it:
- There is a single, straightforward task, or fewer than 3 trivial steps.
- The request is purely conversational or informational.

How to use it:
- Add the todos before you start, one per step, each a short imperative title that names the outcome ("Fix the login redirect").
- start a todo before you begin its work, and complete it as soon as the work is done. Several todos can be in_progress at once when their work runs in parallel, for example one per subagent.
- Complete a todo only when its work is fully done. While tests fail, the change is partial or an error is unresolved, leave it in_progress and add a todo for what is in the way.
- Delete a todo that no longer applies.

Actions: add (text, optional activeForm), start (id, optional activeForm), complete (id), delete (id), clear (removes every todo), list. Status: pending -> in_progress -> completed.

Instructions written for Claude Code call this tool TodoWrite, or TaskCreate, TaskUpdate and TaskList.`

const TOOL_NAME = 'todo'
const STATE_ENTRY_TYPE = 'pi-code:todo'
const WIDGET_KEY = 'todos'
const WIDGET_MODES = ['off', 'compact', 'full'] as const
type WidgetMode = (typeof WIDGET_MODES)[number]
// Content budget: heading + todo rows + optional "+N more" summary. The
// rendered widget is one line taller (trailing spacer below the panel).
const MAX_WIDGET_LINES = 12

export const normalizeTodo = (raw: LegacyTodo): Todo => {
  if (raw.status) return { id: raw.id, text: raw.text, status: raw.status, activeForm: raw.activeForm }
  return { id: raw.id, text: raw.text, status: raw.done ? 'completed' : 'pending' }
}

const statusGlyph = (status: TodoStatus, theme: Theme): string => {
  if (status === 'completed') return theme.fg('success', '✓')
  if (status === 'in_progress') return theme.fg('accent', '◐')
  return theme.fg('dim', '○')
}

const listMark = (status: TodoStatus): string => {
  if (status === 'completed') return '[x]'
  if (status === 'in_progress') return '[>]'
  return '[ ]'
}

/** Plain-text list, shared by the list action and the non-terminal /todos path. */
const plainTodoList = (todos: Todo[]): string => (todos.length ? todos.map((t) => `${listMark(t.status)} #${t.id}: ${t.text}`).join('\n') : 'No todos')

/** Prompt section asking the model to bring an unfinished list up to date. */
export const todoReminder = (todos: Todo[]): string =>
  [
    'The todo list has unfinished items:',
    plainTodoList(todos),
    'Keep it current: complete each todo whose work is done (todo action complete), including work a subagent finished, delete todos that no longer apply, and clear the list when nothing is left to do. Do not end your turn with finished work still open on the list. Do not mention this reminder to the user.',
  ].join('\n\n')

const overlayLabel = (todo: Todo, theme: Theme): string => {
  if (todo.status === 'completed') return theme.fg('dim', todo.text)
  if (todo.status === 'in_progress') return theme.fg('text', todo.activeForm ?? todo.text)
  return theme.fg('muted', todo.text)
}

/** The one-line widget's active part: the first in_progress todo, and how many more there are. */
const activeDetail = (todos: Todo[], theme: Theme): string => {
  const started = todos.filter((todo) => todo.status === 'in_progress')
  const active = started.at(0)
  // As Claude Code's spinner label: the first of activeForm and text that is not blank.
  const label = [active?.activeForm, active?.text].map((part) => part?.replace(/\s+/g, ' ').trim()).find(Boolean)
  if (!label) return ''
  const others = started.length > 1 ? theme.fg('dim', ` +${started.length - 1} more`) : ''
  return ` · ${statusGlyph('in_progress', theme)} ${theme.fg('text', label)}${others}`
}

interface OverlayLayout {
  visible: Todo[]
  hiddenCompleted: number
  truncatedTail: number
}

/**
 * Fit todos into `budget` rows: drop completed first, then truncate the
 * non-completed tail. On overflow one row is reserved for the "+N more"
 * summary the caller appends.
 */
export const layoutOverlay = (todos: Todo[], budget: number): OverlayLayout => {
  if (todos.length <= budget) {
    return { visible: todos, hiddenCompleted: 0, truncatedTail: 0 }
  }
  const innerBudget = budget - 1
  const nonCompleted = todos.filter((t) => t.status !== 'completed')
  const totalCompleted = todos.length - nonCompleted.length
  if (nonCompleted.length <= innerBudget) {
    const kept = new Set<Todo>(nonCompleted)
    for (const t of todos) {
      if (kept.size >= innerBudget) break
      if (t.status === 'completed') kept.add(t)
    }
    const visible = todos.filter((t) => kept.has(t))
    const shownCompleted = visible.filter((t) => t.status === 'completed').length
    return { visible, hiddenCompleted: totalCompleted - shownCompleted, truncatedTail: 0 }
  }
  return {
    visible: nonCompleted.slice(0, innerBudget),
    hiddenCompleted: totalCompleted,
    truncatedTail: nonCompleted.length - innerBudget,
  }
}

/**
 * Persistent widget above the editor. Factory-form setWidget registration,
 * register-once + requestRender() refresh, auto-hide when the list is empty.
 * Reads live state via getTodos() at render time.
 */
class TodoOverlay {
  mode: WidgetMode = 'full'
  private uiCtx?: ExtensionUIContext
  private widgetRegistered = false
  private tui?: TUI
  private readonly getTodos: () => Todo[]

  constructor(getTodos: () => Todo[]) {
    this.getTodos = getTodos
  }

  setUICtx(ctx: ExtensionUIContext): void {
    // Identity-compare so repeat session_start handlers are idempotent;
    // on identity change (/reload) invalidate so update() re-registers.
    if (ctx !== this.uiCtx) {
      this.uiCtx = ctx
      this.widgetRegistered = false
      this.tui = undefined
    }
  }

  update(): void {
    if (!this.uiCtx) return
    if (this.mode === 'off' || this.getTodos().length === 0) {
      this.hide()
      return
    }
    if (this.widgetRegistered) {
      this.tui?.requestRender()
      return
    }
    setOrderedWidget(this.uiCtx, WIDGET_KEY, (tui, theme) => {
      this.tui = tui
      return {
        render: (width: number) => this.renderWidget(theme, width),
        invalidate: () => {
          this.widgetRegistered = false
          this.tui = undefined
        },
      }
    })
    this.widgetRegistered = true
  }

  dispose(): void {
    this.hide()
    this.uiCtx = undefined
  }

  private hide(): void {
    if (!this.widgetRegistered) return
    if (this.uiCtx) setOrderedWidget(this.uiCtx, WIDGET_KEY, undefined)
    this.widgetRegistered = false
    this.tui = undefined
  }

  private renderWidget(theme: Theme, width: number): string[] {
    const todos = this.getTodos()
    if (this.mode === 'off' || todos.length === 0) return []
    const truncate = (line: string): string => truncateToWidth(line, width, '…')

    const completed = todos.filter((t) => t.status === 'completed').length
    const hasActive = completed < todos.length
    const headingColor = hasActive ? 'accent' : 'dim'
    const headingIcon = hasActive ? '●' : '○'
    const heading = theme.fg(headingColor, `${headingIcon} Todos (${completed}/${todos.length})`)
    if (this.mode === 'compact') {
      return [truncate(heading + activeDetail(todos, theme))]
    }
    const lines = [truncate(heading)]

    const layout = layoutOverlay(todos, MAX_WIDGET_LINES - 1)
    for (const todo of layout.visible) {
      lines.push(truncate(`${theme.fg('dim', '├─')} ${statusGlyph(todo.status, theme)} ${overlayLabel(todo, theme)}`))
    }

    const totalHidden = layout.hiddenCompleted + layout.truncatedTail
    if (totalHidden === 0) {
      const last = lines.length - 1
      lines[last] = lines[last].replace('├─', '└─')
    } else {
      const parts: string[] = []
      if (layout.hiddenCompleted > 0) parts.push(`${layout.hiddenCompleted} completed`)
      if (layout.truncatedTail > 0) parts.push(`${layout.truncatedTail} pending`)
      lines.push(truncate(theme.fg('dim', `└─ +${totalHidden} more (${parts.join(', ')})`)))
    }
    // Trailing spacer so the panel isn't flush against the editor box.
    lines.push('')
    return lines
  }
}

/**
 * UI component for the /todos command
 */
class TodoListComponent {
  private readonly todos: Todo[]
  private readonly theme: Theme
  private readonly onClose: () => void
  private cachedWidth?: number
  private cachedLines?: string[]

  constructor(todos: Todo[], theme: Theme, onClose: () => void) {
    this.todos = todos
    this.theme = theme
    this.onClose = onClose
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.onClose()
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines
    }

    const lines: string[] = []
    const th = this.theme

    lines.push('')
    const title = th.fg('accent', ' Todos ')
    const headerLine = th.fg('borderMuted', '─'.repeat(3)) + title + th.fg('borderMuted', '─'.repeat(Math.max(0, width - 10)))
    lines.push(truncateToWidth(headerLine, width), '')

    if (this.todos.length === 0) {
      lines.push(truncateToWidth(`  ${th.fg('dim', 'No todos yet. Ask the agent to add some!')}`, width))
    } else {
      const completed = this.todos.filter((t) => t.status === 'completed').length
      const completedLabel = `${completed}/${this.todos.length} completed`
      lines.push(truncateToWidth(`  ${th.fg('muted', completedLabel)}`, width), '')

      for (const todo of this.todos) {
        const glyph = statusGlyph(todo.status, th)
        const id = th.fg('accent', `#${todo.id}`)
        const text = todo.status === 'completed' ? th.fg('dim', todo.text) : th.fg('text', todo.text)
        let line = `  ${glyph} ${id} ${text}`
        if (todo.status === 'in_progress' && todo.activeForm) {
          const activeFormLabel = `(${todo.activeForm})`
          line += ` ${th.fg('dim', activeFormLabel)}`
        }
        lines.push(truncateToWidth(line, width))
      }
    }

    lines.push('', truncateToWidth(`  ${th.fg('dim', 'Press Escape to close')}`, width), '')

    this.cachedWidth = width
    this.cachedLines = lines
    return lines
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }
}

// pi-core's ExtensionRunner throws this exact phrase from an invalidated ctx
// proxy after session replacement/reload. Match the stable substring so
// genuine replay bugs still propagate instead of being silently swallowed.
const isStaleCtxError = (e: unknown): boolean => /stale after session replacement/.test(String(e))

const LIST_RESULT_PREVIEW = 5

const renderTodoListResult = (todoList: Todo[], expanded: boolean, theme: Theme): Text => {
  if (todoList.length === 0) {
    return new Text(theme.fg('dim', 'No todos'), 0, 0)
  }
  let listText = theme.fg('muted', `${todoList.length} todo(s):`)
  const display = expanded ? todoList : todoList.slice(0, LIST_RESULT_PREVIEW)
  for (const t of display) {
    const idLabel = `#${t.id}`
    const itemText = t.status === 'completed' ? theme.fg('dim', t.text) : theme.fg('muted', t.text)
    listText += `\n${statusGlyph(t.status, theme)} ${theme.fg('accent', idLabel)} ${itemText}`
  }
  if (!expanded && todoList.length > LIST_RESULT_PREVIEW) {
    const moreLabel = `... ${todoList.length - LIST_RESULT_PREVIEW} more`
    listText += `\n${theme.fg('dim', moreLabel)}`
  }
  return new Text(listText, 0, 0)
}

/** Read provider snapshots, allowing legacy direct results until the first snapshot. */
const persistedTodoDetails = (entry: SessionEntry, includeLegacy: boolean): PersistedTodoState | undefined => {
  if (entry.type === 'custom' && entry.customType === STATE_ENTRY_TYPE) return entry.data as PersistedTodoState | undefined
  if (!includeLegacy || entry.type !== 'message') return undefined
  const message = entry.message
  if (message.role !== 'toolResult' || message.toolName !== TOOL_NAME) return undefined
  return message.details as PersistedTodoState | undefined
}

/** Register the branch-local Todo provider, viewer, and live widget. */
export default function todoExtension(pi: ExtensionAPI) {
  // In-memory state (reconstructed from session on load)
  let todos: Todo[] = []
  let nextId = 1
  const overlay = new TodoOverlay(() => todos)

  /**
   * Reconstruct state from session entries.
   * Provider snapshots supersede legacy results, whose completion order can
   * differ from mutation order. Commit only after a full scan so a stale ctx
   * leaves the current state intact.
   */
  const reconstructState = (ctx: ExtensionContext) => {
    let replayTodos: Todo[] = []
    let replayNextId = 1
    let hasProviderSnapshot = false

    for (const entry of ctx.sessionManager.getBranch()) {
      const details = persistedTodoDetails(entry, !hasProviderSnapshot)
      // pi persists a failed tool call as `details: {}`, which is truthy: a rejected
      // or blocked call would otherwise throw here and break replay for the rest of
      // the session, losing the list on every resume, fork and compaction.
      if (Array.isArray(details?.todos)) {
        replayTodos = details.todos.map(normalizeTodo)
        replayNextId = details.nextId
        if (entry.type === 'custom') hasProviderSnapshot = true
      }
    }

    todos = replayTodos
    nextId = replayNextId
  }

  /**
   * Replay for session_tree/session_compact. Auto-compaction races session
   * disposal: pi-core can emit these with an already-invalidated ctx proxy
   * whose getters throw the stale error. The replacement session's
   * session_start replays state, so keep current state on a stale ctx.
   */
  const replayAndRefresh = (ctx: ExtensionContext) => {
    try {
      reconstructState(ctx)
    } catch (e) {
      if (!isStaleCtxError(e)) throw e
    }
    overlay.update()
  }

  pi.on('session_start', (_event, ctx) => {
    reconstructState(ctx)
    if (hasHumanUI(ctx)) overlay.setUICtx(ctx.ui)
    overlay.update()
  })
  pi.on('session_tree', (_event, ctx) => replayAndRefresh(ctx))
  pi.on('session_compact', (_event, ctx) => replayAndRefresh(ctx))
  pi.on('session_shutdown', () => overlay.dispose())

  // Claude Code reminds the model of a stale list; here every run that starts with
  // unfinished todos (a user prompt or a subagent notice) carries the list.
  pi.on('before_agent_start', (event) => {
    if (todos.every((t) => t.status === 'completed')) return
    const text = todoReminder(todos)
    if (addPromptSection(event, 'todo_list', text)) return
    return { systemPrompt: `${event.systemPrompt}\n\n## Todo list\n\n${text}` }
  })

  // As in Claude Code, a fully completed list goes away. Wait until the run has settled (no
  // retry, compaction or queued continuation left), so the last tick stays visible while
  // the agent is still working.
  pi.on('agent_settled', () => {
    if (todos.length === 0 || todos.some((t) => t.status !== 'completed')) return
    todos = []
    nextId = 1
    pi.appendEntry(STATE_ENTRY_TYPE, { todos: [], nextId })
    overlay.update()
  })

  // Reads live state at render time; never replay the branch here (the
  // branch is stale until message_end runs after tool_execution_end).
  pi.on('tool_execution_end', (event) => {
    if (event.toolName !== TOOL_NAME || event.isError) return
    overlay.update()
  })

  const toolMessage = (text: string, details: TodoDetails) => ({
    content: [{ type: 'text' as const, text }],
    details,
  })
  // pi keeps a result's details by reference in the live session, and start/complete
  // mutate the todo objects in place, so each result carries its own copies: without
  // them a rewind replays, and the TUI re-renders, today's statuses on earlier calls.
  const snapshot = () => todos.map((t) => ({ ...t }))
  /** Persist successful mutations before direct or nested execution returns. */
  const ok = (action: TodoAction, text: string) => {
    if (action !== 'list') pi.appendEntry(STATE_ENTRY_TYPE, { todos: snapshot(), nextId })
    return toolMessage(text, { action, todos: snapshot(), nextId })
  }
  const fail = (action: TodoAction, error: string) => toolMessage(`Error: ${error}`, { action, todos: snapshot(), nextId, error })

  const handleAdd = (params: TodoParamsType) => {
    if (!params.text) return fail('add', 'text required for add')
    const newTodo: Todo = { id: nextId++, text: params.text, status: 'pending', activeForm: params.activeForm }
    todos.push(newTodo)
    return ok('add', `Added todo #${newTodo.id}: ${newTodo.text}`)
  }

  const handleStart = (params: TodoParamsType) => {
    if (params.id === undefined) return fail('start', 'id required for start')
    const todo = todos.find((t) => t.id === params.id)
    if (!todo) return fail('start', `#${params.id} not found`)
    todo.status = 'in_progress'
    if (params.activeForm) todo.activeForm = params.activeForm
    return ok('start', `Started #${todo.id}: ${todo.text}`)
  }

  const handleComplete = (params: TodoParamsType) => {
    if (params.id === undefined) return fail('complete', 'id required for complete')
    const todo = todos.find((t) => t.id === params.id)
    if (!todo) return fail('complete', `#${params.id} not found`)
    todo.status = 'completed'
    return ok('complete', `Completed #${todo.id}: ${todo.text}`)
  }

  const handleDelete = (params: TodoParamsType) => {
    if (params.id === undefined) return fail('delete', 'id required for delete')
    const index = todos.findIndex((t) => t.id === params.id)
    if (index === -1) return fail('delete', `#${params.id} not found`)
    const [removed] = todos.splice(index, 1)
    return ok('delete', `Deleted #${removed.id}: ${removed.text}`)
  }

  const handleClear = () => {
    const count = todos.length
    todos = []
    nextId = 1
    return ok('clear', `Cleared ${count} todos`)
  }

  const handleList = () => ok('list', plainTodoList(todos))

  // Register the todo tool for the LLM
  pi.registerTool({
    name: TOOL_NAME,
    label: 'Todo',
    description: TODO_DESCRIPTION,
    promptSnippet: 'Manage a todo list to plan and track multi-step work',
    promptGuidelines: [
      'Use the todo tool to create todos for any multi-step work (3+ steps) or when the user gives you a list of tasks. Skip it for single trivial tasks and purely conversational requests.',
      "Mark a todo in_progress (todo action start) BEFORE beginning work on it, passing activeForm as a present-continuous label (e.g. 'Writing tests'). Several can be in_progress at once when their work runs in parallel, such as one per running subagent.",
      'Mark a todo completed (todo action complete) IMMEDIATELY after finishing it; never batch completions or leave finished work in_progress.',
      'When a todo is done by a subagent or other background work, complete it once the result arrives, even if you have started another todo since. Before you end your turn, complete every finished todo and delete every todo that no longer applies.',
    ],
    parameters: TodoParams,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) /* NOSONAR typescript:S7503 - pi types a tool execute as returning a Promise */ {
      switch (params.action) {
        case 'add':
          return handleAdd(params)
        case 'start':
          return handleStart(params)
        case 'complete':
          return handleComplete(params)
        case 'delete':
          return handleDelete(params)
        case 'clear':
          return handleClear()
        case 'list':
          return handleList()
        default:
          return fail('list', `unknown action: ${params.action}`)
      }
    },

    renderCall(args, theme, _context) {
      let text = theme.fg('toolTitle', theme.bold('todo ')) + theme.fg('muted', args.action)
      if (args.id !== undefined) {
        const idLabel = `#${args.id}`
        text += ` ${theme.fg('accent', idLabel)}`
      }
      if (args.text) {
        const textLabel = `"${args.text}"`
        text += ` ${theme.fg('dim', textLabel)}`
      }
      if (args.activeForm) {
        const activeFormLabel = `(${args.activeForm})`
        text += ` ${theme.fg('dim', activeFormLabel)}`
      }
      return new Text(text, 0, 0)
    },

    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as TodoDetails | undefined
      if (!details) {
        const text = result.content[0]
        return new Text(text?.type === 'text' ? text.text : '', 0, 0)
      }

      if (details.error) {
        return new Text(theme.fg('error', `Error: ${details.error}`), 0, 0)
      }

      if (details.action === 'list') {
        return renderTodoListResult(details.todos, expanded, theme)
      }

      const text = result.content[0]
      const msg = text?.type === 'text' ? text.text : ''
      const glyph = details.action === 'start' ? theme.fg('accent', '◐ ') : theme.fg('success', '✓ ')
      return new Text(glyph + theme.fg('muted', msg), 0, 0)
    },
  })

  pi.registerCommand('todos-widget', {
    description: 'Set the todo widget display: off, compact, or full (default)',
    getArgumentCompletions: (prefix) => {
      const modes = WIDGET_MODES.filter((mode) => mode.startsWith(prefix))
      return modes.length ? modes.map((mode) => ({ value: mode, label: mode })) : null
    },
    handler: async (args, ctx) => /* NOSONAR typescript:S7503 - pi types a command handler as returning Promise<void> */ {
      if (!hasHumanUI(ctx)) {
        ctx.ui.notify('/todos-widget requires interactive mode', 'error')
        return
      }
      // RPC binds a UI context but ignores widget factories, so no mode would show anything.
      if (ctx.mode !== 'tui') {
        ctx.ui.notify('/todos-widget needs the terminal UI; /todos lists the todos', 'warning')
        return
      }
      const arg = args.trim()
      const usage = 'Usage: /todos-widget off|compact|full'
      if (!arg) {
        ctx.ui.notify(`Todo widget: ${overlay.mode}. ${usage}`, 'info')
        return
      }
      const mode = WIDGET_MODES.find((value) => value === arg)
      if (!mode) {
        ctx.ui.notify(usage, 'warning')
        return
      }
      overlay.mode = mode
      overlay.update()
      ctx.ui.notify(`Todo widget: ${mode}`, 'info')
    },
  })

  // Register the /todos command for users
  pi.registerCommand('todos', {
    description: 'Show all todos on the current branch',
    handler: async (_args, ctx) => {
      if (!hasHumanUI(ctx)) {
        ctx.ui.notify('/todos requires interactive mode', 'error')
        return
      }

      // ui.custom() is terminal-only: with a UI but no terminal (RPC mode) it
      // resolves undefined without showing anything, so notify the plain list.
      if (ctx.mode !== 'tui') {
        ctx.ui.notify(plainTodoList(todos), 'info')
        return
      }

      await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
        return new TodoListComponent(todos, theme, () => done())
      })
    },
  })
}
