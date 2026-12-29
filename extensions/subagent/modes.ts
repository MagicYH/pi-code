/**
 * Getting a subagent ready to start: the project-agent gate every request passes first,
 * and the spawn spec a run is launched with (its CLI args, prompt file, worktree, hook
 * environment). Every run is asynchronous; the run manager takes it from here.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { cliSettings } from '../internal/cli-settings.ts'
import { FORK_ENV } from '../internal/fork-child.ts'
import { hasHumanUI } from '../internal/human-ui.ts'
import { isProjectApproved } from '../internal/project-approval.ts'
import { checkoutRoot } from '../internal/project-root.ts'
import { type AgentConfig, resolveModelAlias } from './agents.ts'
import { agentHooksEnv, agentMemoryPromptSection, childPromptBody, forkArgs, rpcBaseArgs, unresolvedToolsError, withMemoryTools } from './child.ts'
import { cloneSession, isForkAgent } from './fork.ts'
import { getPiInvocation, removeTmpPrompt, writePromptToTempFile } from './run.ts'
import { freshSessionId } from './run-log.ts'
import { type LaunchSpec, newRunId } from './run-manager.ts'
import type { Run } from './run-types.ts'
import { type AgentWorktree, cleanupAgentWorktree, createAgentWorktree, restoreAgentWorktree } from './worktree.ts'

/**
 * Decide how to gate project-scoped agents, whose system prompt and tools are
 * repo-controlled. Untrusted projects require interactive confirmation, and are
 * refused when headless; trusted projects run unless confirmProjectAgents asks
 * for a prompt anyway.
 */
export function projectAgentGate(projectAgentCount: number, trusted: boolean, hasUI: boolean, confirmProjectAgents: boolean): 'allow' | 'confirm' | 'refuse' {
  if (projectAgentCount === 0) return 'allow'
  if (trusted && !confirmProjectAgents) return 'allow'
  if (hasUI) return 'confirm'
  return trusted ? 'allow' : 'refuse'
}

/** The refusal to return, or null when every requested agent may run. */
export async function checkProjectAgentGate(agentNames: ReadonlyArray<string>, confirmProjectAgents: boolean | undefined, agents: AgentConfig[], ctx: ExtensionContext, projectAgentsDir: string | null): Promise<string | null> {
  const requestedProjectAgents = [...new Set(agentNames)].map((name) => agents.find((a) => a.name === name)).filter((a): a is AgentConfig => a?.source === 'project')

  // No project agents means nothing repo-controlled to gate; skip the approval check so a
  // user-scope run never prompts or persists a trust decision it does not need.
  if (requestedProjectAgents.length === 0) return null

  // isProjectTrusted alone is true for a repo pi never asked about; see project-approval.
  const approved = await isProjectApproved(ctx)
  const gate = projectAgentGate(requestedProjectAgents.length, approved, hasHumanUI(ctx), confirmProjectAgents ?? true)
  // Agent names come from repo-controlled frontmatter; a newline in one would otherwise
  // let it write its own "Source:" line into the prompt body.
  const names = requestedProjectAgents.map((a) => a.name.replace(/\s+/g, ' ').trim()).join(', ')
  if (gate === 'refuse') return `Project-local agents (${names}) require a trusted project; refusing in non-interactive mode.`
  if (gate === 'confirm') {
    // Each agent knows where it was loaded from; projectAgentsDir only ever held .pi/agents.
    const dirs = [...new Set(requestedProjectAgents.map((a) => path.dirname(a.filePath)))]
    const dir = dirs.join(', ') || projectAgentsDir || '(unknown)'
    const ok = await ctx.ui.confirm('Run project-local agents?', `Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`)
    if (!ok) return 'Canceled: project-local agents not approved.'
  }
  return null
}

