import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rescheduleAfterRun } from './schedule.js'
import { findDshSkillMirror, invalidateDshSkills, syncSkillToDsh } from './dshskills.js'
import { buildTaskReport } from './report.js'
import { skillPromptContent } from './skillpack.js'
import { clip, nowIso } from './util.js'

/** 兜底巡检间隔：运行中的任务每 5 分钟检查一次真实状态。 */
const STALL_CHECK_MS = 5 * 60_000

/** Normalize prompt names so spacing and punctuation differences still match. */
const normalizePromptName = value => String(value ?? '')
  .replace(/\s+/g, '')
  .replace(/[（）()【】[\]：:·、,，.。\-_/]/g, '')
  .toLowerCase()

/** 精简输出纪律：避免把单轮输出预算耗在复述和过程描述上。 */
const CONCISE_OUTPUT_RULES = `# 输出纪律（必须遵守）
- 每次回复只输出当前步骤的必要结论，保持简短。
- 禁止在回复中粘贴大段源码、文件内容或命令输出；引用代码时只给相对路径、行号和必要的最多 20 行片段。
- 调用工具前最多用一句话说明目的，不要展开推导过程或逐条解释思路。
- 分析结论用要点列表；没有新发现时一句话说明即可。
- 报告、清单、PoC 等长内容写入文件或通过 \`code_audit_*\` 工具提交，不要整段粘贴到对话。`

/** Skill 模式同样保持简短，但 Skill 要求的文件产出不能省略。 */
const SKILL_CONCISE_OUTPUT_RULES = `# 输出纪律（在不违反 Skill 要求的前提下）
- Skill 要求的文件产出照常写入文件；对话中只做简短的进度和结论汇报。
- 每次回复只输出当前步骤的必要结论。
- 禁止在回复中粘贴大段源码；引用代码时只给相对路径、行号和必要的最多 20 行片段。
- 调用工具前最多用一句话说明目的，不要展开推导过程。
- 没有新发现时一句话说明即可。`

/** Drives audit runs by creating isolated DSH agent sessions. */
export class AuditRunner {
  constructor({ ctx, store, dataDir, config = {}, resolveDefaultModel }) {
    this.ctx = ctx
    this.store = store
    this.dataDir = dataDir
    this.config = config
    this.resolveDefaultModel = typeof resolveDefaultModel === 'function' ? resolveDefaultModel : () => null
    this.trajectoryDir = join(dataDir, 'trajectories')
    this.reportsDir = join(dataDir, 'reports')
    mkdirSync(this.trajectoryDir, { recursive: true })
    mkdirSync(this.reportsDir, { recursive: true })
    /** runId -> { handle, sessionId, assistantText, summary, cancelRequested, pauseRequested, progress, error } */
    this.active = new Map()
    /** Paused runs keep their live session so they can continue from the interruption point. */
    this.paused = new Map()
    /** Finished sessions kept alive so their conversation remains in the client sidebar. */
    this.retained = []
    this.maxRetained = Number(config.maxRetainedSessions) || 50
    // 兜底巡检：任务运行中每 5 分钟确认一次主对话与子 agent 的实际状态，
    // 避免事件丢失导致任务永久停在运行中。
    this.stallBusy = false
    this.stallTimer = setInterval(() => {
      this.checkStalledRuns().catch(() => {})
    }, STALL_CHECK_MS)
    this.stallTimer.unref?.()
    /** sessionId -> runId */
    this.sessionRuns = new Map()
    /** child sessionId -> runId, so child events count towards the parent run. */
    this.childRuns = new Map()
    // Paused runs only live in memory: after a restart the live agent is gone,
    // but the persisted session can be loaded again. Surface the record as
    // interrupted so the user can continue from the breakpoint.
    for (const run of store.pausedRuns()) {
      store.updateRun(run.id, {
        status: 'interrupted',
        finished_at: nowIso(),
        error: '插件重启，审计已意外中断；可点击「继续」在原会话恢复',
        progress: {
          ...(run.progress ?? {}),
          stage: '意外中断',
          note: '插件重启导致审计中断，可断点继续',
          retry: null,
          updatedAt: nowIso(),
        },
      })
      const task = store.getTask(run.task_id)
      if (task && task.status === 'paused') store.updateTask(task.id, { status: 'interrupted' })
    }
  }

  /** Live agent sessions visible to the developer; one at a time per run. */
  isRunning(taskId) {
    for (const entry of this.active.values()) {
      if (entry.taskId === taskId) return true
    }
    return false
  }

  /** The run of a task that is currently paused and can be continued. */
  pausedRun(taskId) {
    for (const [runId, entry] of this.paused) {
      if (entry.taskId === taskId) return { runId, entry }
    }
    return null
  }

  /** Sessions of paused runs: their files must stay put so resume can work. */
  protectedSessionIds() {
    const ids = new Set()
    for (const entry of this.paused.values()) {
      if (entry.sessionId) ids.add(entry.sessionId)
    }
    return ids
  }

  limit() {
    const configured = Number(this.store.getSetting('maxConcurrentRuns', this.config.maxConcurrentRuns ?? 1))
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1
  }

  /** Concurrency limit shared by prompt-mode sub-agent audits. */
  subagentConfig() {
    return {
      maxConcurrent: Concurrency(
        this.store.getSetting('subagentMaxConcurrent', this.config.subagentMaxConcurrent ?? 3),
      ),
    }
  }

  /**
   * Inactivity limit for a child audit session. A wedged child would otherwise
   * keep the run waiting forever; 0 disables the watchdog.
   */
  subagentTimeoutMs() {
    const minutes = Number(
      this.store.getSetting('subagentTimeoutMinutes', this.config.subagentTimeoutMinutes ?? 30),
    )
    if (!Number.isFinite(minutes) || minutes <= 0) return 0
    return Math.min(1440, Math.floor(minutes)) * 60_000
  }

  /** Shared in-memory bookkeeping for a run (fresh start or breakpoint resume). */
  buildEntry({
    handle,
    taskId,
    sessionId,
    auditMode,
    subagentAudit,
    promptNames,
    progress,
    typeStates = null,
    createUserMessage,
    summary = '',
    conciseOutput = true,
  }) {
    return {
      handle,
      taskId,
      sessionId,
      assistantText: '',
      summary,
      conciseOutput,
      cancelRequested: false,
      pauseRequested: false,
      retryTimer: null,
      // 每次安排续跑都递增；旧定时器到点后发现序号变化就不再发送，
      // 避免重复排期或已被新轮次覆盖的过期消息进入输入队列。
      retrySeq: 0,
      // 自动重试次数已用尽：不再排期或提醒，等待主对话与子 agent 全部
      // 失败/结束后统一做未完成检查收尾。
      retryExhausted: false,
      // 记录重试耗尽时的类型，区分「输出截断续跑」与「失败重启」。
      retryExhaustedKind: null,
      retryExhaustedError: null,
      // 主对话本轮是否因输出 token 上限被截断。截断后的续跑只看主对话
      // 是否已重新运行，不再被仍在运行的子 agent 阻塞。
      maxTokens: false,
      exhaustSettling: false,
      finishTimer: null,
      nudges: 0,
      summaryNudges: 0,
      retries: 0,
      createUserMessage,
      error: null,
      progressTimer: null,
      promptNames,
      donePrompts: [],
      auditMode,
      subagentAudit,
      // Skill 模式没有自己的类型清单，但 Skill 也可能派生子 agent，同样需要监控。
      monitorChildren: subagentAudit || auditMode === 'skill',
      subagentConfig: this.subagentConfig(),
      children: new Map(),
      typeStates,
      childPoll: null,
      idleWaiting: false,
      // 收尾确认：提醒或结束前先等一段时间，避免子 agent 刚派发、列表尚未
      // 出现，或子 agent 结束后主对话还没开始下一轮时被提前干预。
      quietChecked: false,
      quietTimer: null,
      progress,
    }
  }

  /** Provider/model and host setup shared by start and breakpoint resume. */
  async prepareAgentEnv(task) {
    const selection = this.resolveSelection(task)
    if (!selection.provider || !selection.model) {
      throw new Error('未选择模型：请在 DSH 设置中配置默认模型，或编辑任务选择模型后重试')
    }
    const llm = await import('@deepseek-ai/dsh-llm')
    const createUserMessage = llm.createUserMessage
    if (typeof createUserMessage !== 'function') throw new Error('当前 DSH 版本缺少 createUserMessage')
    const agents = this.ctx.get('agents') ?? this.ctx.agents
    if (!agents) throw new Error('当前 DSH 运行环境未启用 Agent 服务')
    const presets = this.ctx.get?.('agentPresets')
    const agentOptions = { provider: selection.provider, model: selection.model }
    if (selection.reasoningEffort) agentOptions.reasoningEffort = selection.reasoningEffort
    return {
      createUserMessage,
      agents,
      presets,
      agentOptions: Object.keys(agentOptions).length ? agentOptions : undefined,
      setup: presets
        ? async agentCtx => {
            await presets.mount(agentCtx)
          }
        : undefined,
    }
  }

  /**
   * Find a live agent that already owns the given session. Used after a plugin
   * reload when `retained` is empty but the host still holds the conversation
   * (for example because it is open in the DSH chat page).
   */
  adoptLiveAgent(agents, sessionId) {
    if (!agents) return null
    const matches = agent => {
      if (!agent) return false
      const id = agent.session?.id ?? agent.id
      return id === sessionId
    }
    try {
      const direct = agents.get?.(sessionId)
      const candidate = direct?.agent ?? direct
      if (matches(candidate)) return candidate
    } catch {
      // fall through to the registry listing
    }
    try {
      return (agents.list?.() ?? []).find(matches) ?? null
    } catch {
      return null
    }
  }

  /**
   * Return the live DSH mirror for a skill, re-creating it when missing. A user
   * may uninstall the mirrored skill from the DSH skill center, which would
   * otherwise force every audit to fall back to inlining the whole skill text.
   */
  ensureSkillMirror(skill) {
    const existing = findDshSkillMirror(skill)
    if (existing) return existing
    const result = syncSkillToDsh(skill)
    if (!result.synced) return null
    invalidateDshSkills(this.ctx)
    return findDshSkillMirror(skill) ?? { name: result.name, dir: result.dir }
  }

  /** 续跑发送前的静默确认窗口，给慢启动的恢复轮次留出时间。 */
  retryConfirmMs() {
    return 30_000
  }

