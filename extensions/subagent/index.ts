/**
 * Subagents: delegate a task to a named agent running in its own `pi --mode rpc`
 * process, with its own context window. Every subagent runs in the background: the
 * tool returns at once, a notification arrives each time the subagent finishes a turn,
 * and subagent_message talks to it while it runs, idles, or after its process was
 * closed. docs/wiki/subagents/messaging-design.md is the design.
 *
 * This file is the entry point only: the tools, the session hooks and the commands.
 * The work lives beside it, one concern per module:
 *   agents.ts         discovery and frontmatter
 *   child.ts          how a child is configured before it is spawned
 *   modes.ts          the project-agent gate and a run's spawn spec
 *   rpc-child.ts      one RPC child process: JSONL, commands, shutdown
 *   run-manager.ts    the run registry and state machine
 *   run-events.ts     folding a child's events into its run
 *   notifier.ts       batching notices for the orchestrating session
 *   registry-text.ts  the text the model and /tasks read
 *   session-store.ts  where subagent sessions persist
 *   run.ts            the synchronous print-mode runner (agent hooks, fork skills)
 *
 * Names the tests reach for are re-exported below.
 */
import * as os from 'node:os'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { Key, Text } from '@earendil-works/pi-tui'
import { setAgentRunner } from '../internal/agent-run.ts'
import { setBackgroundAgentCounter } from '../internal/background-agents.ts'
import { allShells, shellsStatusText } from '../internal/background-shells.ts'
import { isMcpToolAliases, MCP_TOOLS_CHANNEL } from '../internal/mcp-alias.ts'
import { isProjectApprovedSilently } from '../internal/project-approval.ts'
import { addPromptSection } from '../internal/prompt-options.ts'
import { sessionHasTurns, sessionMailbox } from '../internal/session-mailbox.ts'
import { sharedSlot } from '../internal/shared-slot.ts'
import { SUBAGENT_CHANNEL } from '../internal/subagent-events.ts'
import { runSubagentStartHooks } from '../internal/subagent-hooks.ts'
import { setOrderedWidget } from '../internal/widget-order.ts'
import { skillDirs } from '../skills.ts'
import { type AgentConfig, type AgentScope, discoverAgents } from './agents.ts'
import { buildHookAgent, forkAgent, setKnownMcpAliases } from './child.ts'
import { checkProjectAgentGate, type LaunchContext, type LaunchRequest, prepareLaunch } from './modes.ts'
import { Notifier } from './notifier.ts'
import { MAX_TASKS_PER_CALL, SubagentMessageParams, SubagentParams, type SubagentParamsStatic } from './params.ts'
import { agentsListText, cannotResumeText, DELEGATION_INTRO, launchedText, othersText, ROUTING_GUIDE, restoredText, SUBAGENT_GUIDELINES, sendResultText, statusDetailText, statusListText, unknownRunText, unreadText, waitingText, widgetLines } from './registry-text.ts'
import { getFinalOutput } from './render.ts'
import { runSingleAgent } from './run.ts'
import { needsSnapshot, RUN_ENTRY_TYPE, replayRunEntries, restoreRun, runEntry, runSignature } from './run-log.ts'
import { runManager, type SendResult } from './run-manager.ts'
import { type Run, type Delivery as RunDelivery, visibleState } from './run-types.ts'
import { pruneSubagentSessions, retentionDays, subagentSessionRoot } from './session-store.ts'
import { subagentWidget } from './widget.ts'

export { AGENT_HOOK_SYSTEM, agentMemoryDir, agentMemorySection, buildHookAgent, setKnownMcpAliases, withMemoryTools } from './child.ts'
export { projectAgentGate } from './modes.ts'
export { agentsListText } from './registry-text.ts'
export { formatTokens, getFinalOutput } from './render.ts'
export { getPiInvocation } from './run.ts'

const WIDGET_THROTTLE_MS = 500
/** How often the widget is redrawn while a subagent runs, for its running time. */
const WIDGET_TICK_MS = 1000
/** Subagents the TUI widget lists under its header, active first. */
const WIDGET_MAX_RUNS = 5
/** Lists every subagent in the TUI widget, or only the first few again. */
const WIDGET_SHORTCUT = Key.ctrlAlt('s')

