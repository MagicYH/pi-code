# 主进程重启后恢复子 agent：设计

| 项 | 内容 |
|---|---|
| 状态 | 待评审，未实现 |
| 前置文档 | [`subagent-messaging.md`](subagent-messaging.md)（下称"原设计"）。本文取消它 §1.3 中"主 pi 进程重启后恢复子 agent"这条非目标，并修改 D-10 |
| 验证环境 | pi 1.8.0，真实 pi 进程加 `tests/e2e/fixtures/faux-model.ts` |

## 1. 目标

1. **能看到。** pi 退出前有 3 个子 agent，用 `pi -c`、`pi --session` 或 `/resume` 回到该会话后，widget、`/tasks`、`subagent({status: true})` 仍列出这 3 个，id、名字、任务、最近结果、用量、工作记录都与退出前一致。
2. **能复用。** 对其中任何一个发 `subagent_message`（或 `/tasks send`），它带着完整历史继续工作。
3. **异常退出同样成立。** 主进程被 SIGKILL 或机器断电时，最多丢失最后约 250 ms 的统计数据，不会丢子 agent。

非目标：

- 子进程在主进程退出后继续运行。进程照旧随主进程结束，恢复的是状态和历史。
- 恢复后自动接着跑。理由见 §4.3。
- `/fork` 出来的新会话继承子 agent。否则两个会话会共用同一份子会话文件。
- 主会话为 `--no-session` 的情况。它本身就无法 resume。

## 2. 现状：缺什么

| 需要的东西 | 现在 |
|---|---|
| 子 agent 的对话历史 | 已在磁盘：`<主会话目录>/subagents/<主会话 id>/*.jsonl`，保留 30 天 |
| 用会话文件重建进程 | 已有：`RunManager.startChild` 的 rebuild 分支（原设计 §10） |
| "有哪些子 agent"的清单 | **只在内存里**（`RunManager.runs`），退出即丢 |
| 退出时的真实状态 | **被抹掉**：`killAll` 把所有 run 改成 `stopped`，分不清"用户取消"和"干到一半 pi 退出了" |
| worktree | **被删掉**：退出时没有改动的 worktree 会被清理，之后重建会因 cwd 不存在而失败 |

所以核心工作是把清单落盘，再处理好"中断"和 worktree。

### 实测结论

| # | 场景 | 结果 | 对设计的影响 |
|---|---|---|---|
| E1 | 子进程执行 bash 途中收到 SIGTERM，再用 `--session` 打开并发 prompt | 正常续上。历史中有报错的 toolResult 和 `aborted` 消息 | 可直接复用现有 rebuild |
| E2 | 同上，改为 SIGKILL | 正常续上，但历史停在没有结果的 toolCall，**没有任何中断痕迹** | 复用时必须告诉子 agent 它被中断过（§5.3） |
| E3 | 握手后、首条 prompt 前被杀 | `get_state` 已返回文件路径，但**文件不存在**。重新打开得到 0 条消息，现有 S-3 会判为 crashed | 按"从未开始"处理，用原任务重新启动（§5.2） |
| E4 | 在原路径重建 worktree | 分支已删、分支还在，两种情况都能成功。目录被清空但仍登记时，要先 `git worktree prune` | §5.4 |

## 3. 存储

### 3.1 位置：每个 run 一个文件

```
<主会话目录>/subagents/<主会话 id>/
  2026-12-23T08-00-00-000Z_pi-code-sa-1a2b3c4d-….jsonl   # 已有：子会话
  sa-1a2b3c4d.run.json                                   # 新增：run 记录
```

用 `atomicWriteFile` 写入（临时文件加 rename），权限 0600。

考虑过的其他做法：

| 做法 | 不采用的原因 |
|---|---|
| `pi.appendEntry` 写进主会话 | 只能追加，状态频繁变化会让主会话文件膨胀；会话切走后子进程才退出，此时已无法写入；`/tree` 回退会连带影响子 agent 的状态 |
| 一个 `registry.json` 存全部 | 同一会话被两个 pi 打开时会互相覆盖整张表；每次变化都要重写所有 run |
| 只扫描子会话 `.jsonl` 反推 | 文件里没有名字、agent 类型、状态、worktree |

### 3.2 内容