  /**
   * 探测主对话当前是否空闲。whenIdle() 在空闲时会立即 resolve，
   * 运行中则持续等待；这里用短超时把“仍在运行”识别出来，
   * 避免续跑消息被 followup 排进待发送队列。
   */
  async agentIdleNow(entry, waitMs = 600) {
    const agent = entry?.handle?.agent
    if (!agent || typeof agent.whenIdle !== 'function') return true
    let timer = null
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), waitMs)
      timer.unref?.()
    })
    const idle = Promise.resolve()
      .then(() => agent.whenIdle())
      .then(() => 'idle', () => 'error')
    const result = await Promise.race([idle, timeout])
    if (timer) clearTimeout(timer)
    return result === 'idle'
  }

  /**
   * 主对话是否仍在运行。优先读取 Agent 状态；状态不可用时退回空闲探测。
   * 失败状态不算运行，便于兜底检查触发续跑。
   */
  async mainRunning(entry) {
    const status = entry?.handle?.agent?.status
    // 状态可能滞后：标记为 running 时再用短空闲探测确认一次，避免事件
    // 丢失后任务一直被认为在运行。
    if (status === 'running') return !(await this.agentIdleNow(entry))
    if (typeof status === 'string' && status) return false
    return !(await this.agentIdleNow(entry))
  }

  /** 取消尚未发送的续跑，用于确认主对话已自行恢复。 */
  cancelPendingRetry(entry) {
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
    entry.retrySeq = (entry.retrySeq ?? 0) + 1
    entry.progress.retry = null
  }

  /** Wait for the agent to become idle, then either continue or finish. */
  watchIdle(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    entry.handle.agent.whenIdle().then(
      () => this.handleIdle(runId),
      error => {
        const current = this.active.get(runId)
        if (!current) return
        current.error = String(error?.message ?? error)
        this.handleIdle(runId)
      },
    )
  }

  handleIdle(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    // Child liveness is re-queried asynchronously before deciding anything, so
    // overlapping idle events must not run the decision twice.
    if (entry.settling) {
      entry.settleAgain = true
      return
    }
    entry.settling = true
    entry.settleAgain = false
    const done = () => {
      const current = this.active.get(runId)
      if (!current) {
        // 运行可能在 settle 期间被暂停/收尾：清掉占用标记，避免恢复后
        // handleIdle 一直认为上一次 settle 还没结束而永久跳过。
        entry.settling = false
        entry.settleAgain = false
        return
      }
      current.settling = false
      if (current.settleAgain) {
        current.settleAgain = false
        this.handleIdle(runId)
      }
    }
    this.settleIdle(runId, entry).then(done, done)
  }

  async settleIdle(runId, entry) {
    if (!this.active.has(runId)) return
    if (entry.pauseRequested) {
      await this.settleStopChildren(entry)
      this.finish(runId, { paused: true })
      return
    }
    if (entry.cancelRequested) {
      await this.settleStopChildren(entry)
      this.finish(runId, { cancelled: true })
      return
    }
    // 自动重试次数已用尽：不再发新提醒，先等主对话与子 agent 全部失败或
    // 结束，再触发未完成检查收尾。
    if (entry.retryExhausted) {
      if (entry.error) this.cancelChildren(entry)
      await this.settleRetriesExhausted(runId, entry, {
        interrupted: !entry.error,
        error: entry.error,
      })
      return
    }
    // A failed parent turn cannot drive its children any further. Stop them
    // instead of waiting: a foreground child may never return, which would
    // otherwise postpone the automatic retry forever.
    if (entry.error) {
      this.cancelChildren(entry)
      this.scheduleRetry(runId, entry.error)
      return
    }
    // A pending retry owns the run; stale idle decisions must not interfere.
    if (entry.retryTimer) return
    const truncated = entry.maxTokens === true
    // The parent turn can end while child audit sessions are still working.
    // 输出被截断时只以主对话状态为准：子 agent 继续在后台审计，不能因为
    // 它们仍存活就永久阻塞续跑；其他情况仍等待子 agent 结束。
    if (entry.monitorChildren || entry.children?.size) {
      if (!truncated) {
        await this.refreshChildren(runId)
        if (!this.active.has(runId)) return
        if (this.hasPendingChildren(entry)) {
          entry.idleWaiting = true
          // Each waiting period needs its own quiet window: the previous 30
          // seconds no longer cover children that started after it.
          entry.quietChecked = false
          entry.progress.stage = '等待子 agent'
          entry.progress.note = this.pendingChildrenNote(entry)
          this.persistProgress(runId)
          this.startChildPoll(runId)
          return
        }
      } else if (entry.monitorChildren) {
        this.startChildPoll(runId)
      }
    }
    // 子 agent 与主对话都结束后，还要给宿主 30 秒确认窗口：子会话注册可能
    // 滞后，子 agent 返回后主对话也可能自己开始下一轮，此时都不能提醒。
    if (!entry.error && this.needsNudge(entry)) {
      if (!(await this.confirmQuiet(runId, entry))) return
      if (!this.active.has(runId)) return
      if (entry.pauseRequested || entry.cancelRequested) {
        this.handleIdle(runId)
        return
      }
    }
    // 输出达到上限：确认主对话已空闲后直接续跑；不再催促派发子 agent，
    // 避免把仍在运行的子 agent 重复创建一遍。
    if (entry.maxTokens) {
      if (entry.error) {
        this.cancelChildren(entry)
        this.scheduleRetry(runId, entry.error)
        return
      }
      if (this.isRunComplete(entry)) {
        this.finish(runId)
        return
      }
      this.scheduleRetry(runId, '主对话输出达到 token 上限', { interrupted: true, truncated: true })
      return
    }
    // The parent went idle while some types were never dispatched (for example
    // it stopped after the first batch). Nudge it to create the next batch
    // instead of ending the audit with unfinished types.
    if (!entry.error && entry.subagentAudit && this.remainingTypes(entry).length) {
      if (this.nudgeNextBatch(runId, entry)) return
    }
    // A turn error may also arrive while the checks above are awaiting; the
    // children of that failed turn are stopped before the retry.
    if (entry.error) {
      this.cancelChildren(entry)
      this.scheduleRetry(runId, entry.error)
      return
    }
    // A finished conversation without the final summary means the audit was cut
    // off; make one attempt to get the summary, otherwise mark it interrupted
    // so the user can continue from the same session.
    if (!this.isRunComplete(entry)) {
      if (this.nudgeSummary(runId, entry)) return
      // 未提交总结不属于输出截断，按失败重启机制处理。
      this.scheduleRetry(runId, '主对话已结束但未提交审计总结')
      return
    }
    this.finish(runId)
  }

  /** True when the idle parent still needs a dispatch or summary reminder. */
  needsNudge(entry) {
    if (entry.subagentAudit && this.remainingTypes(entry).length > 0) return true
    return !this.isRunComplete(entry)
  }

  /**
   * Delay reminders until the whole run has been quiet for 30 seconds, then
   * make sure the parent is not in the middle of a new turn and no child has
   * appeared in the meantime.
   */
  async confirmQuiet(runId, entry) {
    if (!entry.quietChecked) {
      entry.quietChecked = true
      this.armQuietCheck(runId, entry)
      entry.progress.stage = '收尾确认'
      entry.progress.note = '等待 30 秒，确认子 agent 已结束且主对话不再继续'
      this.persistProgress(runId)
      return false
    }
    // 输出达到上限后的判断只关心主对话是否已经重新运行：子 agent 可能
    // 仍在后台审计，不能因为它们存活就一直阻塞续跑。
    if (entry.maxTokens) {
      const running = await this.mainRunning(entry)
      if (!this.active.has(runId)) return false
      if (entry.pauseRequested || entry.cancelRequested) {
        this.handleIdle(runId)
        return false
      }
      if (running) {
        this.cancelPendingRetry(entry)
        entry.progress.stage = '继续审计'
        entry.progress.note = '检测到主对话仍在运行，已取消本次自动续跑'
        this.persistProgress(runId)
        this.watchIdle(runId)
        return false
      }
      return true
    }
    const agent = entry.handle?.agent
    if (typeof agent?.whenIdle !== 'function') return true
    // whenIdle() resolves immediately when the parent is idle, and otherwise
    // waits for the current turn to end, so a resumed parent is never nudged.
    try {
      await agent.whenIdle()
    } catch {
      // Real failures are reported through the turn/end path.
    }
    if (!this.active.has(runId)) return false
    if (entry.pauseRequested || entry.cancelRequested) {
      this.handleIdle(runId)
      return false
    }
    if (entry.monitorChildren || entry.children?.size) {
      await this.refreshChildren(runId)
      if (!this.active.has(runId)) return false
      if (this.hasPendingChildren(entry)) {
        entry.idleWaiting = true
        // The window was consumed by children that are still running; when
        // they end the next settle needs a fresh 30 seconds.
        entry.quietChecked = false
        entry.progress.stage = '等待子 agent'
        entry.progress.note = this.pendingChildrenNote(entry)
        this.persistProgress(runId)
        this.startChildPoll(runId)
        return false
      }
    }
    return true
  }

  armQuietCheck(runId, entry) {
    if (entry.quietTimer) clearTimeout(entry.quietTimer)
    entry.quietTimer = setTimeout(() => {
      entry.quietTimer = null
      this.handleIdle(runId)
    }, 30_000)
    entry.quietTimer.unref?.()
  }

  /** The audit is complete only after the main conversation submitted a summary. */
  isRunComplete(entry) {
    if (!String(entry.summary ?? '').trim()) return false
    if (entry.subagentAudit && this.remainingTypes(entry).length > 0) return false
    return true
  }

  /** Ask the idle main conversation once to submit the missing summary. */
  nudgeSummary(runId, entry) {
    if ((entry.summaryNudges ?? 0) >= 1) return false
    entry.summaryNudges = (entry.summaryNudges ?? 0) + 1
    entry.progress.stage = '等待总结'
    entry.progress.note = '主对话已结束但未提交审计总结，正在提醒提交'
    this.persistProgress(runId)
    try {
      entry.handle.agent.followup(entry.createUserMessage({
        content: [{
          type: 'text',
          text: `审计尚未完成收尾：请检查是否还有未审计的类型或未完成的 Skill 步骤；全部完成后必须调用 code_audit_submit_summary 提交本次审计总结，不要直接结束。${entry.conciseOutput ? ' 回复保持简短，只说明结论和下一步。' : ''}`,
        }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      entry.error = String(error?.message ?? error)
      this.handleIdle(runId)
      return true
    }
    // The reminder starts a new turn; require another quiet window before any
    // further reminder so overlapping idle events cannot double-send.
    entry.quietChecked = false
    this.watchIdle(runId)
    return true
  }

  /** Type names that are neither finished nor marked as failed. */
  remainingTypes(entry) {
    const names = []
    for (const [name, type] of entry.typeStates ?? []) {
      if (type.status !== 'done' && !type.final) names.push(name)
    }
    return names
  }

  /**
   * Ask the idle parent to launch the still-missing sub-agents. After a few
   * reminders the remaining types are marked failed so the run can end.
   */
  nudgeNextBatch(runId, entry) {
    const remaining = this.remainingTypes(entry)
    if (!remaining.length) return false
    if ((entry.nudges ?? 0) >= 3) {
      for (const name of remaining) {
        const type = entry.typeStates?.get(name)
        if (!type) continue
        // Not final: a breakpoint restart should retry these types again.
        type.status = 'failed'
        type.note = '主对话未继续创建子 agent'
      }
      entry.progress.stage = '意外中断'
      entry.progress.note = `主对话未继续创建子 agent：${remaining.join('、')}`
      this.syncTypes(entry)
      this.persistProgress(runId)
      // 未派发完子 agent 不属于输出截断，按失败重启机制处理。
      this.scheduleRetry(runId, `主对话未继续创建子 agent：${remaining.join('、')}`)
      return true
    }
    entry.nudges = (entry.nudges ?? 0) + 1
    const limit = entry.subagentConfig?.maxConcurrent ?? 3
    entry.progress.stage = '继续派发子 agent'
    entry.progress.note = `等待主对话创建剩余类型：${remaining.join('、')}`
    this.persistProgress(runId)
    try {
      entry.handle.agent.followup(entry.createUserMessage({
        content: [{
          type: 'text',
          text: `继续审计：以下漏洞类型尚未完成：${remaining.join('、')}。请立即按并发上限 ${limit} 创建这些类型的子 agent（不要重复已完成的类型），全部结束后再调用 code_audit_submit_summary。${entry.conciseOutput ? ' 回复保持简短，不要复述代码或工具结果。' : ''}`,
        }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      entry.error = String(error?.message ?? error)
      this.handleIdle(runId)
      return true
    }
    // Require a fresh quiet window before the next reminder.
    entry.quietChecked = false
    this.watchIdle(runId)
    return true
  }

  /** True while any child audit session is still running. */
  hasPendingChildren(entry) {
    for (const child of entry.children?.values() ?? []) {
      if (child.status === 'running') return true
    }
    return false
  }

  pendingChildrenNote(entry) {
    const running = this.countChildren(entry, 'running')
    return running ? `主对话已空闲，${running} 个子 agent 正在审计` : '主对话已空闲，等待子 agent 结束'
  }

  countChildren(entry, status) {
    let count = 0
    for (const child of entry.children?.values() ?? []) {
      if (child.status === status) count += 1
    }
    return count
  }

  /** Recompute the child counters stored on the run progress. */
  recountSubagents(entry) {
    if (!entry.children) return
    const stats = {
      total: entry.children.size,
      running: 0,
      done: 0,
      failed: 0,
      queued: 0,
      limit: entry.subagentConfig?.maxConcurrent ?? 0,
    }
    for (const child of entry.children.values()) {
      if (child.status === 'running') stats.running += 1
      else if (child.failed) stats.failed += 1
      else stats.done += 1
    }
    for (const type of entry.typeStates?.values() ?? []) {
      if (type.status === 'pending') stats.queued += 1
    }
    entry.progress.subagents = stats
  }

  /** Poll the DSH sub-agent service as a fallback for missed lifecycle events. */
  startChildPoll(runId) {
    const entry = this.active.get(runId)
    if (!entry || entry.childPoll) return
    entry.childPoll = setInterval(() => {
      this.syncChildren(runId).catch(() => {})
    }, 10_000)
    entry.childPoll.unref?.()
  }

  /** Re-read child liveness from the DSH sub-agent service. */
  async refreshChildren(runId) {
    const entry = this.active.get(runId)
    if (!entry) return false
    let children = null
    try {
      children = await this.ctx.subagents?.listChildren?.(entry.sessionId)
    } catch {
      children = null
    }
    if (Array.isArray(children)) {
      // listChildren only guarantees { id, activity }; do not filter on extra
      // fields such as kind, or live children would be treated as ended.
      const running = new Set(
        children
          .filter(child => child?.activity === 'running')
          .map(child => String(child.id ?? ''))
          .filter(id => id && id !== String(entry.sessionId)),
      )
      // The live registry is authoritative; a stale catalog entry must not
      // mark a child as ended while its Agent is still running.
      for (const childId of this.liveChildAgents(entry).map(agent => String(agent.id ?? ''))) {
        if (childId) running.add(childId)
      }
      for (const [childId, child] of entry.children) {
        if (child.status === 'running' && !running.has(childId)) {
          child.status = 'ended'
          this.childRuns.delete(childId)
        }
      }
      for (const childId of running) {
        if (entry.children.has(childId)) continue
        entry.children.set(childId, {
          status: 'running',
          failed: false,
          startedAt: nowIso(),
          lastActiveAt: nowIso(),
        })
        this.childRuns.set(childId, runId)
      }
      this.recountSubagents(entry)
      this.touchProgress(runId)
    }
    // Newer hosts removed listChildren; discover running children from the
    // live Agent registry so monitoring and cancellation still see them.
    const live = this.liveChildAgents(entry)
    for (const agent of live) {
      const childId = String(agent.id ?? '')
      if (!childId || childId === String(entry.sessionId) || entry.children.has(childId)) continue
      entry.children.set(childId, {
        status: 'running',
        failed: false,
        startedAt: nowIso(),
        lastActiveAt: nowIso(),
      })
      this.childRuns.set(childId, runId)
    }
    if (live.length) {
      this.recountSubagents(entry)
      this.touchProgress(runId)
    }
    // The watchdog also runs when listChildren is unavailable: silence is
    // measured from the child lifecycle events kept in memory.
    this.expireTimedOutChildren(runId, entry)
    return Array.isArray(children) || live.length > 0
  }

  /** Interrupt children that have been silent longer than the timeout. */
  expireTimedOutChildren(runId, entry) {
    const timeoutMs = this.subagentTimeoutMs()
    if (!timeoutMs) return
    const now = Date.now()
    for (const [childId, child] of entry.children) {
      if (child.status !== 'running') continue
      const last = Date.parse(child.lastActiveAt ?? child.startedAt ?? '')
      if (!Number.isFinite(last) || now - last <= timeoutMs) continue
      this.expireChild(runId, entry, childId, child, timeoutMs)
    }
  }

  /**
   * Stop a wedged child and treat it as failed so the run can move on. The
   * parent's pending sub-agent call returns with the interruption, after which
   * the usual type/summary checks decide what to do next.
   */
  expireChild(runId, entry, childId, child, timeoutMs) {
    const parentAgent = entry.handle?.agent
    const registry = this.agentsService()
    let interrupted = false
    try {
      const agent = registry?.get?.(childId)
      if (agent?.cancel) {
        agent.cancel({ kind: 'parent' })
        interrupted = true
      }
    } catch {
      interrupted = false
    }
    if (!interrupted) {
      try {
        this.ctx.subagents?.interrupt?.(childId, parentAgent
          ? { kind: 'ancestor', agent: parentAgent }
          : { kind: 'user' })
      } catch {
        // The child may already be gone; local state still moves on.
      }
    }
    child.status = 'ended'
    child.failed = true
    child.timedOut = true
    this.childRuns.delete(childId)
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
    entry.progress.stage = '子 agent 超时'
    entry.progress.note = `子 agent 超过 ${minutes} 分钟无活动，已中断并等待主对话处理`
    this.recountSubagents(entry)
    this.persistProgress(runId)
  }

  async syncChildren(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    await this.refreshChildren(runId)
    if (!this.active.has(runId)) return
    // Only re-check when the parent was already idle; otherwise this would
    // finish a run whose parent is still working.
    if (entry.idleWaiting) this.syncReportFile(entry.taskId)
    if (entry.idleWaiting && !this.hasPendingChildren(entry)) this.recheckIdle(runId)
  }

  recheckIdle(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    if (entry.childPoll) {
      clearInterval(entry.childPoll)
      entry.childPoll = null
    }
    entry.idleWaiting = false
    this.handleIdle(runId)
  }

  /** The run whose parent session is this agent. */
  runIdForParent(parent) {
    const sessionId = parent?.session?.id ?? parent?.id
    if (!sessionId) return undefined
    return this.sessionRuns.get(sessionId) ?? this.childRuns.get(sessionId)
  }

  /**
   * The run that owns a subagent lifecycle event. `info.parentSessionId` is the
   * durable direct creator and is present even when the host dispatches the
   * event without a live `parent` Agent.
   */
  runIdForSubagent(info, parent) {
    const parentSessionId = String(info?.parentSessionId ?? '')
    if (parentSessionId) {
      const mapped = this.sessionRuns.get(parentSessionId) ?? this.childRuns.get(parentSessionId)
      if (mapped) return mapped
    }
    return this.runIdForParent(parent)
  }

  /** Track a child audit session started by the parent audit agent. */
  onSubagentStart(info, parent) {
    const runId = this.runIdForSubagent(info, parent)
    if (!runId) return
    const entry = this.active.get(runId)
    const childId = String(info?.id ?? '')
    if (!childId) return
    if (!entry) {
      // A paused/cancelled run must not gain new children; stop them and the
      // turn that spawned them.
      const stopped = this.paused.get(runId)
      if (stopped) {
        this.cancelChild(stopped, childId)
        try {
          stopped.handle?.agent?.cancel({ kind: 'user' })
        } catch {
          // Agent may already be idle.
        }
      }
      return
    }
    if (entry.pauseRequested || entry.cancelRequested) {
      // The parent started another child while being paused/cancelled (for
      // example it retried a type after its children were interrupted). Kill
      // the child and abort the turn that created it.
      this.cancelChild(entry, childId)
      this.recountSubagents(entry)
      try {
        entry.handle?.agent?.cancel({ kind: 'user' })
      } catch {
        // Agent may already be idle.
      }
      this.touchProgress(runId)
      return
    }
    if (!entry.children.has(childId)) {
      entry.children.set(childId, {
        status: 'running',
        failed: false,
        startedAt: nowIso(),
        lastActiveAt: nowIso(),
      })
    }
    this.childRuns.set(childId, runId)
    this.recountSubagents(entry)
    if (entry.monitorChildren) {
      entry.progress.stage = '子 agent 审计'
      entry.progress.note = `${this.countChildren(entry, 'running')} 个子 agent 正在审计`
    }
    // A new child invalidates the previous quiet window, whether or not its
    // timer is still pending.
    entry.quietChecked = false
    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer)
      entry.quietTimer = null
      this.touchProgress(runId)
      this.handleIdle(runId)
      return
    }
    this.touchProgress(runId)
  }

  /** A child audit session ended; the run may now be ready to finish. */
  onSubagentEnd(info, parent) {
    const childId = String(info?.id ?? '')
    const runId = this.runIdForSubagent(info, parent) ?? this.childRuns.get(childId)
    if (!runId) return
    const entry = this.active.get(runId)
    this.childRuns.delete(childId)
    if (entry && childId) {
      const child = entry.children.get(childId) ?? { startedAt: nowIso() }
      child.status = 'ended'
      child.failed = isSubagentFailure(info)
      entry.children.set(childId, child)
      this.recountSubagents(entry)
      if (entry.monitorChildren) {
        entry.progress.note = child.failed
          ? '子 agent 失败结束，等待主对话处理'
          : `子 agent 完成，剩余 ${this.countChildren(entry, 'running')} 个`
      }
      this.touchProgress(runId)
      if (entry.idleWaiting && !this.hasPendingChildren(entry)) this.recheckIdle(runId)
    }
  }

  /** Live agent registry; some hosts expose it only through ctx.get(). */
  agentsService() {
    try {
      return this.ctx.get?.('agents') ?? this.ctx.agents
    } catch {
      return undefined
    }
  }

  /** True when the agent's creation chain reaches the audit session. */
  isChildAgent(agent, sessionId) {
    const target = String(sessionId ?? '')
    if (!agent || !target) return false
    const visited = new Set([String(agent.id ?? '')])
    let header = agent.session?.header
    while (header?.origin === 'subagent' && header.parentSession) {
      const parentId = String(header.parentSession)
      if (parentId === target) return true
      if (visited.has(parentId)) return false
      visited.add(parentId)
      let parent
      try {
        parent = this.agentsService()?.get?.(parentId)
      } catch {
        parent = undefined
      }
      if (!parent?.session) return false
      header = parent.session.header
    }
    return false
  }

  /** Running agents whose creation chain starts at this audit session. */
  liveChildAgents(entry) {
    const agents = this.agentsService()
    if (typeof agents?.list !== 'function') return []
    try {
      return agents.list().filter(agent =>
        agent?.status === 'running' && this.isChildAgent(agent, entry.sessionId),
      )
    } catch {
      return []
    }
  }

  /** Cancel every child of a run that has not already ended. */
  cancelChildren(entry) {
    if (!entry.children) return
    for (const [childId, child] of entry.children) {
      if (child.status === 'ended') continue
      this.cancelChild(entry, childId)
    }
    if (entry.monitorChildren) this.recountSubagents(entry)
  }

  /**
   * Cancel one child through the agent registry, falling back to the sub-agent
   * service. Local state is updated even when both channels fail.
   */
  cancelChild(entry, childId) {
    const parentAgent = entry.handle?.agent
    const registry = this.agentsService()
    let cancelled = false
    // One-shot and continuable children are both live agents, so cancelling
    // through the registry stops their current turn immediately.
    try {
      const agent = registry?.get?.(childId)
      if (agent?.cancel) {
        agent.cancel({ kind: 'parent' })
        cancelled = true
      }
    } catch {
      cancelled = false
    }
    if (!cancelled) {
      try {
        this.ctx.subagents?.interrupt?.(childId, parentAgent
          ? { kind: 'ancestor', agent: parentAgent }
          : { kind: 'user' })
      } catch {
        // A user-authorised interrupt does not need a live parent Agent.
        try {
          this.ctx.subagents?.interrupt?.(childId, { kind: 'user' })
        } catch {
          // Child may already be gone; nothing left to cancel.
        }
      }
    }
    let child = entry.children.get(childId)
    if (!child) {
      child = { status: 'running', failed: false, startedAt: nowIso(), lastActiveAt: nowIso() }
      entry.children.set(childId, child)
    }
    if (child.status !== 'ended') {
      child.status = 'cancelled'
      child.failed = true
    }
    this.childRuns.delete(childId)
  }

  /**
   * Child ids that are still running. Newer hosts removed the durable
   * `subagents.listChildren` catalog, so the live Agent registry is the
   * authoritative fallback.
   */
  async listRunningChildIds(entry) {
    const ids = new Set()
    try {
      const children = await this.ctx.subagents?.listChildren?.(entry.sessionId)
      if (Array.isArray(children)) {
        for (const child of children) {
          if (child?.activity !== 'running') continue
          const id = String(child.id ?? '')
          if (id && id !== String(entry.sessionId)) ids.add(id)
        }
      }
    } catch {
      // Catalog unavailable; the live registry below still covers children.
    }
    for (const agent of this.liveChildAgents(entry)) {
      const id = String(agent.id ?? '')
      if (id) ids.add(id)
    }
    return [...ids]
  }

  /**
   * Stop every child of a run before it is marked paused/cancelled. Children
   * the runner had not discovered yet are taken from the sub-agent service,
   * and cancellation is re-issued until the service reports no running child
   * or the confirmation window expires. Applies to prompt and Skill modes.
   */
  async stopChildren(entry, runId) {
    if (!entry.children) return
    const deadline = Date.now() + 3000
    for (;;) {
      const local = []
      for (const [childId, child] of entry.children) {
        if (child.status !== 'ended') local.push(childId)
      }
      const running = await this.listRunningChildIds(entry)
      const targets = new Set([...local, ...running])
      for (const childId of targets) this.cancelChild(entry, childId)
      // Cancel live descendants directly as well: the registry is the same
      // source DSH uses when it stops a session's sub-agents.
      for (const agent of this.liveChildAgents(entry)) {
        try {
          agent.cancel({ kind: 'parent' })
        } catch {
          // Already settled; nothing left to stop.
        }
      }
      if (entry.monitorChildren) this.recountSubagents(entry)
      if (!running.length || Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 400))
    }
    // Nothing may keep the paused/cancelled run waiting on a child.
    for (const child of entry.children.values()) {
      if (child.status !== 'running') continue
      child.status = 'cancelled'
      child.failed = true
    }
    if (entry.monitorChildren) this.recountSubagents(entry)
    // Interrupting children can make the parent process their aborted tool
    // results in a new turn; cancel it again so it cannot spawn a replacement.
    if (entry.pauseRequested || entry.cancelRequested) {
      try {
        entry.handle?.agent?.cancel({ kind: 'user' })
      } catch {
        // Agent may already be idle.
      }
    }
    this.persistProgress(runId)
  }

  /** Wait for the in-flight child cancellation before finalizing a run. */
  async settleStopChildren(entry) {
    if (!entry.stopChildren) return
    try {
      await entry.stopChildren
    } catch {
      // Local bookkeeping already marks the remaining children cancelled.
    }
    entry.stopChildren = null
  }

  /** Clear every timer a run owns, used when pausing/cancelling/finishing. */
  clearRunTimers(entry) {
    if (entry.childPoll) {
      clearInterval(entry.childPoll)
      entry.childPoll = null
    }
    if (entry.finishTimer) {
      clearTimeout(entry.finishTimer)
      entry.finishTimer = null
    }
    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer)
      entry.quietTimer = null
    }
  }

  /**
   * A wedged agent may never emit idle after cancel/pause, which left the run
   * "running" forever. Force-finalize it if the normal idle path is too slow.
   */
  scheduleForceFinish(entry, runId, options, delayMs = 5000) {
    if (entry.finishTimer) clearTimeout(entry.finishTimer)
    entry.finishTimer = setTimeout(() => {
      entry.finishTimer = null
      if (this.active.get(runId) !== entry) return
      // The parent may have started another turn while we were waiting for
      // idle; stop it so a paused/cancelled run cannot keep working.
      try {
        entry.handle?.agent?.cancel({ kind: 'user' })
      } catch {
        // Agent may already be idle.
      }
      this.finish(runId, options)
    }, delayMs)
    entry.finishTimer.unref?.()
  }

  /**
   * A model reply failed (timeout, network error, 5xx...). Keep the run alive
   * and send a "continue" message after the configured delay, up to the
   * configured number of recoveries; only then mark the run as failed.
   */
  scheduleRetry(runId, error, { interrupted = false, truncated = false } = {}) {
    const entry = this.active.get(runId)
    if (!entry) return
    // 只有输出达到上限才叫续跑；其他情况统一走失败重启机制。
    const label = truncated ? '自动续跑' : interrupted ? '自动继续' : '失败重启'
    // 同一运行只保留一个续跑定时器；重复排期时旧定时器必须作废。
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
    entry.retrySeq = (entry.retrySeq ?? 0) + 1
    const retrySeq = entry.retrySeq
    // The retry owns the run from here on; drop a pending quiet check so it
    // cannot fire a reminder while waiting for the retry.
    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer)
      entry.quietTimer = null
    }
    entry.quietChecked = false
    const limit = RetryCount(this.store.getSetting('llmRetryCount', this.config.llmRetryCount ?? 3))
    if (entry.retries >= limit) {
      // 次数用尽后不再立即收尾：先确认主对话与子 agent 都已失败或结束，
      // 仍未完成才进入「意外中断」的未完成检查收尾。
      entry.retryExhausted = true
      entry.retryExhaustedKind = truncated ? 'truncated' : interrupted ? 'interrupted' : 'failed'
      entry.retryExhaustedError = error
      this.settleRetriesExhausted(runId, entry, {
        interrupted,
        error: interrupted ? undefined : error,
      }).catch(() => {})
      return
    }
    const delay = RetryMinutes(
      this.store.getSetting('llmRetryDelayMinutes', this.config.llmRetryDelayMinutes ?? 5),
    )
    const next = entry.retries + 1
    entry.error = null
    const retryAt = new Date(Date.now() + delay * 60_000).toISOString()
    entry.progress.stage = truncated ? '等待续跑' : interrupted ? '等待自动继续' : '等待失败重启'
    entry.progress.note = `${delay > 0 ? `${delay} 分钟后` : '立即'}${label}（第 ${next}/${limit} 次）：${clip(error, 160)}`
    entry.progress.retry = { attempt: next, limit, at: retryAt, reason: clip(error, 200), interrupted, truncated }
    entry.progress.percent = Math.max(entry.progress.percent ?? 0, 10)
    this.persistProgress(runId)
    entry.retryTimer = setTimeout(async () => {
      const current = this.active.get(runId)
      if (!current || current !== entry) return
      current.retryTimer = null
      if (current.pauseRequested || current.cancelRequested) {
        this.finish(runId, current.pauseRequested ? { paused: true } : { cancelled: true })
        return
      }
      // 排期已被新的错误或恢复轮次取代，旧定时器不再发送。
      if (current.retrySeq !== retrySeq) return
      // 发送前状态检查：主对话必须已经空闲。报错后宿主可能已自行续跑，
      // 此时 followup 只会把消息排进待发送队列，必须跳过。
      const idle = await this.agentIdleNow(current)
      if (this.active.get(runId) !== current) return
      if (current.retrySeq !== retrySeq) return
      if (current.pauseRequested || current.cancelRequested) {
        this.finish(runId, current.pauseRequested ? { paused: true } : { cancelled: true })
        return
      }
      if (!idle) {
        current.progress.retry = null
        current.progress.stage = '继续审计'
        current.progress.note = '检测到主对话仍在运行，已跳过本次自动续跑'
        this.persistProgress(runId)
        this.watchIdle(runId)
        return
      }
      // 30 秒静默确认：宿主恢复轮次可能启动较慢，确认窗口内没有新的
      // 轮次或错误后才真正投递，避免消息被排进待发送队列。
      const action = truncated ? '续跑' : interrupted ? '继续' : '重启'
      current.progress.stage = `${action}确认`
      current.progress.note = `等待 30 秒，确认主对话没有自行${action}`
      this.persistProgress(runId)
      await new Promise(resolve => {
        const timer = setTimeout(resolve, this.retryConfirmMs())
        timer.unref?.()
      })
      if (this.active.get(runId) !== current) return
      if (current.retrySeq !== retrySeq) return
      if (current.pauseRequested || current.cancelRequested) {
        this.finish(runId, current.pauseRequested ? { paused: true } : { cancelled: true })
        return
      }
      // 确认期间如果又出现新的错误，交给新一轮重试，避免重复发送。
      if (current.error) {
        this.scheduleRetry(runId, current.error)
        return
      }
      // 确认期间已经提交总结说明审计已完成，不再补发续跑指令。
      if (this.isRunComplete(current)) {
        this.finish(runId)
        return
      }
      const stillIdle = await this.agentIdleNow(current)
      if (this.active.get(runId) !== current) return
      if (current.retrySeq !== retrySeq) return
      if (current.pauseRequested || current.cancelRequested) {
        this.finish(runId, current.pauseRequested ? { paused: true } : { cancelled: true })
        return
      }
      if (!stillIdle) {
        current.progress.retry = null
        current.progress.stage = '继续审计'
        current.progress.note = '等待 30 秒后检测到主对话仍在运行，已跳过本次自动续跑'
        this.persistProgress(runId)
        this.watchIdle(runId)
        return
      }
      if (current.error) {
        this.scheduleRetry(runId, current.error)
        return
      }
      if (this.isRunComplete(current)) {
        this.finish(runId)
        return
      }
      current.retries = next
      current.error = null
      current.maxTokens = false
      current.progress.retry = null
      current.progress.stage = '继续审计'
      current.progress.note = `${label}第 ${next}/${limit} 次（上次原因：${clip(error, 120)}）`
      this.persistProgress(runId)
      try {
        current.handle.agent.followup(current.createUserMessage({
          content: [{
            type: 'text',
            text: this.retryMessage(runId, current, { truncated }),
          }],
          source: { kind: 'user' },
        }))
      } catch (retryError) {
        current.error = String(retryError?.message ?? retryError)
        this.scheduleRetry(runId, current.error)
        return
      }
      this.watchIdle(runId)
    }, delay * 60_000)
    entry.retryTimer.unref?.()
  }

  /**
   * 自动重试次数用尽后的收尾判定：只有主对话和全部子 agent 都失败或结束，
   * 且审计仍未完成时，才触发未完成检查并落为「意外中断」；期间若已提交
   * 总结则按正常完成处理。
   */
  async settleRetriesExhausted(runId, entry, { interrupted = false, error } = {}) {
    if (entry.exhaustSettling) return
    entry.exhaustSettling = true
    try {
      // 耗尽类型以排期时记录的为准，避免调用方用当前 error 误判。
      const kind = entry.retryExhaustedKind
      const failed = kind === 'failed'
      const finalInterrupted = kind ? !failed : interrupted
      const finalError = failed ? entry.retryExhaustedError ?? error : error
      if (this.active.get(runId) !== entry) return
      if (entry.pauseRequested || entry.cancelRequested) {
        this.finish(runId, entry.pauseRequested ? { paused: true } : { cancelled: true })
        return
      }
      entry.progress.retry = null
      // 子 agent 仍在运行时不收尾，等它们全部失败或结束再重新判定。
      if (entry.monitorChildren || entry.children?.size) {
        await this.refreshChildren(runId)
        if (this.active.get(runId) !== entry) return
        if (this.hasPendingChildren(entry)) {
          entry.idleWaiting = true
          entry.quietChecked = false
          entry.progress.stage = '等待子 agent 收尾'
          entry.progress.note = this.pendingChildrenNote(entry)
          this.persistProgress(runId)
          this.startChildPoll(runId)
          return
        }
      }
      // 等待期间主对话可能被宿主恢复并正常结束了一轮（已清除重试耗尽
      // 状态），或又重新开始运行；这两种情况都不能按未完成收尾。
      if (!entry.retryExhausted) return
      if (!(await this.agentIdleNow(entry))) {
        this.watchIdle(runId)
        return
      }
      if (this.active.get(runId) !== entry) return
      if (!entry.retryExhausted || entry.pauseRequested || entry.cancelRequested) return
      // 主对话与子 agent 都已结束：期间提交了总结按完成收尾，否则做未完成检查。
      this.finish(runId, this.isRunComplete(entry)
        ? {}
        : finalError ? { error: finalError } : finalInterrupted ? { interrupted: true } : { error: '审计未完成' })
    } finally {
      entry.exhaustSettling = false
    }
  }

  /**
   * 兜底巡检：每 5 分钟扫描仍在运行的任务。主对话与全部子 agent 都已
   * 结束或失败时，已提交总结则收尾，否则触发自动继续/失败重启。
   */
  async checkStalledRuns() {
    if (this.stallBusy) return
    this.stallBusy = true
    try {
      for (const [runId, entry] of [...this.active.entries()]) {
        if (this.active.get(runId) !== entry) continue
        if (entry.pauseRequested || entry.cancelRequested) continue
        if (entry.retryTimer || entry.finishTimer || entry.quietTimer || entry.settling) continue
        if (entry.progress.retry) continue
        if (await this.mainRunning(entry)) continue
        if (this.active.get(runId) !== entry) continue
        if (entry.monitorChildren || entry.children?.size) {
          await this.refreshChildren(runId)
          if (this.active.get(runId) !== entry) continue
          if (this.hasPendingChildren(entry)) continue
        }
        if (this.active.get(runId) !== entry) continue
        if (entry.retryExhausted) {
          await this.settleRetriesExhausted(runId, entry, {
            interrupted: !entry.error,
            error: entry.error,
          })
          continue
        }
        if (this.isRunComplete(entry)) {
          this.finish(runId)
          continue
        }
        const truncated = !entry.error && entry.maxTokens === true
        this.scheduleRetry(
          runId,
          entry.error ?? (truncated ? '主对话输出达到 token 上限' : '兜底检查：主对话与子 agent 均已结束但审计未完成'),
          truncated ? { interrupted: true, truncated: true } : {},
        )
      }
    } finally {
      this.stallBusy = false
    }
  }

  /**
   * Build the "continue" message after the main conversation failed. In
   * sub-agent mode every unfinished type is re-queued: the restarted main
   * conversation relaunches those sub-agents. Types already reported as
   * failed stay failed and are not retried.
   */
  retryMessage(runId, entry, { truncated = false } = {}) {
    const base = truncated
      ? '继续。上一轮输出达到 token 上限被截断，请从中断处继续当前工作，不要重复已经完成或已经输出的内容，也不要重复创建正在运行的子 agent。全部类型完成后必须调用 code_audit_submit_summary 提交审计总结。'
      : '继续。上一次模型回复失败或中断，请从中断处继续完成审计任务，不要重复已经完成的工作。'
    const concise = entry.conciseOutput
      ? '\n\n回复保持简短：不要复述代码或工具结果，只汇报当前进度和下一步，长内容写入文件。'
      : ''
    // 输出截断只需要接着写，不能重置类型状态，否则会重复派发仍在运行的子 agent。
    if (truncated) return `${base}${concise}`
    if (!entry.subagentAudit || !entry.typeStates) return `${base}${concise}`
    const pending = []
    entry.nudges = 0
    for (const [name, type] of entry.typeStates) {
      if (type.status === 'done' || type.final) continue
      type.status = 'pending'
      type.note = ''
      pending.push(name)
    }
    this.syncTypes(entry)
    this.persistProgress(runId)
    if (pending.length === 0) return `${base}${concise}`
    return `${base}

主对话已重启，请重新为以下所有未完成类型创建前台子 agent 继续审计：${pending.join('、')}。已标记「审计失败」的类型不再重试。${concise}`
  }


  resolveSelection(task) {
    let preset = {}
    try {
      preset = this.resolveDefaultModel() ?? {}
    } catch {
      preset = {}
    }
    const configuredProvider = String(
      task.provider || this.store.getSetting('defaultProvider', this.config.defaultProvider ?? '') || '',
    ).trim()
    const configuredModel = String(
      task.model || this.store.getSetting('defaultModel', this.config.defaultModel ?? '') || '',
    ).trim()
    const provider = configuredProvider || String(preset.provider ?? '').trim()
    let model = configuredModel
    // Only borrow the host default model when it belongs to the same provider.
    if (!model && (!configuredProvider || String(preset.provider ?? '') === configuredProvider)) {
      model = String(preset.model ?? '').trim()
    }
    return { provider, model, reasoningEffort: preset.reasoningEffort }
  }

  /** Start a run for a task. Returns the run record. */
  async start(taskId, trigger = 'manual') {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error('审计任务不存在')
    if (!task.repo_path) throw new Error('审计任务缺少代码目录')
    if (this.isRunning(taskId)) throw new Error('该任务已有正在运行的审计')
    if (this.active.size >= this.limit()) throw new Error('已达到最大并发审计数，请稍后再试')
    // Starting again after a pause/interruption begins a brand new conversation.
    this.discardPaused(taskId)
    this.discardInterrupted(taskId)

    const auditMode = task.audit_mode === 'skill' ? 'skill' : 'prompts'
    const skill = auditMode === 'skill'
      ? (task.skill_id ? this.store.getSkill(task.skill_id) : undefined)
      : undefined
    const selectedPrompts = auditMode === 'skill'
      ? []
      : task.prompt_ids.map(id => this.store.getPrompt(id)).filter(prompt => prompt && prompt.enabled)
    if (auditMode === 'skill') {
      if (!skill) throw new Error('任务选择的审计 Skill 不存在，请编辑任务重新选择')
      if (!skill.enabled) throw new Error(`审计 Skill 已禁用：${skill.name}`)
    } else if (selectedPrompts.length === 0) {
      throw new Error('请先为任务选择至少一条启用的漏洞审计提示词')
    }
    const auditUnits = auditMode === 'skill' ? 1 : selectedPrompts.length
    const unitNames = auditMode === 'skill' ? [skill.name] : selectedPrompts.map(prompt => prompt.name)
    // Sub-agent audits are a prompt-mode capability; a Skill may still delegate
    // work on its own, which the runner monitors separately.
    const subagentAudit = auditMode === 'prompts' && Boolean(task.subagent_audit)
    const subagentConfig = this.subagentConfig()

    const run = this.store.createRun(taskId, trigger)
    const sessionId = randomUUID()
    const trajectoryPath = join(this.trajectoryDir, `${run.id}.jsonl`)
    writeFileSync(
      trajectoryPath,
      `${JSON.stringify({
        type: 'audit/run-start',
        time: nowIso(),
        data: { runId: run.id, taskId, taskName: task.name, repoPath: task.repo_path, trigger },
      })}\n`,
    )
    this.store.updateRun(run.id, { session_id: sessionId, trajectory_path: trajectoryPath })
    this.store.updateTask(taskId, { status: 'running', last_run_at: nowIso() })

    let handle
    try {
      const { createUserMessage, agents, presets, agentOptions, setup } = await this.prepareAgentEnv(task)
      handle = await agents.create({
        sessionId,
        meta: { cwd: task.repo_path, ...(presets ? { agentPreset: presets.defaultId } : {}) },
        agentOptions,
        setup,
      })
      const entry = this.buildEntry({
        handle,
        taskId,
        sessionId,
        auditMode,
        subagentAudit,
        promptNames: unitNames,
        createUserMessage,
        typeStates: subagentAudit
          ? new Map(unitNames.map(name => [name, { name, status: 'pending', final: false, note: '' }]))
          : null,
        conciseOutput: task.concise_output !== false,
        progress: {
          percent: 5,
          stage: '初始化',
          note: '已创建审计会话，等待 Agent 开始',
          prompt: '',
          done: 0,
          total: auditUnits,
          steps: 0,
          toolCalls: 0,
          findings: 0,
          types: subagentAudit
            ? unitNames.map(name => ({ name, status: 'pending', note: '' }))
            : [],
          subagents: {
            total: 0,
            running: 0,
            done: 0,
            failed: 0,
            queued: subagentAudit ? auditUnits : 0,
            limit: subagentConfig.maxConcurrent,
          },
          updatedAt: nowIso(),
        },
      })
      this.active.set(run.id, entry)
      this.sessionRuns.set(sessionId, run.id)
      this.persistProgress(run.id)

      // Skill mode prefers a native `/skill-name` invocation. Re-mirror first
      // when the mirror is missing (e.g. uninstalled via the DSH skill center),
      // otherwise the prompt has to carry the whole skill text inline.
      const skillMirror = auditMode === 'skill' ? this.ensureSkillMirror(skill) : null
      const message = createUserMessage({
        content: [{
          type: 'text',
          text: auditMode === 'skill'
            ? buildSkillAuditPrompt(task, skill, skillMirror)
            : buildAuditPrompt(task, selectedPrompts, { subagentAudit, subagentConfig }),
        }],
        source: { kind: 'user' },
      })
      handle.agent.followup(message)

      // Watch child sessions from the very beginning so a skill that delegates
      // work is never finalized while its sub-agents are still alive.
      if (entry.monitorChildren) this.startChildPoll(run.id)
      this.watchIdle(run.id)
    } catch (error) {
      // Drop any half-initialized entry so later runs are not blocked.
      const partial = this.active.get(run.id)
      if (partial) {
        if (partial.retryTimer) clearTimeout(partial.retryTimer)
        if (partial.progressTimer) clearTimeout(partial.progressTimer)
        this.active.delete(run.id)
        this.sessionRuns.delete(sessionId)
      }
      if (handle) {
        try {
          await handle.dispose()
        } catch {
          // ignore
        }
      }
      this.store.updateRun(run.id, {
        status: 'failed',
        finished_at: nowIso(),
        error: String(error?.message ?? error),
        progress: {
          percent: 0,
          stage: '失败',
          note: clip(error?.message ?? error, 300),
          done: 0,
          total: auditUnits,
          steps: 0,
          toolCalls: 0,
          findings: 0,
          updatedAt: nowIso(),
        },
      })
      this.store.updateTask(taskId, { status: 'failed' })
      throw error
    }

    return this.store.getRun(run.id)
  }

  /**
   * Pause a live run: stop the current model reply but keep the session so the
   * audit can continue from the interruption point later.
   */
  pause(runId) {
    const entry = this.active.get(runId)
    if (!entry) {
      this.finalizeOrphanRun(runId, {
        status: 'interrupted',
        note: '审计会话已失效，可尝试「继续」断点恢复或重新运行',
      })
      return
    }
    entry.pauseRequested = true
    entry.cancelRequested = false
    // Drop the "waiting for sub-agents" flag so a later resume cannot be
    // woken by a stale child-end event while the parent is still working.
    entry.idleWaiting = false
    this.clearRunTimers(entry)
    // Confirm every child stops before the run is recorded as paused.
    entry.stopChildren = this.stopChildren(entry, runId)
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
      entry.stopChildren.then(
        () => this.finish(runId, { paused: true }),
        () => this.finish(runId, { paused: true }),
      )
      return
    }
    try {
      entry.handle.agent.cancel({ kind: 'user' })
    } catch {
      // ignore
    }
    this.scheduleForceFinish(entry, runId, { paused: true }, 8000)
  }

  /** Continue a paused or interrupted run, reusing the original session. */
  async resume(runId) {
    const entry = this.paused.get(runId)
    if (entry) return this.resumePaused(runId, entry)
    return this.resumeInterrupted(runId)
  }

  /** Continue a paused run that still has its live agent in memory. */
  resumePaused(runId, entry) {
    if (this.active.size >= this.limit()) throw new Error('已达到最大并发审计数，请稍后再试')
    this.paused.delete(runId)
    this.sessionRuns.set(entry.sessionId, runId)
    this.active.set(runId, entry)
    entry.pauseRequested = false
    entry.cancelRequested = false
    entry.error = null
    entry.retries = 0
    entry.retryExhausted = false
    entry.retryExhaustedKind = null
    entry.retryExhaustedError = null
    // 让暂停前可能仍在“续跑确认”中的旧回调失效。
    entry.retrySeq = (entry.retrySeq ?? 0) + 1
    entry.idleWaiting = false
    entry.quietChecked = false
    // 暂停可能发生在 settle 过程中；恢复时必须清掉旧的占用标记，
    // 否则后续空闲事件会被误判为“上一次 settle 尚未结束”而一直跳过。
    entry.settling = false
    entry.settleAgain = false
    // A pause normally waits for this before finishing; drop any stale handle.
    entry.stopChildren = null
    entry.nudges = 0
    entry.summaryNudges = 0
    entry.progress.retry = null
    entry.progress.stage = '继续审计'
    entry.progress.note = '已从暂停点继续'
    entry.progress.updatedAt = nowIso()
    this.store.updateRun(runId, { status: 'running', finished_at: null, error: null, progress: entry.progress })
    this.store.updateTask(entry.taskId, { status: 'running' })
    const remaining = entry.subagentAudit ? this.remainingTypes(entry) : []
    // Skill 模式无法预知主对话要创建哪些子 agent，只做通用提醒。
    const skillHint = entry.auditMode === 'skill'
      ? '请检查是否还有未完成的子 agent 工作；如有，请重新创建子 agent 执行。'
      : ''
    const resumeText = `继续。上一次审计被用户暂停，请从中断处继续完成剩余的审计工作，不要重复已经完成的部分。${
      remaining.length ? `以下类型尚未完成，请为它们重新创建子 agent：${remaining.join('、')}。` : skillHint
    }`
    try {
      entry.handle.agent.followup(entry.createUserMessage({
        content: [{ type: 'text', text: resumeText }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      this.finish(runId, { error: String(error?.message ?? error) })
      throw error
    }
    if (entry.monitorChildren && this.hasPendingChildren(entry)) this.startChildPoll(runId)
    this.watchIdle(runId)
    return this.store.getRun(runId)
  }

  /**
   * Reload a persisted session and continue an unfinished audit in place.
   * Supports interrupted runs and failed runs whose conversation still exists.
   */
  async resumeInterrupted(runId) {
    const run = this.store.getRun(runId)
    if (!run) throw new Error('运行记录不存在')
    if (run.status !== 'interrupted' && run.status !== 'failed') {
      throw new Error('只有意外中断或失败的运行支持断点继续')
    }
    if (!run.session_id) throw new Error('该运行没有可恢复的审计会话，请重新运行')
    if (this.active.size >= this.limit()) throw new Error('已达到最大并发审计数，请稍后再试')
    const task = this.store.getTask(run.task_id)
    if (!task) throw new Error('审计任务不存在')
    if (this.isRunning(task.id)) throw new Error('该任务已有正在运行的审计，请先等待或取消')

    const auditMode = task.audit_mode === 'skill' ? 'skill' : 'prompts'
    const skill = auditMode === 'skill' && task.skill_id ? this.store.getSkill(task.skill_id) : undefined
    const selectedPrompts = auditMode === 'skill'
      ? []
      : task.prompt_ids.map(id => this.store.getPrompt(id)).filter(prompt => prompt && prompt.enabled)
    if (auditMode === 'skill' ? !skill : selectedPrompts.length === 0) {
      throw new Error('审计范围已变更（Skill 或提示词缺失），无法断点继续，请重新运行')
    }
    const unitNames = auditMode === 'skill' ? [skill.name] : selectedPrompts.map(prompt => prompt.name)
    const subagentAudit = auditMode === 'prompts' && Boolean(task.subagent_audit)

    const { createUserMessage, agents, agentOptions, setup } = await this.prepareAgentEnv(task)
    let handle
    // A finished or interrupted run keeps its session alive for the sidebar,
    // and that live agent still owns the session's write handle. Reuse it
    // directly instead of opening the session a second time (which raises
    // SessionAlreadyOwned).
    const retainedIndex = this.retained.findIndex(item => item.sessionId === run.session_id)
    if (retainedIndex >= 0) {
      const [retained] = this.retained.splice(retainedIndex, 1)
      handle = retained.handle
    } else {
      // 插件重载后 retained 为空，但宿主可能仍持有该会话的活 Agent（例如
      // 会话在对话页打开）。优先接管这个活 Agent，避免 resume 撞上写句柄。
      const live = this.adoptLiveAgent(agents, run.session_id)
      if (live) {
        handle = {
          agent: live,
          session: live.session ?? { id: run.session_id },
          dispose: () => live.dispose?.(),
        }
      }
    }
    if (!handle) {
      if (typeof agents.resume !== 'function') {
        throw new Error('当前 DSH 版本不支持断点继续，请重新运行')
      }
      // A retained handle that was just evicted may still be closing; the
      // write handle is released asynchronously, so retry that specific case.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          handle = await agents.resume({
            resumeSessionId: run.session_id,
            agentOptions,
            setup,
          })
          break
        } catch (error) {
          const message = String(error?.message ?? error)
          if (!message.includes('active write handle')) {
            throw new Error(`原审计会话无法恢复：${message}`)
          }
          if (attempt === 2) {
            throw new Error(
              '原审计会话无法恢复：会话仍被另一个活跃窗口占用（例如正在 DSH 对话页打开），请先关闭该会话后重试',
            )
          }
          await new Promise(resolve => setTimeout(resolve, 800))
        }
      }
    }

    const stored = run.progress ?? {}
    const storedTypes = Array.isArray(stored.types) ? stored.types : []
    const failedRun = run.status === 'failed'
    const progress = {
      ...stored,
      stage: '继续审计',
      note: failedRun
        ? '已从失败点继续，正在原会话恢复审计'
        : '已从意外中断点继续，正在原会话恢复审计',
      retry: null,
      updatedAt: nowIso(),
    }
    const entry = this.buildEntry({
      handle,
      taskId: run.task_id,
      sessionId: run.session_id,
      auditMode,
      subagentAudit,
      promptNames: unitNames.length ? unitNames : storedTypes.map(type => type?.name).filter(Boolean),
      createUserMessage,
      summary: stored.summarySubmitted ? (run.summary ?? '') : '',
      typeStates: subagentAudit
        ? new Map(storedTypes
          .filter(type => type?.name)
          .map(type => [type.name, {
            name: type.name,
            status: type.status === 'done' ? 'done' : type.status === 'failed' ? 'failed' : 'pending',
            final: Boolean(type.final),
            note: type.note ?? '',
          }]))
        : null,
      conciseOutput: task.concise_output !== false,
      progress,
    })
    this.active.set(runId, entry)
    this.sessionRuns.set(run.session_id, runId)
    this.store.updateRun(runId, { status: 'running', finished_at: null, error: null, progress })
    this.store.updateTask(task.id, { status: 'running' })

    const remaining = entry.subagentAudit ? this.remainingTypes(entry) : []
    const reason = failedRun && run.error
      ? `上一次审计因错误停止（${clip(run.error, 160)}）。`
      : '上一次审计因意外中断而停止。'
    const skillHint = entry.auditMode === 'skill'
      ? '请检查是否还有未完成的子 agent 工作；如有，请重新创建子 agent 执行。'
      : ''
    const conciseHint = task.concise_output !== false
      ? '\n回复保持简短：不要复述代码或工具结果，只汇报当前进度和下一步，长内容写入文件。'
      : ''
    const resumeText = `继续。${reason}请先核对已经完成的部分，再从断点继续，不要重复已完成的工作。${
      remaining.length ? `以下类型尚未完成，请为它们重新创建子 agent：${remaining.join('、')}。` : skillHint
    }全部完成后必须调用 code_audit_submit_summary 提交本次审计总结。${conciseHint}`
    try {
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: resumeText }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      this.finish(runId, { error: String(error?.message ?? error) })
      throw error
    }
    if (entry.monitorChildren) this.startChildPoll(runId)
    this.watchIdle(runId)
    return this.store.getRun(runId)
  }

  /** Newest resumable run of a task (interrupted or failed with a session). */
  resumableRun(taskId) {
    return this.store.listRuns(taskId, 200).find(run =>
      (run.status === 'interrupted' || run.status === 'failed') && run.session_id,
    )
  }

  /** Invalidate interrupted records when a task is started from scratch. */
  discardInterrupted(taskId) {
    for (const run of this.store.listRuns(taskId, 200)) {
      if (run.status !== 'interrupted') continue
      this.store.updateRun(run.id, {
        status: 'cancelled',
        finished_at: nowIso(),
        error: '已重新开始，原意外中断运行已作废',
        progress: {
          ...(run.progress ?? {}),
          stage: '已取消',
          note: '已重新开始，原意外中断运行已作废',
          retry: null,
          updatedAt: nowIso(),
        },
      })
    }
  }

  /** Drop a paused run so a fresh start can create a new conversation. */
  discardPaused(taskId) {
    for (const [runId, entry] of [...this.paused]) {
      if (entry.taskId !== taskId) continue
      this.paused.delete(runId)
      this.sessionRuns.delete(entry.sessionId)
      this.clearRunTimers(entry)
      this.cancelChildren(entry)
      try {
        entry.handle.dispose()
      } catch {
        // ignore
      }
      this.store.updateRun(runId, {
        status: 'cancelled',
        finished_at: nowIso(),
        error: '暂停后重新运行，已替换为新的审计会话',
        progress: {
          ...entry.progress,
          stage: '已取消',
          note: '暂停后重新运行，已替换为新的审计会话',
          updatedAt: nowIso(),
        },
      })
    }
  }

  /** Cancel an active run. */
  cancel(runId) {
    const paused = this.paused.get(runId)
    if (paused) {
      this.paused.delete(runId)
      this.sessionRuns.delete(paused.sessionId)
      this.clearRunTimers(paused)
      this.cancelChildren(paused)
      try {
        paused.handle.dispose()
      } catch {
        // ignore
      }
      this.finishPausedRecord(runId, paused, '运行已取消')
      return
    }
    const entry = this.active.get(runId)
    if (!entry) {
      // The plugin may have restarted while the record stayed "running"; the
      // session behind it no longer exists, so finalize the record directly.
      this.finalizeOrphanRun(runId, { status: 'cancelled', note: '运行已取消' })
      return
    }
    entry.cancelRequested = true
    entry.pauseRequested = false
    this.clearRunTimers(entry)
    // Confirm every child stops before the run is recorded as cancelled.
    entry.stopChildren = this.stopChildren(entry, runId)
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
      entry.stopChildren.then(
        () => this.finish(runId, { cancelled: true }),
        () => this.finish(runId, { cancelled: true }),
      )
      return
    }
    try {
      entry.handle.agent.cancel({ kind: 'user' })
    } catch {
      // ignore
    }
    this.scheduleForceFinish(entry, runId, { cancelled: true })
  }

  /** Record one session event into the run's trajectory JSONL. */
  onSessionEvent(session, event) {
    const parentRunId = this.sessionRuns.get(session.id)
    const childRunId = parentRunId ? undefined : this.childRuns.get(session.id)
    const runId = parentRunId ?? childRunId
    if (!runId) return
    const isChild = !parentRunId
    const entry = this.active.get(runId)
    if (!entry) return
    // Any child session event proves the child is still alive; the watchdog
    // measures silence, not total runtime.
    if (isChild) {
      const child = entry.children.get(session.id)
      if (child && child.status === 'running') child.lastActiveAt = nowIso()
    }
    const run = this.store.getRun(runId)
    if (!run?.trajectory_path) return
    try {
      appendFileSync(
        run.trajectory_path,
        `${JSON.stringify({ sessionId: session.id, child: isChild || undefined, seq: event.seq, time: event.time, type: event.type, data: event.data })}\n`,
      )
    } catch {
      // ignore
    }
    if (!isChild && event.type === 'assistant/message') {
      const text = extractMessageText(event.data?.message)
      if (text) entry.assistantText = text
    } else if (event.type === 'tool/call') {
      entry.progress.toolCalls += 1
      this.touchProgress(runId)
    } else if (event.type === 'step/end') {
      entry.progress.steps += 1
      if (!isChild && entry.progress.stage === '初始化') {
        entry.progress.stage = '代码探索'
        entry.progress.note = 'Agent 正在读取代码'
        entry.progress.percent = Math.max(entry.progress.percent ?? 0, 8)
      }
      this.touchProgress(runId)
    } else if (!isChild && event.type === 'turn/end') {
      const reason = event.data?.reason
      const reasonKind = String(typeof reason === 'string' ? reason : reason?.kind ?? '')
        .trim()
        .toLowerCase()
        .replace(/[_-]/g, '')
      if (reasonKind === 'error') {
        const message = String(reason.error?.message ?? 'Agent 运行失败').trim()
        entry.error = message
        entry.maxTokens = false
        entry.progress.stage = '失败'
        entry.progress.note = clip(message, 200)
        this.persistProgress(runId)
        // `whenIdle` resolves for failed turns too; idle handling decides
        // whether to auto-continue or fail the run.
      } else if (reasonKind === 'maxtokens') {
        // 输出 token 上限不是失败：标记本轮被截断，收尾时只检查主对话
        // 是否已重新运行，避免子 agent 仍在运行时无法触发续跑。
        entry.maxTokens = true
        entry.progress.stage = '输出达到上限'
        entry.progress.note = '主对话输出达到 token 上限，等待确认后继续'
        this.persistProgress(runId)
      } else {
        entry.maxTokens = false
        if (entry.retryTimer || entry.progress.retry || entry.retryExhausted) {
          // 主对话已经开启并正常结束了一轮，说明失败/中断状态已被宿主恢复。
          // 尚未发送的续跑指令必须作废，否则会排队并造成重复审计。
          // 递增 retrySeq 同时让“已到点、正在等空闲”的旧回调失效。
          if (entry.retryTimer) {
            clearTimeout(entry.retryTimer)
            entry.retryTimer = null
          }
          entry.retrySeq = (entry.retrySeq ?? 0) + 1
          entry.retryExhausted = false
          entry.retryExhaustedKind = null
          entry.retryExhaustedError = null
          entry.error = null
          entry.progress.retry = null
          entry.progress.stage = '继续审计'
          entry.progress.note = '主对话已恢复，已取消过期的自动续跑'
          this.persistProgress(runId)
        }
      }
    }
  }

  /** Mark progress as changed and flush it to SQLite at most once per second. */
  touchProgress(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    entry.progress.updatedAt = nowIso()
    if (entry.progressTimer) return
    entry.progressTimer = setTimeout(() => {
      entry.progressTimer = null
      this.persistProgress(runId)
    }, 900)
    entry.progressTimer.unref?.()
  }

  persistProgress(runId) {
    const entry = this.active.get(runId)
    if (!entry) return
    try {
      // Keep the persisted findings count in sync while the audit is still
      // waiting for sub-agents or before it finalizes.
      const findings = this.store.countFindingsForRun(runId)
      entry.progress.findings = findings
      this.store.updateRun(runId, { progress: { ...entry.progress }, findings_count: findings })
    } catch {
      // ignore
    }
  }

  /** Store progress reported by the audit agent during a run. */
  reportProgress(context, input) {
    const entry = this.active.get(context.runId)
    if (!entry) throw new Error('当前没有正在运行的审计')
    const progress = entry.progress
    const rawName = String(input.prompt_name ?? '').trim()
    const normalizedRaw = normalizePromptName(rawName)
    // Exact match first, then a normalized comparison. The containment
    // fallback picks the longest candidate so "SQL 注入" never shadows
    // "SQL 注入（盲注）".
    const matched = entry.promptNames.find(name => name === rawName) ??
      (normalizedRaw
        ? entry.promptNames.find(name => normalizePromptName(name) === normalizedRaw)
        : undefined) ??
      entry.promptNames
        .filter(name => {
          if (!normalizedRaw) return false
          const normalized = normalizePromptName(name)
          return normalized.includes(normalizedRaw) || normalizedRaw.includes(normalized)
        })
        .sort((a, b) => normalizePromptName(b).length - normalizePromptName(a).length)[0]
    const label = matched || rawName
    const type = matched && entry.typeStates ? entry.typeStates.get(matched) : undefined
    const status = input.status === 'done' ? 'done' : input.status === 'failed' ? 'failed' : 'started'

    if (status === 'done') {
      if (matched && !entry.donePrompts.includes(matched)) entry.donePrompts.push(matched)
      if (type) {
        type.status = 'done'
        type.note = clip(input.note, 200)
      }
      this.syncTypes(entry)
      progress.percent = Math.min(95, 10 + Math.round((progress.done / Math.max(progress.total, 1)) * 80))
      progress.stage = progress.done >= progress.total ? '汇总' : '类型审计'
      progress.prompt = progress.done >= progress.total ? '' : label
      progress.note = clip(input.note, 200) ||
        (progress.done >= progress.total ? '全部类型审计完成，正在生成总结' : `已完成：${label}`)
    } else if (status === 'failed') {
      if (type) {
        // The main conversation retries a failed sub-agent once on its own;
        // reporting `failed` means both attempts failed, so the type is final.
        type.status = 'failed'
        type.final = true
        type.note = clip(input.note, 200) || '两次子 agent 审计均失败'
      }
      progress.stage = '类型审计失败'
      progress.prompt = label
      progress.note = clip(input.note, 200) || `审计失败：${label}`
      this.syncTypes(entry)
      if (entry.idleWaiting && !this.hasPendingChildren(entry)) this.recheckIdle(context.runId)
    } else {
      if (type && !type.final) type.status = 'running'
      progress.stage = '类型审计'
      progress.prompt = label
      progress.note = clip(input.note, 200) || `正在审计：${label}`
      const base = 10 + Math.round((progress.done / Math.max(progress.total, 1)) * 80)
      progress.percent = Math.max(progress.percent ?? 0, Math.min(90, base))
      this.syncTypes(entry)
    }

    this.persistProgress(context.runId)
    return {
      percent: progress.percent,
      done: progress.done,
      total: progress.total,
      stage: progress.stage,
      note: progress.note,
      types: progress.types ?? [],
      subagents: progress.subagents ?? null,
      matched: matched ?? null,
      warning: matched ? null : `未匹配到任务中的类型，可用名称：${entry.promptNames.join('、')}`,
    }
  }

  /** Mirror the type state machine into the persisted progress payload. */
  syncTypes(entry) {
    if (!entry.typeStates) return
    const progress = entry.progress
    const values = [...entry.typeStates.values()]
    if (entry.subagentAudit) {
      progress.types = values.map(item => ({
        name: item.name,
        status: item.status,
        note: item.note,
        final: Boolean(item.final),
      }))
    }
    // Types marked as failed after both attempts count as finished work.
    progress.done = Math.max(
      entry.donePrompts.length,
      values.filter(item => item.status === 'done' || item.final).length,
    )
    progress.failedTypes = values.filter(item => item.final).map(item => item.name)
    this.recountSubagents(entry)
  }

  /** The active run for an agent (used by the submit tools). */
  contextForAgent(agent) {
    const sessionId = agent?.session?.id
    if (!sessionId) return undefined
    const runId = this.sessionRuns.get(sessionId)
    if (!runId) return undefined
    const run = this.store.getRun(runId)
    if (!run || run.status !== 'running') return undefined
    return { runId, taskId: run.task_id }
  }

  /** Store a finding submitted by the audit agent. */
  submitFinding(context, input) {
    const task = this.store.getTask(context.taskId)
    if (!task) throw new Error('任务不存在')
    const title = clip(input.title, 200)
    if (!title) throw new Error('漏洞标题不能为空')
    const filePath = String(input.file_path ?? '').replaceAll('\\', '/')
    const lineStart = Number.isFinite(Number(input.line_start)) ? Number(input.line_start) : null
    const lineEnd = Number.isFinite(Number(input.line_end)) ? Number(input.line_end) : lineStart
    const skill = task.audit_mode === 'skill' && task.skill_id ? this.store.getSkill(task.skill_id) : undefined
    const prompt = skill
      ? undefined
      : input.prompt_name
        ? this.store.getPromptByName(input.prompt_name)
        : undefined
    const promptId = skill ? null : prompt?.id ?? task.prompt_ids[0] ?? null
    const skillId = skill?.id ?? null
    const fingerprint = createHash('sha256')
      .update(`${context.taskId}|${filePath}|${lineStart ?? ''}|${title.toLowerCase()}`)
      .digest('hex')
      .slice(0, 24)
    const result = this.store.addFinding(context.taskId, {
      run_id: context.runId,
      prompt_id: promptId,
      skill_id: skillId,
      title,
      severity: input.severity,
      category: input.category || prompt?.category || skill?.category || '',
      file_path: filePath,
      line_start: lineStart,
      line_end: lineEnd,
      code_snippet: clip(input.code_snippet, 2000),
      description: String(input.description ?? ''),
      evidence: String(input.evidence ?? ''),
      recommendation: String(input.recommendation ?? ''),
      poc: clip(input.poc_request, 4000),
      fingerprint,
    })
    this.store.updateRun(context.runId, { findings_count: this.store.countFindingsForRun(context.runId) })
    const entry = this.active.get(context.runId)
    if (entry) {
      entry.progress.findings = this.store.countFindingsForRun(context.runId)
      this.touchProgress(context.runId)
    }
    return result
  }

  /** Store a report the agent formatted according to the task's Skill. */
  submitSkillReport(context, content) {
    const task = this.store.getTask(context.taskId)
    if (!task || task.audit_mode !== 'skill') throw new Error('只有 Skill 模式的审计任务可以提交 Skill 报告')
    const text = String(content ?? '').trim()
    if (!text) throw new Error('Skill 报告内容不能为空')
    this.store.updateRun(context.runId, { skill_report: clip(text, 200000) })
    const entry = this.active.get(context.runId)
    if (entry) {
      entry.progress.stage = '报告'
      entry.progress.percent = Math.max(entry.progress.percent ?? 0, 98)
      entry.progress.note = '已提交 Skill 报告，等待会话结束'
      this.persistProgress(context.runId)
    }
  }

  /** Store the agent's run summary. */
  submitSummary(context, summary) {
    const entry = this.active.get(context.runId)
    if (entry) {
      entry.summary = String(summary ?? '')
      entry.progress.stage = '汇总'
      entry.progress.percent = Math.max(entry.progress.percent ?? 0, 95)
      entry.progress.note = '已提交审计总结，等待会话结束'
      // Distinguish a formal summary from the assistant text that finish()
      // stores for display, so breakpoint resume does not treat a partial
      // answer as a completed audit.
      entry.progress.summarySubmitted = true
      this.persistProgress(context.runId)
    }
    this.store.updateRun(context.runId, { summary: clip(summary, 4000) })
  }

  /** Write the current markdown report snapshot into the data directory. */
  syncReportFile(taskId) {
    if (!taskId) return
    try {
      const task = this.store.getTask(taskId)
      if (!task) return
      const report = buildTaskReport(this.store, taskId, 'markdown', {
        type: task.audit_mode === 'skill' ? 'skill' : 'standard',
      })
      writeFileSync(join(this.reportsDir, report.filename), report.content)
    } catch {
      // Report archival is best-effort; the console can still export on demand.
    }
  }

  finish(runId, { error, cancelled = false, paused = false, interrupted = false } = {}) {
    const entry = this.active.get(runId)
    if (!entry) return
    this.active.delete(runId)
    entry.idleWaiting = false
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    if (entry.progressTimer) clearTimeout(entry.progressTimer)
    this.clearRunTimers(entry)
    if (!paused && (cancelled || entry.cancelRequested || error || entry.error)) this.cancelChildren(entry)

    const run = this.store.getRun(runId)
    if (!run) return
    const findingsCount = this.store.countFindingsForRun(runId)
    const failure = error ?? entry.error
    const status = paused
      ? 'paused'
      : cancelled || entry.cancelRequested
        ? 'cancelled'
        : failure
          ? 'failed'
          : interrupted
            ? 'interrupted'
            : 'completed'
    const progress = {
      ...entry.progress,
      retry: null,
      done: Math.max(entry.donePrompts.length, entry.progress.done ?? 0),
      findings: findingsCount,
      percent: status === 'completed' ? 100 : entry.progress.percent ?? 0,
      stage: status === 'paused'
        ? '已暂停'
        : status === 'failed'
          ? '失败'
          : status === 'cancelled'
            ? '已取消'
            : status === 'interrupted'
              ? '意外中断'
              : '完成',
      note: clip(
        status === 'paused'
          ? '已暂停，点击「继续」可从中断点继续审计'
          : status === 'interrupted'
            ? '主对话已结束但审计未完成，可在原会话断点继续'
            : failure || (status === 'cancelled' ? '运行已取消' : '审计完成'),
        300,
      ),
      updatedAt: nowIso(),
    }
    if (progress.subagents) {
      progress.subagents = {
        ...progress.subagents,
        running: paused ? progress.subagents.running : 0,
        queued: 0,
      }
    }

    if (paused) {
      entry.pauseRequested = false
      entry.error = null
      this.paused.set(runId, entry)
    } else {
      this.sessionRuns.delete(entry.sessionId)
    }

    this.store.updateRun(runId, {
      status,
      finished_at: paused ? null : nowIso(),
      findings_count: findingsCount,
      summary: clip(entry.summary || entry.assistantText, 4000),
      error: failure ? clip(failure, 1000) : null,
      progress,
    })

    const task = this.store.getTask(run.task_id)
    if (task) {
      if (paused) {
        this.store.updateTask(task.id, { status: 'paused' })
      } else if (task.schedule_type !== 'manual' && task.enabled) {
        const next = rescheduleAfterRun(task)
        this.store.updateTask(task.id, {
          ...next,
          status: status === 'interrupted' ? 'interrupted' : next.next_run_at ? 'scheduled' : status,
        })
      } else {
        this.store.updateTask(task.id, { status, next_run_at: null })
      }
    }

    // Keep the exported report in sync with the findings recorded up to the
    // last moment, including interrupted runs.
    this.syncReportFile(run.task_id)

    try {
      appendFileSync(
        run.trajectory_path ?? '',
        `${JSON.stringify({
          type: 'audit/run-end',
          time: nowIso(),
          data: { runId, status, findingsCount, summary: clip(entry.summary || entry.assistantText, 2000) },
        })}\n`,
      )
    } catch {
      // ignore
    }

    if (paused) return
    // 意外中断也保留活会话：侧边栏继续显示该会话，点击「继续」时可直接复用
    // 这个句柄，不必再调用 agents.resume()，从而避开写句柄占用冲突。
    this.retainSession(entry, task, run)
  }

  /**
   * Finalize a persisted run whose in-memory session no longer exists (plugin
   * restarted, host crashed). Without this the record stays "running" forever
   * and every cancel/pause attempt fails.
   */
  finalizeOrphanRun(runId, { status = 'cancelled', note = '运行已结束' } = {}) {
    const run = this.store.getRun(runId)
    if (!run) return false
    if (run.status !== 'running' && run.status !== 'paused') return false
    if (this.active.has(runId) || this.paused.has(runId)) return false
    const progress = {
      ...(run.progress ?? {}),
      stage: status === 'paused'
        ? '已暂停'
        : status === 'failed'
          ? '失败'
          : status === 'interrupted'
            ? '意外中断'
            : '已取消',
      note,
      retry: null,
      updatedAt: nowIso(),
    }
    if (progress.subagents) progress.subagents = { ...progress.subagents, running: 0, queued: 0 }
    this.store.updateRun(runId, {
      status,
      finished_at: status === 'paused' ? null : nowIso(),
      error: status === 'failed' || status === 'interrupted' ? note : null,
      progress,
    })
    const task = this.store.getTask(run.task_id)
    if (task) {
      if (status === 'paused') {
        this.store.updateTask(task.id, { status: 'paused' })
      } else if (task.schedule_type !== 'manual' && task.enabled) {
        const next = rescheduleAfterRun(task)
        this.store.updateTask(task.id, {
          ...next,
          status: status === 'interrupted' ? 'interrupted' : next.next_run_at ? 'scheduled' : status,
        })
      } else {
        this.store.updateTask(task.id, { status, next_run_at: null })
      }
    }
    return true
  }

  /** Mark running records left over from a previous process as interrupted. */
  reconcileOrphanedRuns() {
    let runs = []
    try {
      runs = this.store.activeRuns()
    } catch {
      return 0
    }
    let count = 0
    for (const run of runs) {
      if (this.active.has(run.id) || this.paused.has(run.id)) continue
      if (this.finalizeOrphanRun(run.id, {
        status: 'interrupted',
        note: '检测到审计意外中断，可点击「继续」在原会话断点恢复',
      })) count += 1
    }
    return count
  }

  /** Close the record of a paused run that was cancelled instead of resumed. */
  finishPausedRecord(runId, entry, note) {
    this.store.updateRun(runId, {
      status: 'cancelled',
      finished_at: nowIso(),
      error: note,
      progress: {
        ...entry.progress,
        stage: '已取消',
        note,
        updatedAt: nowIso(),
      },
    })
    const run = this.store.getRun(runId)
    const task = run ? this.store.getTask(run.task_id) : null
    if (!task) return
    // 与运行中取消保持一致：定时任务只取消本次运行，保留后续计划。
    if (task.schedule_type !== 'manual' && task.enabled) {
      const next = rescheduleAfterRun(task)
      this.store.updateTask(task.id, { ...next, status: next.next_run_at ? 'scheduled' : 'cancelled' })
    } else {
      this.store.updateTask(task.id, { status: 'cancelled', next_run_at: null })
    }
  }

  /**
   * Keep the finished session alive: the client sidebar lists live sessions,
   * so disposing it removes the conversation from the menu panel. Rename it to
   * "<task name> · <time>" before retaining it.
   */
  retainSession(entry, task, run) {
    const session = entry.handle?.agent?.session ?? entry.handle?.session
    if (session) {
      const title = sessionTitle(task?.name, run?.started_at)
      try {
        const titles = this.ctx.get?.('sessionTitle') ?? this.ctx.sessionTitle
        const result = titles?.rename?.(session, title)
        if (result?.catch) result.catch(() => {})
      } catch {
        // Title is best-effort; keep the conversation even if renaming fails.
      }
    }
    this.retained.push({ sessionId: entry.sessionId, handle: entry.handle })
    while (this.retained.length > this.maxRetained) {
      const oldest = this.retained.shift()
      try {
        oldest.handle.dispose()
      } catch {
        // ignore
      }
    }
  }

  /** Dispose every live agent; called on plugin unload. */
  dispose() {
    if (this.stallTimer) {
      clearInterval(this.stallTimer)
      this.stallTimer = null
    }
    // 插件卸载时运行记录会转为中断，任务状态必须同步；否则重载后任务页
    // 会一直停留在「运行中 / 已暂停」，暂停与取消都无法真正收尾。
    const markTaskInterrupted = runId => {
      const run = this.store.getRun(runId)
      const task = run ? this.store.getTask(run.task_id) : null
      if (!task) return
      if (task.schedule_type !== 'manual' && task.enabled) {
        const next = rescheduleAfterRun(task)
        this.store.updateTask(task.id, { ...next, status: 'interrupted' })
      } else {
        this.store.updateTask(task.id, { status: 'interrupted', next_run_at: null })
      }
    }
    for (const [runId, entry] of this.active) {
      if (entry.retryTimer) clearTimeout(entry.retryTimer)
      if (entry.progressTimer) clearTimeout(entry.progressTimer)
      this.clearRunTimers(entry)
      this.cancelChildren(entry)
      try {
        entry.handle.agent.cancel({ kind: 'disposed' })
      } catch {
        // ignore
      }
      try {
        entry.handle.dispose()
      } catch {
        // ignore
      }
      this.store.updateRun(runId, {
        status: 'interrupted',
        finished_at: nowIso(),
        error: '插件已卸载，审计意外中断；可点击「继续」在原会话断点恢复',
        progress: {
          ...entry.progress,
          stage: '意外中断',
          note: '插件已卸载，审计意外中断，可断点继续',
          retry: null,
          updatedAt: nowIso(),
        },
      })
      markTaskInterrupted(runId)
    }
    this.active.clear()
    for (const [runId, entry] of this.paused) {
      this.clearRunTimers(entry)
      this.cancelChildren(entry)
      try {
        entry.handle.dispose()
      } catch {
        // ignore
      }
      this.store.updateRun(runId, {
        status: 'interrupted',
        finished_at: nowIso(),
        error: '插件已卸载，暂停的审计已意外中断；可点击「继续」在原会话断点恢复',
        progress: {
          ...entry.progress,
          stage: '意外中断',
          note: '插件已卸载，暂停的审计已意外中断，可断点继续',
          retry: null,
          updatedAt: nowIso(),
        },
      })
      markTaskInterrupted(runId)
    }
    this.paused.clear()
    for (const item of this.retained) {
      try {
        item.handle.dispose()
      } catch {
        // ignore
      }
    }
    this.retained = []
    this.sessionRuns.clear()
    this.childRuns.clear()
  }
}