/** The notifier outlives an extension instance (/reload, a session switch), like the runs. */
const notifierSlot = sharedSlot<Notifier>('subagent-notifier')

function notifier(): Notifier {
  const existing = notifierSlot.get()
  if (existing) return existing
  const created = new Notifier({ deliver: () => {}, others: () => 'none', resumable: () => true, now: () => Date.now(), hold: () => false, stillWaiting: () => true })
  notifierSlot.set(created)
  return created
}

/** Test seam: stop every run and forget it, and drop pending notices. */
export function resetSubagentRuns(): void {
  runManager().killAll()
  runManager().reset()
  notifier().reset()
}

interface ToolDetails {
  runs: Array<{ id: string; name?: string; agent: string; state: string }>
}

const details = (runs: Run[] = []): ToolDetails => ({ runs: runs.map((run) => ({ id: run.id, name: run.name, agent: run.agent, state: visibleState(run.state) })) })
const reply = (text: string, runs: Run[] = []) => ({ content: [{ type: 'text' as const, text }], details: details(runs) })

function sendText(ref: string, result: SendResult, known: Run[]): string {
  if (result.ok) return sendResultText(result.run, result.outcome)
  if (!result.run) return unknownRunText(ref, known)
  if (result.run.state === 'crashed') return cannotResumeText(result.run, result.error)
  return `${result.run.id}: ${result.error}`
}

/** The launch requests a call makes, or why it makes none. */
function launchRequests(params: SubagentParamsStatic): LaunchRequest[] | string {
  const tasks = params.tasks ?? []
  const single = params.agent !== undefined || params.task !== undefined
  if (tasks.length > 0 && single) return 'Pass either agent and task, or tasks, not both.'
  if (tasks.length > MAX_TASKS_PER_CALL) return `Too many tasks (${tasks.length}); start at most ${MAX_TASKS_PER_CALL} per call.`
  if (tasks.length > 0) return tasks
  if (!params.agent || !params.task) return 'Pass agent and task to start a subagent, tasks to start several, status to list them, or cancel to stop one.'
  return [{ agent: params.agent, task: params.task, name: params.name, cwd: params.cwd }]
}

