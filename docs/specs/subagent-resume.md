# 主进程重启后恢复子 agent：设计

| 项 | 内容 |
|---|---|
| 状态 | 第 2 版，已确认并实现。实现与正文不同之处见 §11 |
| 前置文档 | [`subagent-messaging.md`](subagent-messaging.md)（下称"原设计"）。本文取消它 §1.3 中"主 pi 进程重启后恢复子 agent"这条非目标，并修改 D-10 |
| 验证环境 | pi 1.8.0，真实 pi 进程加 `tests/e2e/fixtures/faux-model.ts` |
| 与第 1 版的区别 | 清单改为像 todo 那样写进主会话，不再为每个 run 建 `.run.json`；修正独立评审发现的问题；缩小第一版范围。见附录 |

## 1. 目标

1. **能看到。** pi 退出前有 3 个子 agent，用 `pi -c`、`pi --session` 或 `/resume` 回到该会话后，widget、`/tasks`、`subagent({status: true})` 仍列出这 3 个，id、名字、任务、最近结果的摘要、工作记录与退出前一致。
2. **能复用。** 对其中任何一个发 `subagent_message`（或 `/tasks send`），它带着完整历史继续工作。
3. **主进程被强杀（SIGKILL）时同样成立**，只会丢失正在进行的那一轮的用量统计。

非目标：

- 子进程在主进程退出后继续运行。恢复的是状态和历史。
- 恢复后自动接着跑（§4.3）。
- `/fork` 出来的新会话继承子 agent。否则两个会话会共用同一份子会话文件。
- 主会话为 `--no-session` 的情况。它本身就无法 resume。
- 实时看到另一个 pi 进程里子 agent 的最新状态（§6）。

## 2. 现状：缺什么

| 需要的东西 | 现在 |
|---|---|
| 子 agent 的对话历史 | 已在磁盘：`<主会话目录>/subagents/<主会话 id>/*.jsonl`，保留 30 天 |
| 用会话文件重建进程 | 已有：`RunManager.startChild` 的 rebuild 分支（原设计 §10） |
| "有哪些子 agent"的清单 | **只在内存里**（`RunManager.runs`），退出即丢 |
| 退出时的真实状态 | **被抹掉**：`killAll` 和 `stop('session-end')` 都改成 `stopped`，分不清"用户取消"和"干到一半 pi 退出了" |
| worktree | **被删掉**：退出时没有改动的 worktree 会被清理，之后重建会因 cwd 不存在而失败 |

实测结论：

| # | 场景 | 结果 | 对设计的影响 |
|---|---|---|---|
| E1 | 子进程执行 bash 途中收到 SIGTERM，再用 `--session` 打开并发 prompt | 正常续上，历史中有 `aborted` 消息 | 直接复用现有 rebuild |
| E2 | 同上，改为 SIGKILL | 正常续上，但历史停在没有结果的 toolCall，**没有任何中断痕迹** | 复用时必须告诉子 agent 它被中断过（§5.3） |
| E3 | 握手后、首条 prompt 前被杀 | `get_state` 已返回文件路径，但**文件不存在** | 按"从未开始"处理（§5.2） |
| E4 | 在原路径重建 worktree | 分支已删、分支还在，都能成功。目录被清空但仍登记时，要先 `git worktree prune` | §5.4 |
| E5 | 用 `ps` 按 run id 查找存活的子进程 | **查不到**：pi 启动后把进程名改写成 `pi`，命令行参数不可见 | 需要锁文件（§6） |
| E6 | 在 `session_shutdown`（quit、new）中调用 `pi.appendEntry` | 写入成功，恢复后能读到。会话切换之后再调用则抛 stale 错误 | 离开会话时先写快照，之后不再写（§3.3） |

E6 由独立评审实测，其余为本设计实测。

## 3. 存储：参考 todo，写进主会话

todo（`extensions/todo.ts`）每次变更用 `pi.appendEntry` 往主会话追加一条自定义条目，`session_start` 时回放。条目不会发给模型，同步写入文件，所以进程被杀也不丢。子 agent 的清单采用同样的机制。

### 3.1 与 todo 的不同

