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
import { hasHumanUI } from '../internal/human-ui.ts'
import { isProjectApproved } from '../internal/project-approval.ts'
import { type AgentConfig, resolveModelAlias } from './agents.ts'
import { agentHooksEnv, agentMemoryPromptSection, childPromptBody, rpcBaseArgs, unresolvedToolsError, withMemoryTools } from './child.ts'
import { getPiInvocation, removeTmpPrompt, writePromptToTempFile } from './run.ts'
import { type LaunchSpec, newRunId } from './run-manager.ts'
import { type AgentWorktree, cleanupAgentWorktree, createAgentWorktree } from './worktree.ts'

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
}

export interface LaunchRequest {
  agent: string
  task: string
  name?: string
  cwd?: string
}

/** Build a run's spawn spec, or say why it cannot start. Creates the temp prompt file
 * and the worktree the run owns; its cleanup removes both. */
export async function prepareLaunch(request: LaunchRequest, context: LaunchContext): Promise<LaunchSpec | { error: string }> {
  const agent = context.agents.find((a) => a.name === request.agent)
  if (!agent) {
    const available = context.agents.map((a) => `"${a.name}"`).join(', ') || 'none'
    return { error: `Unknown agent: "${request.agent}". Available agents: ${available}.` }
  }
  const toolsError = unresolvedToolsError(agent)
  if (toolsError) return { error: toolsError }
  const runCwd = request.cwd ? path.resolve(context.defaultCwd, request.cwd) : context.defaultCwd
  if (!fs.existsSync(runCwd)) return { error: `Working directory does not exist: ${runCwd}` }

  // Project/local memory is anchored at the session project (defaultCwd), which is the
  // one projectApproved gated, never the model-supplied cwd.
  const memorySection = agentMemoryPromptSection(agent, context.defaultCwd, context.projectApproved)
  const invocationAgent: AgentConfig = memorySection ? { ...agent, tools: withMemoryTools(agent.tools) } : agent
  const args = rpcBaseArgs(invocationAgent, resolveModelAlias(agent.modelAlias, context.availableModels), context.projectApproved)
  // Claude's subagents see the parent's --settings and --setting-sources.
  args.push(...cliSettings().forwardArgs)

  const promptBody = childPromptBody(agent, context.skillRoots, memorySection)
  let tmpPrompt: { dir: string; filePath: string } | undefined
  if (promptBody.trim()) {
    tmpPrompt = await writePromptToTempFile(agent.name, promptBody)
    // Claude: the agent body replaces the default system prompt.
    args.push('--system-prompt', tmpPrompt.filePath)
  }

  let worktree: AgentWorktree | undefined
  if (agent.isolation === 'worktree') {
    const created = await createAgentWorktree(runCwd, agent.name)
    if ('error' in created) {
      removeTmpPrompt(tmpPrompt)
      return { error: `isolation: worktree could not be created for ${agent.name}: ${created.error}` }
    }
    worktree = created
  }

  let sessionDir = context.sessionRoot
  let tmpSessionDir: string | undefined
  if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true })
  else {
    tmpSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-code-subagents-'))
    sessionDir = tmpSessionDir
  }

  const id = newRunId()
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
    cleanup,
  }
}