const preview = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}...` : text)

/** The subagent call as the TUI shows it, after the tool title. */
function callSummary(args: SubagentParamsStatic, theme: Theme): string {
  if (args.status !== undefined) return theme.fg('muted', args.status === true ? 'status' : `status ${String(args.status)}`)
  if (args.cancel) return theme.fg('warning', `cancel ${args.cancel}`)
  const tasks = args.tasks ?? []
  if (tasks.length > 0) {
    const lines = tasks.slice(0, 3).map((task) => `\n  ${theme.fg('accent', task.agent)}${theme.fg('dim', ` ${preview(task.task)}`)}`)
    const more = tasks.length > 3 ? `\n  ${theme.fg('muted', `... +${tasks.length - 3} more`)}` : ''
    return `${theme.fg('accent', `${tasks.length} in background`)}${lines.join('')}${more}`
  }
  const head = theme.fg('accent', args.agent ?? args.resume ?? '...') + (args.name ? theme.fg('muted', ` (${args.name})`) : '')
  return args.task ? `${head}\n  ${theme.fg('dim', preview(args.task))}` : head
}

/** Wait until `owner` has a notice to hand back, or no subagent of its is worth waiting
 * for: none is active, or those that are have long gone quiet. True when there is a notice. */
async function waitForNotices(owner: string, manager: ReturnType<typeof runManager>, notices: Notifier): Promise<boolean> {
  while (!notices.hasPending(owner)) {
    const remaining = manager.patienceMs(owner)
    if (remaining === 0) return false
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      notices.whenPending(),
      manager.whenChanged(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining)
      }),
    ])
    clearTimeout(timer)
  }
  return true
}

/** A name used twice in this call or already taken in the session, if any. */
function duplicateName(requests: LaunchRequest[], runs: Run[]): string | undefined {
  const taken = new Set(runs.flatMap((run) => (run.name ? [run.name] : [])))
  for (const request of requests) {
    if (!request.name) continue
    if (taken.has(request.name)) return request.name
    taken.add(request.name)
  }
  return undefined
}

export default function subagentExtension(pi: ExtensionAPI) {
  // Claude's mcp__<server> tool patterns translate against the parent's MCP roster,
  // published by the mcp extension on the shared bus. Optional-chained so a minimal
  // test stub without an event bus can still register the extension.
  pi.events?.on(MCP_TOOLS_CHANNEL, (data) => {
    if (isMcpToolAliases(data)) setKnownMcpAliases(data)
  })

  // A subagent never starts subagents (no recursion), so in a child nothing below the
  // agent runner exists: no tools, no roster in its prompt, no commands.
  const isChild = process.env.PI_CODE_SUBAGENT === '1'

  // Claude's experimental `type: "agent"` hooks and `context: fork` skills run a
  // synchronous child through the agent-run seam; that path stays print-mode (run.ts).
  let hookCwd = process.cwd()
  let hookModels: ReadonlyArray<{ id: string }> = []
  let hookAgentScope: AgentScope = 'user'
  let hookApproved = false
  let hookSkillRoots: string[] = []

  const registerAgentRunner = (ctx: ExtensionContext): void => {
    hookCwd = ctx.cwd
    hookApproved = isProjectApprovedSilently(ctx)
    hookAgentScope = hookApproved ? 'both' : 'user'
    hookSkillRoots = skillDirs(ctx.cwd, os.homedir(), hookApproved)
    try {
      hookModels = ctx.modelRegistry?.getAvailable?.() ?? []
    } catch {
      hookModels = []
    }
    setAgentRunner(async (request) => {
      if (process.env.PI_CODE_SUBAGENT) throw new Error('agent hooks do not run inside a subagent')
      const named = request.agent ? discoverAgents(hookCwd, hookAgentScope).agents.find((a) => a.name === request.agent) : undefined
      const agent = named ?? (request.fullTools ? forkAgent(request) : buildHookAgent(request))
      const result = await runSingleAgent({
        defaultCwd: hookCwd,
        agents: [agent],
        agentName: agent.name,
        task: request.prompt,
        signal: request.signal,
        availableModels: hookModels,
        skillRoots: hookSkillRoots,
        projectApproved: hookApproved,
      })
      return getFinalOutput(result.messages)
    })
  }

  if (isChild) {
    pi.on('session_start', (_event, ctx) => registerAgentRunner(ctx))
    return
  }

  const manager = runManager()
  const notices = notifier()
  // A run outlives the session that started it only until the next session_start (D-10),
  // but a notice can be in flight across the switch; the mailbox hands it to whichever
  // instance is current, and the owner check below drops it if that is another session.
  const results = sessionMailbox('subagent-results')

  let currentSessionId: string | undefined
  let sessionRoot: string | undefined
  let nonInteractive = false
  // Between agent_start and agent_settled the orchestrator is mid-turn: a subagent's
  // question waits in the notifier until it settles (see Notifier.release).
  let parentBusy = false
  let widgetOff: (() => void) | undefined
  let recordOff: (() => void) | undefined
  /** Show every run in the widget, or only the first few; false when none are folded away. */
  let toggleWidget: (() => boolean) | undefined

  manager.setDeps({
    startHooks: runSubagentStartHooks,
    notify: (notice) => notices.push(notice),
    phase: (event) => {
      try {
        pi.events.emit(SUBAGENT_CHANNEL, {
          phase: event.phase,
          agentType: event.agentType,
          agentId: event.agentId,
          ...(event.lastAssistantMessage === undefined ? {} : { lastAssistantMessage: event.lastAssistantMessage }),
          ...(event.transcriptPath === undefined ? {} : { transcriptPath: event.transcriptPath }),
        })
      } catch {
        // this instance's session is gone; the next one re-registers
      }
    },
  })
  notices.setDeps({
    deliver: (owner, text, options) => {
      results.deliver((current, startsTurn) => {
        if (owner !== currentSessionId) return
        const message = { customType: 'subagent-notification', content: text, display: true }
        if (!options.wake) {
          current.sendMessage(message, { deliverAs: 'nextTurn' })
          return
        }
        // A non-interactive parent ends its run at agent_end; a follow-up keeps it going.
        const followUp = options.followUp || nonInteractive
        current.sendMessage(message, { triggerTurn: startsTurn, ...(followUp ? { deliverAs: 'followUp' as const } : {}) })
      })
    },
    others: (owner, reported) => othersText(manager.list(owner).filter((run) => !reported.has(run.id))),
    resumable: (run) => manager.resumable(run),
    // A print or json parent gets every notice as a follow-up at agent_end already.
    hold: (owner) => owner === currentSessionId && parentBusy && !nonInteractive,
    stillWaiting: (notice) => notice.kind === 'segment' && visibleState(notice.run.state) === 'idle' && notice.run.last === notice.result,
  })

  // Claude holds idle_prompt while a background agent is still working.
  setBackgroundAgentCounter(() => manager.activeCount())

  // Discovery parses every agent file; the roster below runs every turn, so it reuses
  // one discovery per (cwd, scope), dropped on session_start.
  let rosterCache: { key: string; agents: AgentConfig[] } | null = null

  const ownRuns = (): Run[] => (currentSessionId ? manager.list(currentSessionId) : [])

  const showWidget = (ctx: ExtensionContext): void => {
    if (ctx.mode !== 'tui') return
    let timer: NodeJS.Timeout | undefined
    let tick: NodeJS.Timeout | undefined
    // A click on the widget or the shortcut lists every run, another goes back to the first few.
    let expanded = false
    const toggle = (): boolean => {
      if (ownRuns().length <= WIDGET_MAX_RUNS) return false
      expanded = !expanded
      render()
      return true
    }
    toggleWidget = toggle
    const render = (): void => {
      clearTimeout(timer)
      timer = undefined
      clearTimeout(tick)
      const runs = ownRuns()
      const active = runs.filter((run) => ['running', 'queued', 'idle', 'interrupted', 'stopping'].includes(visibleState(run.state)))
      // Start collapsed again once nothing is folded away, or the widget goes.
      if (active.length === 0 || runs.length <= WIDGET_MAX_RUNS) expanded = false
      try {
        if (active.length === 0) {
          setOrderedWidget(ctx.ui, 'subagents', undefined)
          return
        }
        setOrderedWidget(ctx.ui, 'subagents', (tui) => subagentWidget(tui, (view) => widgetLines(runs, WIDGET_MAX_RUNS, { ...view, expanded, shortcut: WIDGET_SHORTCUT }), toggle, WIDGET_MAX_RUNS))
        if (active.some((run) => run.segment)) tick = setTimeout(render, WIDGET_TICK_MS)
      } catch {
        // the session was replaced between the change and this refresh
      }
    }
    const off = manager.onChange(() => {
      if (timer === undefined) timer = setTimeout(render, WIDGET_THROTTLE_MS)
    })
    widgetOff = () => {
      off()
      if (toggleWidget === toggle) toggleWidget = undefined
      if (timer !== undefined) clearTimeout(timer)
      clearTimeout(tick)
      try {
        setOrderedWidget(ctx.ui, 'subagents', undefined)
      } catch {
        // the session was replaced, and its widgets with it
      }
    }
    render()
  }

  /** Signature of each run's latest entry in the session, by run id. */
  let recorded = new Map<string, string>()

  /** Write a run to the session, where session_start finds it after a restart. */
  const record = (run: Run): void => {
    if (!sessionRoot) return // a --no-session parent cannot be resumed
    try {
      pi.appendEntry(RUN_ENTRY_TYPE, runEntry(run, !recorded.has(run.id)))
      recorded.set(run.id, runSignature(run))
    } catch {
      // This instance's session is gone, or the disk refused: the subagent works on.
    }
  }

  const recordChanges = (): void => {
    for (const run of ownRuns()) if (recorded.get(run.id) !== runSignature(run)) record(run)
  }

  /** Bring back the subagents this session had when it was left, and record them from here
   * on. After /reload they never left memory, and only what the reload missed is written. */
  const restoreRuns = (reason: string | undefined, ctx: ExtensionContext): void => {
    recorded = new Map()
    if (!sessionRoot || !currentSessionId) return
    const root = sessionRoot
    const runs = replayRunEntries(ctx.sessionManager.getEntries?.() ?? [], currentSessionId).map((entry) => restoreRun(entry, root))
    for (const run of runs) recorded.set(run.id, runSignature(run))
    manager.adopt(reason === 'reload' ? runs.filter((run) => !manager.runs.has(run.id)) : runs)
    recordChanges()
    recordOff = manager.onChange(recordChanges)
  }

  /** The session is being left: what each subagent is doing now is what coming back must
   * show, so this comes before anything stops them. */
  const recordLeaving = (): void => {
    for (const run of ownRuns()) if (needsSnapshot(run) || recorded.get(run.id) !== runSignature(run)) record(run)
  }

  pi.on('session_start', (event, ctx) => {
    rosterCache = null
    registerAgentRunner(ctx)
    currentSessionId = ctx.sessionManager.getSessionId()
    sessionRoot = subagentSessionRoot(ctx.sessionManager.getSessionFile(), currentSessionId)
    nonInteractive = ctx.mode === 'print' || ctx.mode === 'json'
    parentBusy = false
    results.attach(pi, sessionHasTurns(ctx))
    manager.setOwner(currentSessionId)
    restoreRuns(event.reason, ctx)
    showWidget(ctx)
    void pruneSubagentSessions(ctx.sessionManager.getSessionDir(), retentionDays(), { keep: sessionRoot }).catch(() => {})
  })

  pi.on('agent_start', () => {
    results.markPrompted(pi)
    parentBusy = true
  })

  // Fully idle: no retry, compaction or queued message follows. Held questions go out
  // now as one message, which starts a turn of its own (pi defers it past this event).
  // After an abort they wait for the user's next prompt instead of starting one.
  pi.on('agent_settled', (event) => {
    parentBusy = false
    if (currentSessionId) notices.release(currentSessionId, { wake: !event.aborted })
  })

  // A print or json parent exits once its turn ends, which would lose every background
  // result. It waits here for its subagents for as long as they keep working, and
  // hands each batch of notices back as a follow-up, which keeps the run going.
  pi.on('agent_end', async (_event, ctx) => {
    if (ctx.mode !== 'print' && ctx.mode !== 'json') return
    const owner = currentSessionId
    if (!owner) return
    if (await waitForNotices(owner, manager, notices)) notices.flush({ followUp: true })
  })

  pi.on('session_shutdown', (event) => {
    results.detach(pi)
    widgetOff?.()
    widgetOff = undefined
    recordOff?.()
    recordOff = undefined
    // reload re-evaluates the extension and keeps the runs (they live in a shared slot).
    if (event.reason === 'reload') return
    recordLeaving()
    // D-10: leaving a session stops its subagents; quitting signals every child at once.
    if (event.reason === 'quit') manager.killAll()
    else if (currentSessionId) manager.stopOwner(currentSessionId)
  })

  // Claude surfaces each agent's description so the model can pick one autonomously.
  pi.on('before_agent_start', (event, ctx) => {
    const scope: AgentScope = isProjectApprovedSilently(ctx) ? 'both' : 'user'
    const key = `${scope}\n${ctx.cwd}`
    if (rosterCache?.key !== key) rosterCache = { key, agents: discoverAgents(ctx.cwd, scope).agents }
    const { agents } = rosterCache
    const about = [waitingText(ownRuns()), restoredText(ownRuns())].filter(Boolean)
    if (agents.length === 0 && about.length === 0) return
    const line = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200)
    const roster = agents.map((agent) => `- ${agent.name} (${agent.source}): ${line(agent.description)}`).join('\n')
    const intro = agents.length > 0 ? [`${DELEGATION_INTRO}\n\n${ROUTING_GUIDE}\n\nAvailable agents:\n${roster}`] : []
    const text = [...intro, ...about].join('\n\n')
    if (addPromptSection(event, 'subagents', text)) return
    return { systemPrompt: `${event.systemPrompt}\n\n## Subagents\n\n${text}` }
  })

  const statusReply = async (status: boolean | string): Promise<ReturnType<typeof reply>> => {
    const runs = ownRuns()
    if (status === true || status === 'true' || status === '') return reply(statusListText(runs, Date.now()), runs)
    if (status === false) return reply('Pass status: true to list subagents, or a subagent id or name for its detail.')
    const run = currentSessionId ? manager.find(status, currentSessionId) : undefined
    if (!run) return reply(unknownRunText(status, runs), runs)
    return reply(statusDetailText(run, Date.now(), await manager.contextPercent(run)), [run])
  }

  const cancelReply = async (ref: string, userInitiated: boolean): Promise<ReturnType<typeof reply>> => {
    const runs = ownRuns()
    if (ref === 'all') {
      const stoppable = runs.filter((run) => !['stopped', 'crashed'].includes(run.state))
      await Promise.all(stoppable.map((run) => manager.stop(run, 'stop', { userInitiated })))
      return reply(stoppable.length > 0 ? `Stopped ${stoppable.length} subagent${stoppable.length === 1 ? '' : 's'}: ${stoppable.map((run) => run.id).join(', ')}.` : 'No subagents to stop.', stoppable)
    }
    const run = currentSessionId ? manager.find(ref, currentSessionId) : undefined
    if (!run) return reply(unknownRunText(ref, runs), runs)
    const outcome = await manager.stop(run, 'stop', { userInitiated })
    return reply(outcome === 'stopped' ? `Stopped ${run.id}. It keeps its history: subagent_message resumes it.` : `${run.id} was not running.`, [run])
  }

  const launchContext = (ctx: ExtensionContext, agents: AgentConfig[], owner: string): LaunchContext => {
    const projectApproved = isProjectApprovedSilently(ctx)
    return {
      agents,
      defaultCwd: ctx.cwd,
      skillRoots: skillDirs(ctx.cwd, os.homedir(), projectApproved),
      availableModels: ctx.modelRegistry?.getAvailable?.() ?? [],
      projectApproved,
      ownerSessionId: owner,
      sessionRoot,
    }
  }

  const goneAgentText = (run: Run): string => `agent "${run.agent}" no longer exists${run.session.file ? `; its history is in ${run.session.file}` : ''}`

  /** Resolve a restored run's agent again, through the same gate and the same steps as a
   * launch, so it starts as the agent is defined and trusted now. Returns why it cannot. */
  const prepareRestored = async (run: Run, ctx: ExtensionContext): Promise<string | undefined> => {
    // A project agent may have been started by an explicit agentScope; the gate decides.
    const discovery = discoverAgents(ctx.cwd, run.agentSource === 'project' || isProjectApprovedSilently(ctx) ? 'both' : 'user')
    if (!discovery.agents.some((agent) => agent.name === run.agent)) return goneAgentText(run)
    const refusal = await checkProjectAgentGate([run.agent], undefined, discovery.agents, ctx, discovery.projectAgentsDir)
    if (refusal) return refusal
    const spec = await prepareLaunch({ agent: run.agent, task: run.task, name: run.name, cwd: run.cwd }, launchContext(ctx, discovery.agents, run.ownerSessionId), run)
    if ('error' in spec) return spec.error
    if (manager.runs.get(run.id) !== run) {
      // The session was left meanwhile, and the run with it.
      spec.cleanup?.()
      return 'its session was left'
    }
    if (spec.worktreeRecreated) run.worktreeRecreated = true
    manager.prepare(run, spec)
    return undefined
  }

  /** One preparation per run, shared by messages that arrive together. */
  const preparing = new WeakMap<Run, Promise<string | undefined>>()

  const prepareOnce = (run: Run, ctx: ExtensionContext): Promise<string | undefined> => {
    const existing = preparing.get(run)
    if (existing !== undefined) return existing
    const started = prepareRestored(run, ctx).finally(() => preparing.delete(run))
    preparing.set(run, started)
    return started
  }

  const send = async (ref: string, message: string, delivery: RunDelivery, ctx: ExtensionContext): Promise<ReturnType<typeof reply>> => {
    if (!currentSessionId) return reply('No session is active.')
    const run = manager.find(ref, currentSessionId)
    const unread = run?.restored ? run.unread : undefined
    if (run?.unprepared && manager.resumable(run)) {
      const problem = await prepareOnce(run, ctx)
      if (problem) return reply(`${run.id} cannot be resumed: ${problem}`, [run])
    }
    const result = await manager.send(ref, message, delivery, currentSessionId)
    const note = result.ok && unread ? ` Note: ${unreadText(unread)}.` : ''
    return reply(sendText(ref, result, ownRuns()) + note, result.run ? [result.run] : [])
  }

  /** The calls that start nothing: status, cancel, and the removed or deprecated shapes. */
  const otherReply = async (params: SubagentParamsStatic, ctx: ExtensionContext): Promise<ReturnType<typeof reply> | undefined> => {
    if (params.status !== undefined) return statusReply(params.status)
    if (params.cancel) return cancelReply(params.cancel, false)
    if (params.chain !== undefined) return reply('chain was removed: start one subagent, wait for its notification, then start the next with what it reported.')
    if (params.resume === undefined) return undefined
    if (!params.task) return reply('Pass task with resume, or use subagent_message({to, message}).')
    return send(params.resume, params.task, 'auto', ctx)
  }

  const launch = async (requests: LaunchRequest[], params: SubagentParamsStatic, ctx: ExtensionContext, owner: string): Promise<ReturnType<typeof reply>> => {
    // Claude merges project agents into the default roster once the project is trusted.
    const agentScope: AgentScope = params.agentScope ?? (isProjectApprovedSilently(ctx) ? 'both' : 'user')
    const discovery = discoverAgents(ctx.cwd, agentScope)
    const agentNames = requests.map((request) => request.agent)
    const refusal = await checkProjectAgentGate(agentNames, params.confirmProjectAgents, discovery.agents, ctx, discovery.projectAgentsDir)
    if (refusal) return reply(refusal)

    // Built after the gate so an approval just granted there counts.
    const context = launchContext(ctx, discovery.agents, owner)
    const lines: string[] = []
    const started: Run[] = []
    for (const request of requests) {
      const spec = await prepareLaunch(request, context)
      if ('error' in spec) {
        lines.push(requests.length > 1 ? `[${request.agent}] not started: ${spec.error}` : spec.error)
        continue
      }
      const run = manager.launch(spec)
      started.push(run)
      lines.push(launchedText(run, manager.config.maxLive))
    }
    return reply(lines.join('\n'), started)
  }

  pi.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description: [
      'Delegate a task to a specialized agent that works on it separately and reports back. Use it when something in the code has to be found or understood (Explore), when something has to be thought through before acting (Plan), when there is concrete work to complete, such as changing code, running tests, tracking down a failure or deploying (general-purpose), and to run pieces of work that do not depend on each other in parallel.',
      'Start one with {agent, task} (optionally name), several independent ones in one call with tasks: [...]. The subagent has not seen this conversation: the task must say what to do, what you already know, and what to report.',
      'Subagents run in the background: the call returns at once with each id, and a notification brings the result each time a subagent finishes a turn. Meanwhile do other work, not the work you gave it, or end your turn: the notification resumes you. Do not poll status or guess results.',
      "Send answers, corrections and follow-ups on a subagent's own work to it with subagent_message (it keeps its full history); start a new subagent for unrelated work.",
      'status: true lists them, status: "<id or name>" shows one; cancel: "<id or name>" or "all" stops them.',
      'To run steps in sequence, start the next subagent after the previous one reports.',
      'Agents come from ~/.claude/agents and ~/.pi/agent/agents, plus project .claude/agents and .pi/agents once the project is trusted.',
    ].join(' '),
    promptSnippet: 'Delegate a task to a specialized agent (Explore, Plan, general-purpose, ...) that works on it separately and reports back',
    promptGuidelines: SUBAGENT_GUIDELINES,
    parameters: SubagentParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (process.env.PI_CODE_SUBAGENT) return reply('Nested subagent runs are not allowed: this session is already a subagent.')
      const other = await otherReply(params, ctx)
      if (other) return other
      const requests = launchRequests(params)
      if (typeof requests === 'string') return reply(requests)
      const owner = currentSessionId
      if (!owner) return reply('No session is active.')
      const duplicate = duplicateName(requests, manager.list(owner))
      if (duplicate) return reply(`A subagent named "${duplicate}" already exists in this session; pick another name.`)
      return launch(requests, params, ctx, owner)
    },

    renderCall(args, theme) {
      return new Text(theme.fg('toolTitle', theme.bold('subagent ')) + callSummary(args, theme), 0, 0)
    },

    renderResult(result) {
      const text = result.content[0]
      return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
    },
  })

  pi.registerTool({
    name: 'subagent_message',
    label: 'Subagent message',
    description: [
      'Send a message to a subagent you started (by id or name): an answer to its question, a correction, or follow-up work that builds on what it already did. Unrelated work belongs to a new subagent.',
      'A running subagent reads it before its next model call; an idle one starts working on it; one whose process was closed is restored with its full history.',
      'delivery: "follow_up" waits until its current work is done; "interrupt" aborts its current step first.',
      'The reply arrives as a notification when it finishes the turn; do not poll.',
    ].join(' '),
    promptSnippet: 'Answer, correct or give follow-up work to a subagent you started',
    parameters: SubagentMessageParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return send(params.to, params.message, params.delivery ?? 'auto', ctx)
    },

    renderCall(args, theme) {
      const delivery = args.delivery && args.delivery !== 'auto' ? theme.fg('muted', ` [${args.delivery}]`) : ''
      return new Text(`${theme.fg('toolTitle', theme.bold('message '))}${theme.fg('accent', args.to)}${delivery}\n  ${theme.fg('dim', preview(args.message))}`, 0, 0)
    },

    renderResult(result) {
      const text = result.content[0]
      return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
    },
  })

  pi.registerShortcut(WIDGET_SHORTCUT, {
    description: 'Show every subagent in the subagents widget, or only the first few',
    handler: () => {
      toggleWidget?.()
    },
  })

  // Claude's /tasks: subagents and background shells at a glance, plus send and stop.
  pi.registerCommand('tasks', {
    description: 'Background subagents and shells: /tasks, /tasks send <id|name> <message>, /tasks stop <id|name|all>',
    handler: async (args, ctx) => {
      const [verb, ref, ...rest] = args.trim().split(/\s+/)
      if (verb === 'send') {
        if (!ref || rest.length === 0) {
          ctx.ui.notify('Usage: /tasks send <id|name> <message>', 'warning')
          return
        }
        const result = await send(ref, rest.join(' '), 'auto', ctx)
        ctx.ui.notify(result.content[0].text, 'info')
        return
      }
      if (verb === 'stop') {
        if (!ref) {
          ctx.ui.notify('Usage: /tasks stop <id|name|all>', 'warning')
          return
        }
        const result = await cancelReply(ref, true)
        ctx.ui.notify(result.content[0].text, 'info')
        return
      }
      const shells = shellsStatusText(allShells())
      const runs = statusListText(ownRuns(), Date.now())
      ctx.ui.notify(shells ? `${runs}\n\nBackground shells:\n${shells}` : runs, 'info')
    },
  })

  // Claude's /agents: the discovered roster with sources and paths.
  pi.registerCommand('agents', {
    description: 'List discovered subagents and where they come from',
    handler: async (_args, ctx) => /* NOSONAR typescript:S7503 - pi types a command handler as returning Promise<void> */ {
      const { agents } = discoverAgents(ctx.cwd, isProjectApprovedSilently(ctx) ? 'both' : 'user')
      ctx.ui.notify(agentsListText(agents), 'info')
    },
  })
}