| | todo | 子 agent | 原因 |
|---|---|---|---|
| 每条内容 | 整张列表 | 只有发生变化的那个 run | 避免每次重写全部 run |
| 读取 | `getBranch()` | `getEntries()`，每个 id 取最后一条 | 子 agent 不会因 `/tree` 回退而消失；`git-checkpoint.ts` 已这样读 |
| 回放时机 | `session_start`、`session_tree`、`session_compact` | 只在 `session_start` | 后两个时机内存中的 run 仍在运行，回放会覆盖它们 |
| `/fork` | 继承 | 按 `ownerSessionId` 过滤 | 条目会被复制到新会话 |
| 写入时机 | 工具调用中 | 任何时候，含子进程的事件回调 | 通过当前有效的 `pi` 写，写之前核对会话 id，捕获 stale 错误 |

代价：主 agent 空闲时写条目，会移动会话的 leaf。`/tree` 回退后若恰好有子 agent 完成，回退点下会多一个不含对话的条目。它不影响对话内容，todo 和 goal 也有同样的行为。

### 3.2 内容

```ts
// customType: 'subagent-run'
interface RunEntry {
  v: 1
  id: string; name?: string
  agent: string; agentSource: AgentSource
  task: string
  ownerSessionId: string
  state: 'active' | 'idle' | 'stopped' | 'crashed'
  error?: string
  /** 只存文件名，加载时拼到 sessionRoot */
  session: { id: string; file?: string }
  /** 启动请求里的 cwd，不是 worktree 路径 */
  cwd: string
  worktree?: { suffix: string; baseSha: string }
  /** 退出时可能还没被子 agent 读到的消息数 */
  unread: number
  /** 不含全文，全文在子会话文件里 */
  last?: Omit<LastResult, 'text'>
  usage: UsageStats
  log: WorkEntry[]              // 内存中已限 40 条、每条 160 字
  messagesReceived: number; remindedAt: number
  createdAt: number; lastActiveAt: number
}
```

**不存启动命令、参数、环境变量和系统提示词**，复用时从 agent 定义重新生成（§5.1）。会话目录可能被配置到仓库内，直接执行记录里的内容会绕过项目信任检查；pi 或 node 升级后旧路径也可能失效。

加载时校验：`v` 认识；`id` 匹配 `^sa-[0-9a-f]{8}$`；`session.file` 不含路径分隔符；`suffix` 匹配 `^[0-9a-f]{8}$`；`baseSha` 是十六进制。不合格的条目跳过，不影响其他 run。worktree 的目录名和分支名按 `createAgentWorktree` 的规则由 agent 名和 `suffix` 推出，不从记录读取。

### 3.3 写入时机

只在这些时候写一条：新建、拿到会话文件路径、收到消息、一轮结束、停止、崩溃。用量不单独触发写入，随下一条带上。

离开会话（`session_shutdown`，`reload` 除外）时顺序固定：

1. 为本会话中状态有变化的 run **同步写入快照**，内容是停止之前的真实状态；
2. 停止为这个会话写入；
3. 再调用 `killAll()` 或 `stopOwner()`。

顺序不能反，否则 `stopped` 会盖掉真实状态，pending 和子进程队列也已被清空。

`/reload` 时子 agent 继续运行，但扩展重新加载期间的变化可能写不进去，所以重载后的 `session_start` 为内存中的 run 补写一次。

第二个 pi 打开同一会话时，只写自己启动或改动过的 run，不会把读到的旧状态再写回去。

## 4. 恢复与显示

### 4.1 状态映射

新增内部状态 `interrupted`，模型和用户看到的也是 `interrupted`。它不占名额，不计入 `activeCount`（否则 `pi -p -c` 会一直等它），属于 `RESTING_STATES`。

| 离开时的内部状态 | 条目中的 `state` | 恢复后 | 显示 |
|---|---|---|---|
| `idle`、`closing`、`parked`，无待处理消息 | `idle` | `parked` | `idle`；在等回答的仍显示 `needs input` |
| `queued`、`starting`、`running`，或上一行带有待处理消息 | `active` | `interrupted` | `interrupted` |
| `stopping`、`stopped`（用户或模型取消） | `stopped` | `stopped` | `stopped` |
| `crashed` | `crashed` | `crashed` | `failed` |

