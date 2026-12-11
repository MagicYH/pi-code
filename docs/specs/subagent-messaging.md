# Subagent 双向通信（设计稿）

> 状态：设计中，未实现。参考：Claude Code 的 `Agent` + `SendMessage`，以及 [KristjanPikhof/pi-agents-team](https://github.com/KristjanPikhof/pi-agents-team)。

## 1. 问题与目标

现状：子 agent 以 `pi --mode json -p --no-session "<task>"` 启动（`extensions/subagent/child.ts` `agentInvocationArgs`），stdin 为 `ignore`。一旦派出，主 agent 只能等结果或 `cancel`；后台 run 结束后可以 `resume`（带同一个 `--session-id` 重新拉起进程）。

目标：像 Claude Code 一样，主 agent 能和**正在运行**的 subagent 通信、调整它的工作，并且 subagent 能把阻塞性问题交回主 agent。

本设计覆盖的缺口（完整对比见对话记录 / PR 描述）：

| 缺口 | 本设计 |
|---|---|
| 给运行中的 subagent 发消息（纠偏、追加） | 解决：P1 |
| 运行中 / 已结束统一用一个"发消息"接口 | 解决：P1 |
| 运行中查看进度、transcript | 解决：P1 |
| 按名字寻址 | 解决：P1 |
| 后台完成通知带 token / cost / 耗时 | 解决：P1 |
| subagent 向主 agent / 用户提问、请求确认 | 解决：P2 |
| `agent_transcript_path` | 顺带解决：会话文件已落盘 |
| 前台转后台（Ctrl+B）、parallel 后台化、调用时指定 model | P3，可选 |
| Agent teams（子 agent 之间互发消息）、跨 pi 重启保留 run | 不做 |

## 2. 核心决策：子进程改用 pi 的 RPC 模式

pi 1.8.0 自带 `pi --mode rpc`：长驻进程，stdin/stdout 上按行传 JSON（JSONL）。它原生提供：

- `prompt`
- `steer`：当前一轮的工具执行完之后、下一次调用模型之前插入消息
- `follow_up`：本次运行完全结束后再处理
- `abort`、`clear_queue`
- `get_state`、`get_session_stats`
- `agent_settled` / `queue_update` 事件
- 扩展 UI 子协议 `extension_ui_request` / `extension_ui_response`

### 2.1 方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. RPC 模式（选用）** | `pi --mode rpc --session-id … --session-dir …`，通过 stdin 发命令 | 原生 steer、follow_up、abort、状态查询；子 agent 空闲时进程可以留着，下一条消息不用重启；任务从 stdin 传入，顺带消除 argv 96 KiB 的上限；pi-agents-team 已验证可行 | 子进程变成 `ctx.hasUI === true`（`ctx.mode === 'rpc'`），pi-code 自身依赖 `hasUI` 的逻辑需要审计（§9）；需要应答界面请求 |
| B. print 模式 + IPC 侧信道 | 保持 `-p`，加一个 Node IPC fd，子进程里的 pi-code 扩展收到消息后调用 `pi.sendUserMessage(msg, {deliverAs:'steer'})` | 子进程行为零变化（`hasUI` 仍为 false） | 协议要自己定义；print 模式结束就退出，没有空闲态，发消息和退出之间有竞态；无法中断当前这一轮；依赖子进程加载到同版本的 pi-code |
| C. 进程内 SDK session | 在父进程里 `createAgentSession` | 无序列化开销 | 失去进程隔离（崩溃、内存、cwd、env、worktree）；与现有基于进程组的 kill、hook env 注入全部不兼容 |

pi-agents-team 用的就是方案 A，但它给 worker 加了 `--no-extensions` 来规避 `hasUI` 问题。pi-code 的子进程必须加载 pi-code 本身（hooks、memory、skills、MCP 等），所以不能照搬，要换成 §9 的做法。

### 2.2 为什么不直接用 pi 导出的 `RpcClient`

- 它固定执行 `spawn("node", [cliPath, …])`，和 `getPiInvocation`（支持 bun 单文件和编译后的二进制）不兼容。
- 它不使用 `detached` 进程组，也不走 `killProcessTree`，取消时会留下孤儿孙进程。
- 它不把 `extension_ui_request` 交给调用方。

因此新写一个很薄的 `rpc-transport.ts`，复用 `spawnChild`（stdin 改成 `pipe`）、`utf8Chunks`，按 LF 切行（**不用** `readline`：它会把 U+2028/U+2029 也当成换行，而这两个字符可以合法出现在 JSON 字符串里），并按 id 把命令和响应对应起来。

## 3. 模块划分

```
extensions/subagent/
  rpc-transport.ts   新：spawn + JSONL 帧 + 命令/响应关联 + 事件分发 + 界面请求回调
  live-run.ts        新：一个可通信 run 的状态机（取代 background.ts 的 driveRun）
  messaging.ts       新：投递路由（§6），subagent_message 工具的执行体
  ui-relay.ts        新：子进程界面请求 → 主 agent / 用户（§7）
  background.ts      改：registry 存 LiveRun；容量 / LRU 驻留策略；resume 改成走 messaging
  child.ts           改：rpcInvocationArgs()（--mode rpc、会话参数、--approve/--no-approve）
  params.ts          改：name、status: boolean | id；新工具 schema
  registry-text.ts   改：快照、提问、带用量的完成通知文本
```

## 4. Run 状态机

```
            spawn+handshake          prompt accepted
 starting ───────────────▶ running ◀──────────────────┐
    │                       │  ▲  │                    │
    │        ui dialog req  │  │  │ agent_settled      │ message (prompt)
    │                       ▼  │  ▼                    │
    │               awaiting_input  idle ──────────────┘
    │                                │ idle TTL / LRU 腾位
    │                                ▼
    │                             parked（进程已退出，会话文件仍在）
    │                                │ message → 重新拉起（--session-id）→ running
    ▼
 failed / cancelled（终态，会话文件在被淘汰前仍可继续）
```

- **完成 = `agent_settled`，不是 `agent_end`。** `agent_end` 之后可能还有重试、压缩、排队的 follow-up。
- 每次 settle 都产生一次"完成通知"，对应 Claude 在每次 `SendMessage` 接续后都会发一条 task notification。
- 结束原因按以下优先级判定：`aborted` → `cancelled`；最后一条 assistant 消息的 `stopReason` 是 `error` 或 `length` → `failed`；否则 → `idle`（成功）。
- 取消时**先**把状态标为 `cancelled`，再发 `clear_queue` + `abort`。这样晚到的 `agent_settled` 不会被误报成成功（借鉴 pi-agents-team）。
- `maxTurns`：在第 N 个 assistant turn 结束后发 `abort`（以前是 SIGTERM），输出标记为 partial；进程保持 idle，可以继续发消息。

### 4.1 资源与生命周期

| 规则 | 默认 |
|---|---|
| 存活进程上限（running + awaiting_input + idle） | 8，沿用 `MAX_BACKGROUND_RUNS` |
| 达到上限时启动新 run | 先把最久未用的 idle run 驻留成 parked（关闭 stdin，让它正常退出）；没有 idle 的才拒绝 |
| idle 进程保留时间 | 10 分钟，`PI_CODE_SUBAGENT_IDLE_TTL_MS` 可调；超时后变 parked |
| 保留的已结束 / parked run | 20，沿用 `MAX_FINISHED_RUNS`，淘汰时删除会话目录 |
| pi 退出 | 取消全部（沿用 `cancelAllBackgroundRuns`） |
| `/new`、`/resume`、`/reload` | run 继续存在（registry 在 `sharedSlot` 里）；通知经 `sessionMailbox` 送到当前 session |

关闭流程：关闭 stdin（pi 按序退出）→ 等 3 秒 → SIGTERM 进程组 → 等 5 秒 → SIGKILL。

## 5. 工具接口

### 5.1 `subagent`（Claude 名 `Agent` / `Task`）的改动

| 参数 | 变化 |
|---|---|
| `name?: string` | 新增。给 run 起名，后续可按名字寻址；在存活和保留的 run 中必须唯一，冲突时报错 |
| `status?: boolean \| string` | `true`：列出全部 run（现有行为）。传 id 或名字：返回该 run 的详细快照（§8.2） |
| `resume` | 保留作为兼容别名，内部改为调用 `subagent_message({to, message: task})` |
| `background` | 语义不变；启动后返回 `{id, name}` 以及一句提示："可用 subagent_message 与其通信" |

### 5.2 新工具 `subagent_message`（Claude 别名 `SendMessage`）

```ts
{
  to: string,              // run id 或 name
  message: string,
  delivery?: 'auto' | 'steer' | 'follow_up' | 'interrupt'   // 默认 auto
}
```

- 立即返回，不等子 agent 处理完。返回值说明实际怎么处理的：`steered` | `queued` | `answered` | `prompted` | `respawned` | 错误原因。
- 子 agent 的回应通过下一次完成通知（或提问通知）送达主 agent。
- 单独做成一个工具，而不是继续往 `subagent` 塞参数，原因有三：
  - 和 Claude 的工具名对齐，hooks 的 `PreToolUse` matcher 可以写 `SendMessage`；
  - schema 更小，模型更不容易选错模式；
  - 子进程里同样会因 `PI_CODE_SUBAGENT` 拒绝调用（保持只嵌套一层）。

## 6. 投递语义

| run 状态 | `auto` | `steer` | `follow_up` | `interrupt` |
|---|---|---|---|---|
| starting | 本地缓冲，握手和首个 prompt 被接受后以 `steer` 发出 | 同左 | 本地缓冲，之后发 `follow_up` | 本地缓冲，首个 prompt 被接受后按 running 的 interrupt 处理 |
| running | `steer` | `steer` | `follow_up` | `clear_queue` + `abort` + `prompt(message)` |
| awaiting_input | **作为对当前问题的回答**（§7） | 同左 | 回答问题之后再 `follow_up` | `extension_ui_response{cancelled}` + `abort` + `prompt` |
| idle | `prompt`（**不能**发 `follow_up`：空闲会话里的 follow_up 永远不会被消费，这是 pi-agents-team 踩过的坑） | `prompt` | `prompt` | `prompt` |
| parked | 重新拉起（同一个 `--session-id`，复用现有 `withRebuiltPrompt` 重建 prompt 文件），然后 `prompt` | 同左 | 同左 | 同左 |
| failed / cancelled | 会话文件还在就同 parked；不在就报错 | 同左 | 同左 | 同左 |
| 未知 / 已淘汰 | 报错，列出现有 run | 同左 | 同左 | 同左 |

握手时发 `set_steering_mode: "all"`：主 agent 连发的几条纠偏会在同一个边界一起送到，而不是每轮只送一条；`follow_up` 保持 `one-at-a-time`，相当于串行排队的追加任务。

主 agent 发来的消息在子进程里以普通 user 消息出现，统一加前缀 `[Message from the orchestrating agent]`，让子 agent 明白这是上级在纠偏，而不是新的人类用户。

## 7. 子 → 父：提问与确认（P2）

不新增子进程侧的协议：子进程里任何扩展调用 `ctx.ui.select/input/editor/confirm`，在 RPC 模式下都会变成 stdout 上的 `extension_ui_request`。`ui-relay.ts` 按请求类型路由：

| 请求类型 | 路由 | 说明 |
|---|---|---|
| `select` / `input` / `editor`（典型来源：子进程的 `question` 工具） | **主 agent** | run 进入 `awaiting_input`；经 mailbox 发一条 `subagent-question` 消息并 `triggerTurn`，内容包括谁在问、问题、选项，以及"用 `subagent_message({to})` 回答"。主 agent 可以自己回答，也可以用它的 `question` 工具转问用户 |
| `confirm`（hooks 的 ask、危险操作确认等授权类请求） | **用户** | 父进程有界面（TUI）时弹 `ctx.ui.confirm('[Explore bg-1a2b] …')`；没有界面时回 `confirmed: false`。**不交给模型**：不能让一个 LLM 替用户批准另一个 LLM 的授权请求 |
| `notify` | 写入 run 的活动日志 | 在快照中可见 |
| `setStatus` / `setWidget` / `setTitle` / `set_editor_text` | 丢弃 | — |

回答的映射：

- `select`：主 agent 的消息先和选项比对（完全匹配 → 序号 → 忽略大小写的前缀）。匹配上就回 `{value}`；匹配不上就回 `{cancelled:true}`，并把原文作为 `steer` 发给子 agent，保证自由文本不会丢。
- `input` / `editor`：直接作为 `{value}` 回传。

超时与清理：

- 请求自带 `timeout` 的由 pi 处理；
- 不带的，由我们加 15 分钟上限，到期回 `cancelled`；
- run 被取消、或父进程退出时，挂起的请求一律回 `cancelled`。

同一个子进程有多个并发请求时，按先进先出排队，一次只对外暴露一个。

子进程提示词：在 `PI_CODE_SUBAGENT=1` 的子进程里给 `question` 工具补一段指引："你的问题会交给调度你的 agent，而不是人类；只在真正被阻塞时提问，否则写明假设继续做。"这样可以避免子 agent 滥用提问、频繁打断主 agent。

## 8. 通知与上下文控制

### 8.1 通知（主动推送给主 agent）

沿用 `sessionMailbox('subagent-results')` + `sendMessage({customType, display:true}, {triggerTurn})`，扩展为三类：

| customType | 时机 | 内容（经 `capForContext` 截断） |
|---|---|---|
| `subagent-background` | 每次 settle | 状态、最终文本，以及 turns、tokens、cost、tool calls、耗时、context 占用（按 `message_end.usage` 累计） |
| `subagent-question` | 进入 awaiting_input | 问题、选项、如何回答 |
| `subagent-background`（failed） | 失败 | 现有的 stderr 尾部 |

同一时刻有多个 run 完成时，300 ms 内合并成一条通知，只触发一次主 agent 的 turn。

### 8.2 快照：`subagent({status: "<id|name>"})`

主 agent 主动查询，不推送：

- 状态、已运行时长、当前正在执行的工具（来自 `tool_execution_start`）；
- 最近 10 次工具调用（每条一行，截断）；
- 最近约 2 KB 的 assistant 文本；
- 排队中的 steer / follow_up（来自 `queue_update`）；
- 挂起的问题；
- 用量和 context 百分比；
- 会话文件路径（即 transcript，可以用 Read 读取）。

内存中的缓冲都设上限（文本尾部 64 KiB、活动日志 200 条），避免长时间运行把父进程内存撑大。

## 9. `hasUI` 变化的影响与对策（P0 必做）

RPC 模式下子进程 `ctx.hasUI === true`、`ctx.mode === 'rpc'`。pi-code 里有 16 个文件读取 `hasUI`：

`background-bash` `subagent/modes` `monitor` `hooks/index` `skills` `output-styles` `plan-mode` `memory` `context-imports` `question` `todo` `settings-flags` `git-checkpoint` `goal` `mcp/index` `internal/project-approval`

对策：

1. **项目信任**：父进程把自己的信任结论通过 `--approve` / `--no-approve` 传给子进程，pi 自带的信任弹窗就不会出现。pi-code 的 `project-approval.ts` 在子进程中也只读取这个结论，不再弹窗。
2. **新增 helper `promptsHuman(ctx)`**，等于 `ctx.hasUI && process.env.PI_CODE_SUBAGENT !== '1'`。对"在子进程里弹窗就是错的"那些位置（plan-mode 审批、MCP 同意、git-checkpoint 恢复、goal 等），把 `ctx.hasUI` 换成它，行为和今天 print 模式下一致。
3. **保留 `hasUI` 的位置**：`question` 工具等希望把问题送到上级的地方。`question.ts:366` 有 `mode === 'tui'` 判断，RPC 下会走 `select` / `input`，正好接入 §7。
4. **兜底**：即使漏改了某处，那里的弹窗也只会变成一次 relay：授权类给用户，数据类给主 agent，不会卡死。fire-and-forget 类请求直接丢弃。

P0 产出一张表：逐个文件把调用点标成"换 helper"或"保留"，并为每一类写一个用例。

## 10. Hooks 对齐

- `SubagentStart`：首次启动和从 parked 重新拉起时触发。`additionalContext` 拼在首个 `prompt` 前面（现在拼在 argv 里，改为随 stdin 发送后不再受 argv 上限限制）。
- `SubagentStop`：每次 settle 都触发，带 `last_assistant_message`。`agent_transcript_path` 现在可以给出：即会话文件。
- `PreToolUse` / `PostToolUse`：新工具上报的名字是 Claude 的 `SendMessage`。

## 11. 用户侧 UI

- **P1**：
  - `/tasks` 列表增加状态和用量；
  - `/tasks send <id|name> <message>`：用户直接给子 agent 发消息，走同一套投递路由；
  - `/tasks stop <id|name>`；
  - 在 TUI 下用 `setWidget` 在编辑器上方显示正在运行的 run 和挂起的问题（最多 5 行）。
- **P3**：`/tasks` 浮层（`ctx.ui.custom`），能实时查看 transcript，并用快捷键发消息、停止、回答问题。

## 12. 分阶段计划

| 阶段 | 内容 | 验证 |
|---|---|---|
| P0 spike | 1. `rpc-transport.ts`；2. 一个假的 pi RPC 子进程脚本，供单元测试用；3. 在真实 pi 1.8 + pi-code 子进程上确认事件序列（`agent_settled`、`queue_update`、steer 实际落在哪个边界）；4. 完成 `hasUI` 审计表 | 记录在本文件的"Observed baseline"小节 |
| P1 | 1. 后台 run 迁移到 RPC，实现状态机；2. `subagent_message` 工具；3. `name`、快照、带用量的完成通知；4. `/tasks send` / `/tasks stop`、widget；5. `resume` 改为别名 | 单元测试（假子进程）+ 1 个真实 pi 的冒烟测试 |
| P2 | 1. `ui-relay.ts`：提问交给主 agent、确认交给用户；2. 子进程 `question` 的提示词指引；3. 超时与清理 | 单元测试 |
| P3（可选） | 1. 前台 run 也走 RPC（用户在前台运行时也能 steer）；2. Ctrl+B 转后台；3. parallel 后台化；4. 调用时指定 `model` / `isolation`；5. `/tasks` 浮层 | — |

## 13. 验收条款（草案）

| ID | 行为 |
|---|---|
| MSG-001 | 后台 run 以 `--mode rpc` 启动，任务经 stdin 的 `prompt` 发出；任务长度不再受 argv 限制 |
| MSG-002 | 对 running 的 run 发 `subagent_message`（auto），消息在当前工具批次结束后、下一次模型调用前被子 agent 看到；工具立即返回 `steered` |
| MSG-003 | `follow_up` 在本次运行结束后才被处理，且 settle 只在 follow_up 也处理完之后发生 |
| MSG-004 | 对 idle 的 run 发消息走 `prompt`，延续同一上下文；对 parked 的 run 发消息会以同一 session 重新拉起 |
| MSG-005 | 每次 settle 发且只发一条完成通知，带 tokens / cost / turns / 耗时；300 ms 内的多条合并 |
| MSG-006 | 取消一个正在运行的 run 后，不会再出现"成功"通知；进程组在 8 秒内退出 |
| MSG-007 | 达到存活上限时，最久未用的 idle run 被驻留为 parked，新的 run 得以启动 |
| MSG-008 | 子 agent 调用 `question`：run 进入 awaiting_input，主 agent 收到提问通知；回答后子 agent 拿到 `value` 并继续 |
| MSG-009 | 子进程的 `confirm` 只交给用户；没有界面时回 `false`；绝不交给模型 |
| MSG-010 | 子进程中不出现信任弹窗，也不出现 plan-mode / MCP 同意等弹窗；行为与 print 模式一致（`hasUI` 审计表中的每一类各一个用例） |
| MSG-011 | `subagent({status: name})` 返回快照，其中的会话文件可以被 Read 读取 |
| MSG-012 | `resume` 旧参数仍然可用，行为等同于 `subagent_message` |
| MSG-013 | 子进程里调用 `subagent_message` 被拒绝（保持只嵌套一层） |

## 14. 开放问题

1. 新工具名：`subagent_message`（pi 名）+ `SendMessage`（Claude 别名），还是把功能并进 `subagent`？本设计倾向单独做一个工具。
2. 子进程的 `confirm` 默认交给用户，是否需要配置项允许交给主 agent（无人值守场景）？
3. idle 进程保留 10 分钟是否合适：太短会频繁重启，太长占内存。
4. P3 的"前台也走 RPC"是否纳入本期。