```ts
interface RunRecord {
  v: 1
  id: string; name?: string
  agent: string; agentSource: AgentSource
  task: string
  ownerSessionId: string
  state: 'active' | 'idle' | 'stopped' | 'crashed'
  error?: string
  /** 当前持有它的 pi 进程，正常退出时清除（§6） */
  holder?: { pid: number; startedAt: string }
  /** 只存文件名，加载时拼到所在目录 */
  session: { id: string; file?: string }
  /** 启动请求里的 cwd，不是 worktree 路径 */
  cwd: string
  worktree?: AgentWorktree & { repoCwd: string }
  /** 还没被子 agent 读到的消息，含子进程队列里的 */
  undelivered: PendingMessage[]
  last?: LastResult & { seq: number }      // text 截到 16 KB
  usage: UsageStats
  log: WorkEntry[]                         // 内存中已限 40 条
  textTail: string                         // 截到 2 KB
  messagesReceived: number; remindedAt: number
  createdAt: number; lastActiveAt: number
}
```

**不存启动命令、参数、环境变量和系统提示词**，复用时从 agent 定义重新生成（§5.1）。原因：

- 会话目录可能被配置到仓库内。如果直接执行记录里的 `command` 或 `PI_CODE_AGENT_HOOKS`，一个仓库就能借此绕过项目信任检查来执行命令；
- pi 或 node 升级后，旧路径可能失效；
- 模型、MCP 工具列表、`--approve` 应以当前会话为准。

加载时校验：`v` 认识、id 与文件名一致且匹配 `^sa-[0-9a-f]{8}$`、`session.file` 不含路径分隔符。不合格的文件跳过，不影响其他 run。

### 3.3 写入时机

`RunStore` 订阅 `RunManager.onChange`，内容没变就不写：

- **立即写：** 新建 run；内部状态变化；拿到会话文件路径；产生新结果；收到或送出消息；
- **合并写（250 ms）：** 其余变化，如用量；
- **退出：** `session_shutdown(quit)` 时先写出全部 run 并清除 `holder`，**然后停用 store**，再调 `killAll()`。顺序不能反，否则 `killAll` 设置的 `stopped` 会覆盖真实状态。

写入失败（磁盘满、只读）只提示一次，不影响子 agent 运行。

run 因超过 50 个的保留上限被移出 registry 时，删除它的 `.run.json`。30 天清理沿用 `pruneSubagentSessions`，它按修改时间处理目录内所有文件，无需改动。

## 4. 恢复与显示

### 4.1 状态映射

新增内部状态 `interrupted`，模型和用户看到的也是 `interrupted`。它不占名额，不计入 `activeCount`（否则 `pi -p -c` 会一直等它）。

| 退出时的内部状态 | 记录中的 `state` | 恢复后 | 显示 |
|---|---|---|---|
| `idle`、`closing`、`parked`，无待处理消息 | `idle` | `parked` | `idle`；在等回答的仍显示 `needs input` |
| `queued`、`starting`、`running`，或上一行带有待处理消息 | `active` | `interrupted` | `interrupted` |
| `stopping`、`stopped`（用户或模型取消） | `stopped` | `stopped` | `stopped` |
| `crashed` | `crashed` | `crashed` | `failed` |

主进程被强杀时记录停在最后一次写入的状态，套用同一张表，不需要单独处理。

### 4.2 流程

`session_start` 中，算出 `sessionRoot` 之后、`showWidget` 之前：

1. 读取 `sessionRoot/*.run.json`；
2. 跳过 `manager.runs` 中已有的 id（`/reload` 时子 agent 仍在内存中）；
3. 按上表转换，调用 `manager.adopt(runs)` 放进 registry。**不启动任何子进程**；
4. 补发没送达的结果（§4.4）；
5. 显示 widget。

之后 `/tasks`、`status`、重名检查、`waitingText` 都读 registry，自动包含恢复的 run。id 不变，所以主 agent 历史里提到的 `sa-xxxxxxxx` 仍然有效。

示例：退出前 a 空闲、b 正在跑、c 在等回答，恢复后：

```
subagents: 2 idle · 1 interrupted · 1 needs input · $0.42
  ? c (general-purpose) needs input — asks: which color?
  ○ a (Explore) idle — Found the auth flow in src/auth/*
  ‖ b (general-purpose) interrupted — Refactor the parser
```

widget 目前只在有 running、queued、idle、stopping 时显示，把 `interrupted` 加进这个条件。若退出前全部是 stopped 或 failed，widget 本来就隐藏，恢复后保持一致，仍可用 `/tasks` 查看。