强杀时没有第 1 步的快照，最后一条是 `active` 或 `idle`，套用同一张表。

有过轮次但 `.jsonl` 已不存在的 run，恢复为 `crashed`，原因 `its session file is gone`。

### 4.2 流程

`session_start` 中：

1. **先清理再加载。** 现在的 30 天清理在末尾异步执行，会删掉刚恢复的会话文件。改为先完成，并跳过当前会话的目录；
2. `reload`：run 仍在内存，只补写（§3.3），到此结束；
3. 读取条目，按 id 取最后一条，过滤 `ownerSessionId`，按 §4.1 转换；
4. 放进 registry，**替换**内存中同 id 的旧 run。快速切走再切回时，旧子进程可能还没退出，复用前由锁检查等它退出（§6）。**不启动任何子进程**；
5. 显示 widget。

`/tasks`、`status`、重名检查、`waitingText` 都读 registry，自动包含恢复的 run。id 不变，主 agent 历史里提到的 `sa-xxxxxxxx` 仍然有效。

示例：离开前 a 空闲、b 正在跑、c 在等回答，恢复后：

```
subagents: 2 idle · 1 interrupted · 1 needs input · $0.42
  ? c (general-purpose) needs input — asks: which color?
  ○ a (Explore) idle — Found the auth flow in src/auth/*
  ‖ b (general-purpose) interrupted — Refactor the parser
```

widget 的显示条件加入 `interrupted`。若离开前全部是 stopped 或 failed，widget 本来就隐藏，恢复后保持一致，仍可用 `/tasks` 查看。

50 个的保留上限现在跨会话计算，改为按会话计算，避免一个会话挤掉另一个会话的 run。

### 4.3 不自动继续，但告诉主 agent

系统提示词的 subagents 段（现有 `waitingText` 旁）列出恢复后还没动过的 run，最多 8 个：

```
Restored from before pi exited:
- sa-1a2b3c4d (b, general-purpose) interrupted before finishing; task: Refactor the parser
- sa-5e6f7a8b (a, Explore) idle; latest: completed — Found the auth flow in src/auth/*
If interrupted work is still needed, continue it with subagent_message; otherwise cancel it.
A result you have not seen is in the subagent's session file: subagent({status: "<id>"}).
```

一个 run 收到消息或被取消后，就从这段里去掉。

不自动继续，因为用户 resume 可能只是想看一眼，自动启动会产生费用；中断时执行到一半的命令也可能有副作用，应由主 agent 或用户决定是否重做。

这段同时覆盖了"子 agent 做完了，但通知没送到 pi 就退出"的情况：主 agent 能看到最近结果的摘要，需要全文时可以去读会话文件。

## 5. 复用

入口仍是 `subagent_message` 和 `/tasks send`，不加新工具。恢复的 run 没有 `spawn`，在 `index.ts` 的 `send` 调用 `manager.send` 之前补齐。并发调用共用同一个 Promise；失败时返回原因，run 保持原状，可以重试。

### 5.1 重新生成启动参数

重构 `prepareLaunch`，使它能接受已有的 id、会话和 worktree，与新建走同一条代码路径。

- 来源为 `project` 的 agent 按 `both` 范围查找，并经过 `checkProjectAgentGate`。未信任的项目不能靠"恢复"绕过确认；
- 记录的 cwd 不在当前项目内时，子进程以 `--no-approve` 启动；
- agent 定义已被删除：拒绝，说明 `agent "x" no longer exists; its session file is <path>`；
- agent 定义改过：使用新定义。

### 5.2 会话文件不存在

- `usage.turns === 0`（E3，或仍在排队）：从未开始。换新的会话 id 按 fresh 启动，发送"原任务 + 新消息"。
- 已有过轮次：拒绝（§4.1）。绝不让丢失记忆的子 agent 继续工作。

### 5.3 告诉子 agent 它被中断过

首条 prompt 前加上：

```
[Note: the main process exited while you were working, and you were stopped mid-turn.
A command in flight may or may not have finished. Check the current state before
repeating anything with side effects.]
```

用 run 上单独的标志 `wasInterrupted` 控制，prompt 被接受后清除。不能只看状态，因为等名额时状态会变成 `queued`。

