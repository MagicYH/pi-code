/**
 * The schemas of the subagent and subagent_message tools and the result types derived
 * from them (docs/wiki/subagents/messaging-design.md §13).
 */

import { type Static, Type } from 'typebox'

import { stringEnum } from '../internal/string-enum.ts'

/** Most runs one call may start. More than the slot limit is fine: the rest queue. */
export const MAX_TASKS_PER_CALL = 8

export const TaskItem = Type.Object({
  agent: Type.String({ description: 'Name of the agent to invoke' }),
  task: Type.String({ description: 'Task to delegate to the agent' }),
  name: Type.Optional(Type.String({ description: 'A short name to address this subagent by later (unique in this session)' })),
  cwd: Type.Optional(Type.String({ description: 'Working directory for the agent process' })),
})

const AgentScopeSchema = stringEnum(['user', 'project', 'both'] as const, {
  description: 'Which agent directories to use. Omitted, an approved project resolves to "both" and an unapproved one to "user"; "both" includes project-local agents.',
})

export const SubagentParams = Type.Object({
  agent: Type.Optional(Type.String({ description: 'Name of the agent to start' })),
  task: Type.Optional(Type.String({ description: 'Task for the agent to start on' })),
  name: Type.Optional(Type.String({ description: 'A short name to address this subagent by later (unique in this session)' })),
  cwd: Type.Optional(Type.String({ description: 'Working directory for the agent process' })),
  tasks: Type.Optional(Type.Array(TaskItem, { description: `Start several independent subagents at once (at most ${MAX_TASKS_PER_CALL}); each reports on its own` })),
  status: Type.Optional(
    Type.Union([Type.Boolean(), Type.String()], {
      description: 'true lists this session’s subagents; a subagent id or name shows its progress: when it was last active, its tools, recent thinking and output, session file. Do not poll: a notification arrives when a subagent finishes a turn.',
    }),
  ),
  cancel: Type.Optional(Type.String({ description: 'Stop a subagent by id or name, or "all". A stopped subagent keeps its history and resumes if you message it.' })),
  agentScope: Type.Optional(AgentScopeSchema),
  confirmProjectAgents: Type.Optional(Type.Boolean({ description: 'Prompt before running project-local agents. Default: true.', default: true })),
  resume: Type.Optional(Type.String({ description: 'Deprecated: use subagent_message. With task, sends it to this subagent id.' })),
  chain: Type.Optional(Type.Array(Type.Unknown(), { description: 'Removed: start one subagent, wait for its notification, then start the next.' })),
  background: Type.Optional(Type.Boolean({ description: 'Ignored: every subagent runs in the background.' })),
})

export const SubagentMessageParams = Type.Object({
  to: Type.String({ description: 'The subagent id (sa-…) or name' }),
  message: Type.String({ description: 'What to tell it' }),
  delivery: Type.Optional(
    stringEnum(['auto', 'steer', 'follow_up', 'interrupt'] as const, {
      description: 'auto (default): a running subagent reads it before its next model call, an idle or closed one starts working on it. steer: same as auto. follow_up: handle it after the current work. interrupt: abort the current step and continue with this message.',
    }),
  ),
})

/**
 * pi only sets a tool result's error flag when execute() throws; a returned isError is
 * ignored (docs/extensions.md, "Signaling errors"). The failure is carried in the
 * content text instead, which is what reaches the model.
 */
export type SubagentParamsStatic = Static<typeof SubagentParams>
export type SubagentMessageParamsStatic = Static<typeof SubagentMessageParams>