/** Everything about the calling session a launch needs. */
export interface LaunchContext {
  agents: AgentConfig[]
  defaultCwd: string
  skillRoots: string[]
  availableModels: ReadonlyArray<{ id: string }>
  projectApproved: boolean
  ownerSessionId: string
  /** Where this session's subagent sessions live; undefined for a --no-session parent,
   * whose runs each get a temp dir removed with the run. */
  sessionRoot: string | undefined
  /** What a fork is copied from, the tool call that asks for it, and the active tools. */
  forkFrom?: { session: ExtensionContext['sessionManager']; toolCallId: string; tools?: string[] }
}

export interface LaunchRequest {
  agent: string
  task: string
  name?: string
  cwd?: string
}

/** The directory a run's session goes in: the given one, or a temp one to remove with the run. */
function sessionDirFor(root: string | undefined): { sessionDir: string; tmpSessionDir?: string } {
  if (root) {
    fs.mkdirSync(root, { recursive: true })
    return { sessionDir: root }
  }
  const tmpSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-code-subagents-'))
  return { sessionDir: tmpSessionDir, tmpSessionDir }
}

/** Whether a path is inside the project a session works in: its checkout, else its cwd. */
function insideProject(target: string, sessionCwd: string): boolean {
  const real = (value: string): string => {
    try {
      return fs.realpathSync(value)
    } catch {
      return path.resolve(value)
    }
  }
  const relative = path.relative(real(checkoutRoot(sessionCwd)), real(target))
  return relative === '' || !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

/** The worktree a run works in: the one it had, a new one its agent asks for, or none. */
async function launchWorktree(agent: AgentConfig, runCwd: string, restored: Run | undefined, inside: boolean): Promise<{ worktree?: AgentWorktree; recreated?: boolean } | { error: string }> {
  if (restored) {
    // It stays where it was, whatever its agent's definition says now: its history does.
    const worktree = restored.worktree
    if (!worktree) return {}
    // Creating a worktree runs the repository's hooks, and the path comes from a record.
    if (!inside && !fs.existsSync(worktree.dir)) return { error: `its worktree is gone, and its repository ${runCwd} is outside this project` }
    const back = await restoreAgentWorktree(runCwd, worktree)
    if ('error' in back) return { error: `its worktree ${worktree.dir} (branch ${worktree.branch}) could not be restored: ${back.error}` }
    return { worktree, recreated: back.recreated }
  }
  if (agent.isolation !== 'worktree') return {}
  const created = await createAgentWorktree(runCwd, agent.name)
  if ('error' in created) return { error: `isolation: worktree could not be created for ${agent.name}: ${created.error}` }
  return { worktree: created }
}

type PreparedLaunch = (LaunchSpec & { worktreeRecreated?: boolean }) | { error: string }

/** A fork's spawn spec: a copy of the calling conversation, opened with the parent's own
 * configuration. A restored one has its copy already. */
function prepareFork(request: LaunchRequest, context: LaunchContext, runCwd: string, inside: boolean, restored: Run | undefined): PreparedLaunch {
  if (!restored && runCwd !== path.resolve(context.defaultCwd)) return { error: `A fork works in this session's directory (${context.defaultCwd}); start it without cwd, or use another agent.` }
  if (!restored && !context.forkFrom) return { error: 'There is no conversation to fork.' }
  const { sessionDir, tmpSessionDir } = sessionDirFor(restored?.session.dir ?? context.sessionRoot)
  const cleanup = (): void => {
    if (tmpSessionDir) fs.rmSync(tmpSessionDir, { recursive: true, force: true })
  }
  const id = restored?.id ?? newRunId()
  let forked: LaunchSpec['forked']
  if (!restored && context.forkFrom) {
    const { session, toolCallId, tools } = context.forkFrom
    const sessionId = freshSessionId(id)
    const copy = cloneSession(session, { dir: sessionDir, cwd: runCwd, sessionId, runId: id, toolCallId, tools })
    if ('error' in copy) {
      cleanup()
      return { error: `Could not fork: ${copy.error}` }
    }
    forked = { sessionId, ...copy }
  }
  const invocation = getPiInvocation([...forkArgs(context.projectApproved && inside), ...cliSettings().forwardArgs])
  return {
    id,
    agent: request.agent,
    agentSource: 'builtin',
    task: request.task,
    name: request.name,
    ownerSessionId: context.ownerSessionId,
    cwd: runCwd,
    spawn: { command: invocation.command, baseArgs: invocation.args, cwd: runCwd, env: { [FORK_ENV]: '1' } },
    sessionDir,
    forked,
    cleanup,
  }
}

/** Build a run's spawn spec, or say why it cannot start. Creates the temp prompt file
 * and the worktree the run owns; its cleanup removes both. With `restored`, a run brought
 * back from the session's record, it keeps that run's id, session directory and worktree
 * and takes everything else from the agent as it is defined now. */
export async function prepareLaunch(request: LaunchRequest, context: LaunchContext, restored?: Run): Promise<PreparedLaunch> {
  const agent = context.agents.find((a) => a.name === request.agent)
  if (!agent) {
    const available = context.agents.map((a) => `"${a.name}"`).join(', ') || 'none'
    return { error: `Unknown agent: "${request.agent}". Available agents: ${available}.` }
  }
  const toolsError = unresolvedToolsError(agent)
  if (toolsError) return { error: toolsError }
  const runCwd = request.cwd ? path.resolve(context.defaultCwd, request.cwd) : context.defaultCwd
  if (!fs.existsSync(runCwd)) return { error: `Working directory does not exist: ${runCwd}` }

  // The model chose a new run's cwd in this session; a restored run's comes from a record,
  // so this project's approval does not extend to a directory outside it.
  const inside = restored === undefined || insideProject(runCwd, context.defaultCwd)
  if (isForkAgent(agent)) return prepareFork(request, context, runCwd, inside, restored)

  // Project/local memory is anchored at the session project (defaultCwd), which is the
  // one projectApproved gated, never the model-supplied cwd.
  const memorySection = agentMemoryPromptSection(agent, context.defaultCwd, context.projectApproved)
  const invocationAgent: AgentConfig = memorySection ? { ...agent, tools: withMemoryTools(agent.tools) } : agent
  const args = rpcBaseArgs(invocationAgent, resolveModelAlias(agent.modelAlias, context.availableModels), context.projectApproved && inside)
  // Claude's subagents see the parent's --settings and --setting-sources.
  args.push(...cliSettings().forwardArgs)

  const promptBody = childPromptBody(agent, context.skillRoots, memorySection)
  let tmpPrompt: { dir: string; filePath: string } | undefined
  if (promptBody.trim()) {
    tmpPrompt = await writePromptToTempFile(agent.name, promptBody)
    // Claude: the agent body replaces the default system prompt.
    args.push('--system-prompt', tmpPrompt.filePath)
  }

  const tree = await launchWorktree(agent, runCwd, restored, inside)
  if ('error' in tree) {
    removeTmpPrompt(tmpPrompt)
    return tree
  }
  const worktree = tree.worktree

  const { sessionDir, tmpSessionDir } = sessionDirFor(restored?.session.dir ?? context.sessionRoot)

  const id = restored?.id ?? newRunId()
  const invocation = getPiInvocation(args)
  const cleanup = (): void => {
    removeTmpPrompt(tmpPrompt)
    if (tmpSessionDir) fs.rmSync(tmpSessionDir, { recursive: true, force: true })
    // Only a pristine worktree is removed; one holding the agent's changes stays.
    if (worktree) void cleanupAgentWorktree(runCwd, worktree).catch(() => {})
  }
  return {
    id,
    agent: agent.name,
    agentSource: agent.source,
    task: request.task,
    name: request.name,
    ownerSessionId: context.ownerSessionId,
    cwd: runCwd,
    spawn: {
      command: invocation.command,
      baseArgs: invocation.args,
      cwd: worktree?.dir ?? runCwd,
      env: agentHooksEnv(agent, id),
      promptBody: tmpPrompt ? promptBody : undefined,
      maxTurns: agent.maxTurns,
    },
    sessionDir,
    worktree,
    worktreeRecreated: tree.recreated,
    cleanup,
  }
}