`unread > 0` 时，§4.3 的列表和 `subagent_message` 的返回值都提示主 agent：`N earlier message(s) may not have reached it; repeat them if they still matter`。不自动重发，因为退出瞬间的消息分散在 pending、握手中的局部变量、子进程队列和 `interruptCarry` 里，无法可靠取全；原文在主会话的工具调用里。

### 5.4 worktree

退出时清理无改动的 worktree 这一行为保留。复用时若目录不存在：

1. `git worktree prune`；
2. 分支还在 → `git worktree add <原目录> <分支>`；分支已删 → `git worktree add -b <分支> <原目录> <baseSha>`；
3. git 报错则拒绝，附上 git 的信息。

退出时的清理是异步的，可能只删了目录没删分支，两种情况都覆盖。分支还在时追加一句 `Your worktree was recreated from its branch; any uncommitted changes were lost.`

仓库取自记录的 cwd。若它不在当前项目内则拒绝重建，因为 `git worktree add` 会执行该仓库的 `post-checkout` hook。

## 6. 防止两个进程写同一份子会话

会出问题的两种情况：另一个终端 `pi -c` 打开了同一会话；切走再切回时旧子进程还没退出。后果都是两个进程写同一个 `.jsonl`，损坏历史。

在子会话旁放一个 `<run id>.lock`，内容是**子进程**的 pid 和启动时间：

- 启动子进程后、发首条 prompt 前，以独占方式（`wx`）创建。创建失败说明被别人抢先，关掉刚启动的子进程；此时它还没写过会话；
- 子进程退出时删除；
- rebuild 之前检查。锁存在且该进程仍存活：如果是本进程刚停掉的，等它退出；否则拒绝，说明 `in use by another pi`；
- 主进程被强杀会留下旧锁。用 `ps -o lstart= -p <pid>` 核对启动时间，进程已不在或时间不符就视为失效，删除重建。Windows 或 `ps` 失败时只看 pid 是否存活。

检查放在 `startChild` 的 rebuild 分支，所以第一个 pi 重新拉起自己已关闭的子 agent 时同样受保护。

已知限制：第二个 pi 看到的是它打开那一刻的记录。第一个 pi 中正在运行的子 agent，在第二个里显示为 `interrupted`，但发消息会被拒绝。

## 7. `/new`、`/resume`、`/fork`（修改 D-10）

离开会话仍会停掉子进程，但状态以停止前的快照为准，切回时走与重启**同一条恢复路径**。

对外行为的变化：以前切走再切回，子 agent 显示为 `stopped`；以后显示为 `idle` 或 `interrupted`。

## 8. 改动清单

| 文件 | 改动 |
|---|---|
| `extensions/subagent/run-log.ts` | 新增：run 与条目互转、校验、回放 |
| `extensions/subagent/run-lock.ts` | 新增：§6 的锁 |
| `extensions/subagent/run-types.ts` | `interrupted`、`wasInterrupted`、`unread`、原始 cwd；`spawn` 改为可选 |
| `extensions/subagent/run-manager.ts` | `adopt()`；`interrupted` 的转换；写入回调；rebuild 前检查锁；E3 按 fresh 启动；保留上限按会话计算 |
| `extensions/subagent/modes.ts` | `prepareLaunch` 接受已有的 id、会话和 worktree |
| `extensions/subagent/worktree.ts` | `restoreAgentWorktree()` |
| `extensions/subagent/session-store.ts` | 清理时跳过当前会话目录 |
| `extensions/subagent/index.ts` | `session_start` 回放；`session_shutdown` 按 §3.3 的顺序；`send` 前补齐 `spawn` |
| `extensions/subagent/registry-text.ts` | `interrupted` 的显示、widget 标记、系统提示词段落 |
| `docs/subagents.md`、`extensions/subagent/README.md`、原设计 §1.3 与 D-10 | 同步更新 |

没有新增配置项。旧会话没有这种条目，恢复后列表为空，与现在相同。

## 9. 测试

端到端（新文件 `tests/e2e/subagent-resume.test.ts`，并登记到 `tests/e2e/index.md`）：