/** Auto-continue delay in minutes, clamped to the 24h ceiling. */
function RetryMinutes(value) {
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes <= 0) return 0
  return Math.min(1440, Math.floor(minutes))
}

/** How many times a failed model reply may be auto-continued. */
function RetryCount(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(100, Math.floor(count))
}

/** Concurrent sub-agent limit for one parent conversation. */
function Concurrency(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count <= 0) return 1
  return Math.min(20, Math.floor(count))
}

/** Whether a child session ended because of an error rather than success. */
function isSubagentFailure(info) {
  const reason = info?.stopReason ?? info?.lastAssistantMessage?.stopReason
  if (typeof reason === 'string' && reason) return reason !== 'completed'
  return /error|fail|abort|timeout|interrupt/i.test(String(reason?.kind ?? reason?.type ?? reason?.reason ?? ''))
}

/** Session titles are limited to 120 bytes in the client. */
function clipBytes(text, maxBytes) {
  let result = ''
  for (const char of String(text)) {
    if (Buffer.byteLength(result + char, 'utf8') > maxBytes) break
    result += char
  }
  return result
}

function sessionTitle(name, startedAt) {
  const date = new Date(startedAt || Date.now())
  const pad = value => String(value).padStart(2, '0')
  const suffix = Number.isNaN(date.getTime())
    ? ''
    : ` · ${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  const base = String(name ?? '').trim() || '代码审计'
  return `${clipBytes(base, Math.max(12, 120 - Buffer.byteLength(suffix))) || '代码审计'}${suffix}`
}

function extractMessageText(message) {
  if (!message) return ''
  const content = message.content
  if (Array.isArray(content)) {
    return content
      .filter(block => block?.type === 'text')
      .map(block => String(block.text ?? ''))
      .join('\n')
      .trim()
  }
  return typeof content === 'string' ? content.trim() : ''
}

/** Compose the single audit instruction sent to the new agent session. */
export function buildAuditPrompt(task, prompts, options = {}) {
  const sections = prompts.map((prompt, index) => {
    const label = `${index + 1}. ${prompt.name}（分类：${prompt.category || '未分类'}，默认级别：${prompt.default_severity}）`
    return `### ${label}\n${prompt.content.trim()}`
  })
  const subagentAudit = Boolean(options.subagentAudit)
  const config = options.subagentConfig ?? {}
  const limit = Number(config.maxConcurrent) || 3
  const conciseOutput = task.concise_output !== false
  const progressSection = subagentAudit
    ? `# 子 agent 分工（必须遵守）
- 本次开启多子 agent 审计：每个漏洞类型单独创建 1 个子 agent 审计，不要由主对话自己逐个类型审计。
- 使用 DSH 的 \`dsh-tool-subagent\` 工具以**前台**方式创建子 agent（不要使用 run_in_background / continuable 等后台模式），主对话保持运行并等待其返回。
- 并发上限 ${limit}：同一时间最多同时运行 ${limit} 个子 agent；超出的类型排队。每批子 agent 返回后必须立即创建下一批，直到所有类型都创建过，不要提前结束或提交总结。
- 每个子 agent 的指令必须写明：只审计指定的那一种漏洞类型、只读访问代码、使用相对路径、返回「发现的问题列表 + 审计结论」，并且**不得调用 code_audit_* 插件工具**（所有上报由主对话统一完成）。${conciseOutput ? '\n- 精简输出已开启：要求每个子 agent 只回传简短的问题列表和结论，不要回传文件全文或大段代码。' : ''}
- 主对话负责统一上报：创建子 agent 前调用 \`code_audit_report_progress\`，prompt_name 为该类型名称，status 为 started；子 agent 成功返回后再次调用，status 为 done。
- 子 agent 失败重试由主对话负责：某个类型的子 agent 失败后，立即重新创建该类型的子 agent 重试一次，不要重试其他已完成的类型。
- 同一类型两次子 agent 均失败时，调用 \`code_audit_report_progress\` 上报该类型 status 为 failed，note 用一句话说明失败原因；该类型在审计报告中会被标记为「审计失败」，不要再次重试。
- 若主对话自身失败后被重启，请重新为所有未完成类型创建子 agent；已上报「审计失败」的类型不再重试。
- 全部类型结束后调用 \`code_audit_submit_summary\`，并在总结中列出审计失败的类型。`
    : `# 审计方式（必须遵守）
- 本次未开启多子 agent 审计：全部类型由你（主对话）独立完成，禁止创建任何子 agent，禁止使用 \`dsh-tool-subagent\` 或后台 / continuable 会话。
- 按上面的顺序逐个类型审计，不要跳过。
- 开始审计某个类型前，调用工具 \`code_audit_report_progress\`，参数 prompt_name 为该类型名称，status 为 started。
- 完成该类型（无论是否发现问题）后再次调用，status 为 done，note 用一句话说明结果，例如"已检查 12 个文件，未发现符合条件的问题"。
- 全部类型完成后调用 \`code_audit_submit_summary\`。`

  return `你是一名资深代码安全审计工程师，正在执行一个自动化的代码审计任务。

# 任务信息
- 任务名称：${task.name}
- 审计目录：${task.repo_path}
- 任务说明：${task.description || '（无）'}

# 审计范围约束
- 只审计下面列出的漏洞类型。未列出的漏洞类型一律不审计、不报告。
- 必须使用只读方式查看代码，禁止修改、创建、删除仓库中的任何文件，禁止执行会产生副作用的命令。
- 所有文件路径使用相对审计目录的路径，禁止使用绝对路径。
- 只报告有明确代码证据的问题；不确定、无法定位到具体代码的猜测不要上报。

${conciseOutput ? `${CONCISE_OUTPUT_RULES}\n\n` : ''}# 本次启用的漏洞审计提示词
${sections.join('\n\n')}

${progressSection}

# 上报方式（必须遵守）
每确认一个漏洞，调用工具 \`code_audit_submit_finding\`，参数含义：
- title：简短明确的漏洞标题
- severity：critical / high / medium / low / info 之一
- category：漏洞分类
- file_path：相对路径
- line_start / line_end：证据代码所在行号（整数）
- code_snippet：关键代码片段（不超过 20 行）
- description：漏洞成因与影响
- evidence：可复现的触发路径或数据流（source → sink）
- recommendation：具体修复建议
- poc_request：可利用漏洞必须提供 PoC 请求包示例。包含（1）原始 HTTP 请求：请求行、Host、必要的 Cookie/Token/Content-Type 等 Header、Body；（2）一条把同一请求写成可直接执行的 curl 命令。仅当漏洞无法通过 HTTP 触发（如本地条件、需依赖内部状态）时留空，并在 evidence 中说明复现步骤。
- prompt_name：命中的审计提示词名称（例如 "${prompts[0]?.name ?? ''}"）

全部审计完成后，调用工具 \`code_audit_submit_summary\` 输出本次审计总结：已覆盖的漏洞类型、发现数量、未发现问题的类型及原因。
如果本次没有任何发现，也必须调用 \`code_audit_submit_summary\` 说明"未发现符合条件的问题"，不要直接结束。`
}