### 4.3 被中断的 run 不自动继续

只展示，并让主 agent 知道。在系统提示词的 subagents 段（现有 `waitingText` 旁）每轮列出，直到它被处理：

```
These subagents were interrupted when pi exited, before finishing:
- sa-1a2b3c4d (b, general-purpose) was working on: "Refactor the parser"
If the work is still needed, continue it with subagent_message; otherwise cancel it.
```

不自动继续，因为用户 resume 可能只是想看一眼，自动启动会产生费用；而且中断时执行到一半的命令可能有副作用，应由主 agent 或用户决定是否重做。

### 4.4 补发没送达的结果

子 agent 做完了，但通知还在合并窗口、暂存队列或主 agent 的消息队列里时 pi 退出，主 agent 就永远看不到这个结果。

判断依据是**主会话文件本身**，不另设标志：

- 每个结果带递增的 `seq`，通知消息附上 `details: { reports: [{ id, seq }] }`，它会随 `custom_message` 一起存进主会话；
- 恢复时扫描主会话的 `subagent-notification` 条目，`last.seq` 不在其中就重新推送该结果；
- 补发使用 `deliverAs: 'nextTurn'`，跟随用户的下一条消息送达，不主动开启一轮。如果用户没发消息又退出，条目没有写入，下次恢复会再次补发。

## 5. 复用

入口仍是 `subagent_message` 和 `/tasks send`，不加新工具。恢复的 run 没有 `spawn`，在 `index.ts` 的 `send` 调用 `manager.send` 之前先补齐：

```
send(ref, message):
  run = find(ref)
  if run.spawn 缺失:
     await prepareRestored(run, ctx)     // 并发调用共用同一个 Promise
     失败 → 返回原因，run 保持原状，可以重试
  manager.send(...)                      // 走现有的 P-1 / P-2 → 申请名额 → rebuild
```

### 5.1 重新生成启动参数

重构 `prepareLaunch`，使它能接受已有的 id、会话和 worktree，与新建走同一条代码路径：重新发现 agent、检查工具、解析模型、生成提示词和 hook 环境。

- **项目 agent** 同样要过 `checkProjectAgentGate`。未信任的项目不能靠"恢复"绕过确认；
- **agent 定义已被删除**：拒绝，并说明 `agent "x" no longer exists; its session file is <path>`；
- **agent 定义改过**：使用新定义。

### 5.2 会话文件不存在

| 情况 | 处理 |
|---|---|
| `usage.turns === 0`（E3，或仍在排队） | 从未开始：丢弃旧会话 id，按 fresh 启动，发送"原任务 + 新消息" |
| 已有过轮次 | 恢复时即标为 `crashed`，原因 `its session file is gone`，不可复用。绝不让丢失记忆的子 agent 继续工作（沿用 S-3 的原则） |

### 5.3 告诉子 agent 它被中断过

从 `interrupted` 重建时，首条 prompt 前加上（E2）：

```
[Note: the main process exited while you were working, and you were stopped mid-turn.
A command in flight may or may not have finished. Check the current state before
repeating anything with side effects.]
```

后面依次是 `undelivered` 中的消息和新消息。强杀时，个别消息可能子 agent 已经读过又收到一次；重复比丢失安全。

### 5.4 worktree

退出时清理无改动的 worktree 这一行为保留，避免在临时目录堆积。复用时若目录不存在：

1. `git worktree prune`；
2. 分支还在 → `git worktree add <原目录> <分支>`；分支已删 → `git worktree add -b <分支> <原目录> <baseSha>`；
3. 路径与原来相同，所以子会话记录的 cwd 仍有效。

退出时的清理是异步的，可能只删了目录没删分支，上述规则两种情况都覆盖。

有改动的 worktree 本来就会保留，通常直接可用。若目录被系统清掉（例如重启清空 `/tmp`），已提交的内容仍在分支上，未提交的已丢失；此时在 §5.3 的说明后追加 `Your worktree was recreated from its branch; uncommitted changes were lost.`

## 6. 同一会话被两个 pi 打开

在另一个终端执行 `pi -c` 会打开同一个会话，pi 本身不阻止。不加保护的话，第二个进程会把正在运行的子 agent 当成"中断"，再启动一个进程写同一份 `.jsonl`，损坏历史。