| 用例 | 检查 |
|---|---|
| TUI：3 个子 agent（空闲、运行中、等待回答），退出后 `pi -c` | widget 列出 3 个，状态分别为 idle、interrupted、needs input；没有启动子进程 |
| 对恢复的空闲子 agent 发消息 | 同一 id、同一会话文件，模型看到之前的历史 |
| 对被中断的子 agent 发消息 | 首条 prompt 带中断说明，并完成工作 |
| 主进程被 SIGKILL 后恢复 | 状态与正常退出一致；残留的锁不阻碍复用 |
| `/new` 后立即 `/resume` 回来 | 子 agent 都在；复用时等旧子进程退出 |
| `/fork`、`/tree` 回退 | fork 出的会话列表为空；回退后子 agent 仍在 |
| 第二个 pi 打开同一会话 | 能看到；对第一个 pi 中存活的子 agent 发消息被拒 |
| `pi -p -c` 且有被中断的子 agent | 不等待它，正常退出 |

单元测试：条目往返与不合格条目、状态映射表逐行、先快照后停止的顺序、清理不删当前会话、E3 按 fresh 启动、E4 的三种情况、锁的失效与抢占、agent 定义缺失、未信任项目的 agent 被拒、排队后中断说明仍在。

## 10. 已确认的取舍

1. 被中断的子 agent **不自动继续**，由主 agent 或用户决定（§4.3）。
2. agent 定义改过之后，复用时采用**新定义**（§5.1）。
3. `/fork` **不继承**子 agent（§1）。

## 11. 实现与设计的差异

| 设计 | 实现 | 原因 |
|---|---|---|
| `task` 每条都写（§3.2） | 只写在每个 run 的第一条，回放时沿用 | 任务可能很长，不必每次重写 |
| `spawn` 改为可选（§8） | 仍为必填；恢复的 run 放占位值，用 `unprepared` 标记 | 避免所有使用处都判空 |
| 先清理完再加载（§4.2） | 清理仍是异步的，但跳过当前会话目录 | 跳过后已不会误删，不必拖慢启动 |
| 只在 rebuild 前查锁（§6） | 每次启动子进程前都查，发消息时先查一次并直接告知发送者 | 从未开始的 run（E3）同样可能被两个 pi 启动 |
| 进程不在或启动时间不符时锁失效（§6） | 僵尸进程也算已退出 | 主进程被强杀后，若 init 不回收，已退出的子进程仍能响应信号。端到端测试中实际出现 |

### 卸载 pi-code

条目是 pi 自带的 `custom` 类型，由 pi 自己解析，不发给模型。端到端测试确认：卸载后会话照常加载，消息数不变，可以继续对话，条目原样保留；重新安装后子 agent 重新列出。

有一个来自 pi 的限制：pi 把会话当时可用的工具记在会话里。如果卸载期间在该会话里**发过消息**，pi 会记下 pi-code 的工具已移除，重新安装后这些工具在该会话中仍是停用状态。这对 pi-code 的所有工具都一样，与本设计无关。widget 和 `/tasks` 不受影响；要让模型重新能用，用 `pi -c --tools +subagent,+subagent_message` 打开一次。

## 附录：第 1 版的问题

第 1 版为每个 run 写一个 `.run.json`。独立评审加上重新核对代码后，确认了这些问题：

| 第 1 版 | 问题 | 本版 |
|---|---|---|
| 否决 `appendEntry`，理由是文件膨胀、切走后写不进、`/tree` 影响状态 | 只在状态转移时写就不会膨胀；离开前写快照就不需要晚写；改用 `getEntries()` 就不受 `/tree` 影响 | §3 |
| 子进程退出后再写记录、把 run 移出内存 | 状态已被抹掉；快速切回时 run 会从列表消失 | §3.3、§4.2 |
| 30 天清理"无需改动" | 会删掉刚恢复的会话文件 | §4.2 |
| `holder` 记主进程 pid | 写会话的是子进程 | §6 |
| 保存未送达消息的原文 | 消息分散在四处，取不全，还会重复加前缀 | §5.3 |
| 补发没送达的结果 | 会把已经回答过的提问再报一次 | 去掉，改用 §4.3 的列表 |
| 信任记录里的 worktree 路径 | 可借 git hook 执行代码 | §3.2、§5.4 |