/** Compose the audit instruction for a task driven by a code audit Skill. */
export function buildSkillAuditPrompt(task, skill, mirror = null) {
  const native = Boolean(mirror?.name)
  const conciseOutput = task.concise_output !== false
  const skillSection = native
    ? `# Skill 调用（必须遵守）
本次任务使用 DSH 原生 Skill：/${mirror.name}
该 Skill 的 SKILL.md 正文由 DSH 加载；其中提到的 references/ 文件请按需读取 ${mirror.dir} 下的对应路径，不要跳过。
如果 DSH 未自动加载该 Skill，请直接读取 ${join(mirror.dir, 'SKILL.md')} 作为审计规定。`
    : `# Skill 规定（必须遵守）
${skillPromptContent(skill) || '（该 Skill 未提供具体审计规定）'}`
  const callLine = native ? `/${mirror.name}\n\n` : ''

  return `${callLine}你是一名资深代码安全审计工程师，正在按照指定的审计 Skill 执行一个自动化的代码审计任务。

# 任务信息
- 任务名称：${task.name}
- 审计目录：${task.repo_path}
- 任务说明：${task.description || '（无）'}

# 审计 Skill
- 名称：${skill.name}
- 分类：${skill.category || '未分类'}
- 说明：${skill.description || '（无）'}

${skillSection}

# 审计要求的优先级（必须遵守）
- 该 Skill 是本任务的唯一权威：审计范围、检查项、判定标准、执行步骤、工具用法、报告格式与产出位置全部严格按 Skill 执行；Skill 未要求的内容不要审计、不要报告。
- 本插件只提供附加能力（进度上报、漏洞记录、报告归档 / 导出），不得改变、简化、跳过或削弱 Skill 的任何审计要求、步骤与技巧；两者冲突时以 Skill 为准。
- Skill 要求写入文件时（例如把报告写入被审计项目的 \`reports/\`、生成清单或 PoC 文件），按 Skill 要求创建这些文件，这是只读约束的唯一例外，不得因为插件而省略该产出。
- Skill 未要求写入的场景，仍以只读方式查看代码，不要修改仓库中的其他文件，不要执行会产生副作用的命令。
- 所有文件路径使用相对审计目录的路径，禁止使用绝对路径。
- 只报告有明确代码证据的问题；不确定、无法定位到具体代码的猜测不要上报。

${conciseOutput ? `${SKILL_CONCISE_OUTPUT_RULES}\n\n` : ''}# 进度上报（附加能力，不影响 Skill 流程）
- 按 Skill 规定的流程审计；在不打断 Skill 步骤的前提下，开始前调用工具 \`code_audit_report_progress\`，参数 prompt_name 为 "${skill.name}"，status 为 started。
- 审计完成后再次调用，status 为 done，note 用一句话说明结果，例如"已检查 18 个文件，发现 2 个问题"。

# 漏洞记录（附加能力，不改变 Skill 判定）
每确认一个漏洞，调用工具 \`code_audit_submit_finding\`，参数含义：
- title：简短明确的漏洞标题
- severity：critical / high / medium / low / info 之一
- category：漏洞分类
- file_path：相对路径
- line_start / line_end：证据代码所在行号（整数）
- code_snippet：关键代码片段（不超过 20 行）
- description：漏洞成因与影响
- evidence：可复现的触发路径或数据流（source → sink）
- recommendation：具体修复建议
- poc_request：可利用漏洞必须提供 PoC 请求包示例。包含（1）原始 HTTP 请求：请求行、Host、必要的 Cookie/Token/Content-Type 等 Header、Body；（2）一条把同一请求写成可直接执行的 curl 命令。仅当漏洞无法通过 HTTP 触发（如本地条件、需依赖内部状态）时留空，并在 evidence 中说明复现步骤。
- prompt_name：Skill 模式下无需填写。

# 结束要求
- 先完成 Skill 规定的全部步骤与产出（含 Skill 要求的文件写入 / 报告），再做插件侧归档。
- 调用 \`code_audit_submit_summary\` 输出本次审计总结：Skill 覆盖范围、发现数量、未覆盖或未发现问题的原因。
如果本次没有任何发现，也必须调用 \`code_audit_submit_summary\` 说明"未发现符合条件的问题"，不要直接结束。`
}