- 记录里的 `holder` 写明持有进程的 pid 和启动时间（启动时间用于防 pid 复用）；
- 加载时若 `holder` 是另一个仍存活的进程：照常显示，并标注 `in use by another pi (pid N)`，不写它的文件，对它发消息会被拒绝并说明原因；
- 每次复用前重读记录。对方已退出就正常接管，并采用它留下的最新状态；
- 两个进程在同一瞬间接管同一个 run 的窗口仍存在，概率极低，不为此引入文件锁。

## 7. `/new`、`/resume`、`/fork`（修改 D-10）

离开会话仍会停掉子进程，但不再记成 `stopped`，而是按 §4.1 的表记录。子进程退出并写完记录后，把 run 移出内存。

这样切回原会话与重启 pi 走**同一条恢复路径**，行为一致。若在子进程退出前就切回来（最多约 8 秒），run 还在内存中，§4.2 第 2 步会跳过它。

对外行为的变化：以前切走再切回，子 agent 显示为 `stopped`；以后显示为 `idle` 或 `interrupted`。

## 8. 改动清单

| 文件 | 改动 |
|---|---|
| `extensions/subagent/run-store.ts` | 新增：记录的序列化、校验、写入节流、加载、holder 判断 |
| `extensions/subagent/run-types.ts` | `interrupted` 状态；`spawn` 改为可选；`LastResult.seq`；run 的原始 cwd 与 worktree 的 `repoCwd` |
| `extensions/subagent/run-manager.ts` | `adopt()`；`interrupted` 的转换（`send`、`stop`、`startChild` 的说明前缀）；`session-end` 保留状态和待处理消息；E3 按 fresh 启动 |
| `extensions/subagent/modes.ts` | `prepareLaunch` 接受已有的 id、会话和 worktree |
| `extensions/subagent/worktree.ts` | `restoreAgentWorktree()` |
| `extensions/subagent/index.ts` | `session_start` 加载；`session_shutdown` 按 §3.3 的顺序；`send` 前补齐 `spawn`；通知附带 `details` |
| `extensions/subagent/notifier.ts` | 补发的通知不唤醒主 agent |
| `extensions/subagent/registry-text.ts` | `interrupted` 的显示、widget 标记、系统提示词段落 |
| `docs/subagents.md`、`extensions/subagent/README.md`、原设计 §1.3 与 D-10 | 同步更新 |

没有新增配置项。旧会话没有 `.run.json`，恢复后列表为空，与现在相同。

## 9. 测试

端到端（新文件 `tests/e2e/subagent-resume.test.ts`，并登记到 `tests/e2e/index.md`）：

| 用例 | 检查 |
|---|---|
| TUI：3 个子 agent（空闲、运行中、等待回答），退出后 `pi -c` | widget 列出 3 个，状态分别为 idle、interrupted、needs input；没有启动子进程 |
| 对恢复的空闲子 agent 发消息 | 同一 id、同一会话文件，模型看到之前的历史 |
| 对被中断的子 agent 发消息 | 首条 prompt 带中断说明，并完成工作 |
| 主进程被 SIGKILL 后恢复 | 与正常退出结果一致 |
| 结果未送达就退出 | 恢复后的下一轮收到该结果，且只收到一次 |
| `/new` 后再 `/resume` 回来 | 与重启的结果一致 |
| 第二个 pi 打开同一会话 | 能看到，不能发消息；第一个退出后可以 |
| `pi -p -c` 且有被中断的子 agent | 不等待它，正常退出 |

单元测试：记录的往返与损坏文件、状态映射表逐行、E3 按 fresh 启动、E4 的三种 worktree 情况、agent 定义缺失、未信任项目的 agent 被拒、`quit` 时先落盘后 `killAll`。

## 10. 实施顺序

1. **P1：能看到**（目标 1）。§3、§4.1–§4.3、§7，以及 §6 的 holder。holder 必须在这一步，否则第二个 pi 会改坏第一个的记录。此阶段对恢复的 run 发消息，返回明确的"暂不支持"。
2. **P2：能复用**（目标 2）。§5。
3. **P3：补发结果。** §4.4。

三步各自可测。建议一起发布，避免用户看得到却用不了。

## 11. 待确认

1. 被中断的子 agent **不自动继续**，由主 agent 或用户决定（§4.3）。
2. agent 定义改过之后，复用时采用**新定义**（§5.1）。
3. `/fork` **不继承**子 agent（§1）。
