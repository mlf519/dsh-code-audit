import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { applySchedule } from './schedule.js'
import { SEVERITIES, normaliseSeverity } from './util.js'

/** Validate and create a task from untrusted input. */
export function createTask(store, input) {
  const fields = validateTaskFields(store, input, {})
  const schedule = safeSchedule(input, {})
  return store.createTask({ ...fields, ...schedule })
}

/** Validate and update an existing task. */
export function updateTask(store, id, input) {
  const current = store.getTask(id)
  if (!current) throw inputError('审计任务不存在', 404)
  const fields = validateTaskFields(store, input, current)
  // 运行中的任务正在按旧范围执行，修改审计范围会让界面展示、覆盖报告与实际运行不一致。
  const running = typeof store.activeRuns === 'function'
    && store.activeRuns().some(run => run.task_id === id)
  if (running) {
    const currentPromptIds = Array.isArray(current.prompt_ids) ? current.prompt_ids : []
    const promptChanged = fields.prompt_ids.length !== currentPromptIds.length
      || fields.prompt_ids.some(promptId => !currentPromptIds.includes(promptId))
    const scopeChanged = fields.audit_mode !== current.audit_mode
      || fields.skill_id !== (current.skill_id ?? '')
      || fields.subagent_audit !== Boolean(current.subagent_audit)
      || (fields.audit_mode === 'prompts' && promptChanged)
    if (scopeChanged) {
      throw inputError('任务正在运行，无法修改审计范围（提示词、Skill、审计模式或多子 agent 设置），请先暂停或取消后再修改', 409)
    }
  }
  const scheduleType = String(input.schedule_type ?? current.schedule_type ?? 'manual')
  const scheduleChanged = scheduleType !== current.schedule_type
    || (scheduleType === 'once' && input.schedule_at !== undefined
      && new Date(input.schedule_at).getTime() !== new Date(current.schedule_at ?? 0).getTime())
    || (scheduleType === 'cron' && input.schedule_cron !== undefined
      && String(input.schedule_cron).trim() !== String(current.schedule_cron ?? '').trim())
    || (scheduleType === 'interval' && input.interval_minutes !== undefined
      && Math.floor(Number(input.interval_minutes)) !== Math.floor(Number(current.interval_minutes)))
    || (input.enabled !== undefined && Boolean(input.enabled) !== Boolean(current.enabled))
  const schedule = scheduleChanged
    ? safeSchedule({ ...input, schedule_type: scheduleType, enabled: fields.enabled }, current)
    : {}
  const updated = store.updateTask(id, { ...fields, ...schedule, schedule_error: '' })
  if (!fields.enabled && updated) {
    // 停用调度只影响待调度状态，暂停/中断/已完成等状态需要保留，否则界面会误显示为草稿。
    // 注意 applySchedule 可能已把状态写成 draft，这里以更新前的任务状态为准。
    const preserved = ['paused', 'interrupted', 'completed', 'failed', 'cancelled'].includes(current.status)
    return store.updateTask(id, {
      next_run_at: null,
      status: current.status === 'running' ? 'running' : preserved ? current.status : 'draft',
    })
  }
  return updated
}

function validateTaskFields(store, input, current) {
  const name = String(input.name ?? current.name ?? '').trim()
  if (!name) throw inputError('任务名称不能为空')

  const rawPath = String(input.repo_path ?? current.repo_path ?? '').trim()
  if (!rawPath) throw inputError('请填写要审计的代码目录')
  const repoPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(process.cwd(), rawPath)
  if (!existsSync(repoPath)) throw inputError(`代码目录不存在：${repoPath}`)
  if (!statSync(repoPath).isDirectory()) throw inputError(`代码目录不是文件夹：${repoPath}`)

  const auditMode = String(input.audit_mode ?? current.audit_mode ?? 'prompts') === 'skill' ? 'skill' : 'prompts'
  let promptIds = []
  let skillId = ''

  if (auditMode === 'skill') {
    const selected = String(input.skill_id ?? current.skill_id ?? '').trim()
    if (!selected) throw inputError('请选择要使用的审计 Skill')
    const skill = store.getSkill(selected)
    if (!skill) throw inputError(`选择的审计 Skill 不存在：${selected}`)
    if (!skill.enabled) throw inputError(`审计 Skill 已禁用：${skill.name}`)
    skillId = skill.id
  } else {
    const rawPromptIds = Array.isArray(input.prompt_ids) ? input.prompt_ids : current.prompt_ids ?? []
    promptIds = [...new Set(rawPromptIds.map(String))]
    for (const promptId of promptIds) {
      const prompt = store.getPrompt(promptId)
      if (!prompt) throw inputError(`选择的漏洞提示词不存在：${promptId}`)
    }
  }

  const enabled = input.enabled === undefined ? (current.enabled ?? true) : Boolean(input.enabled)
  const provider = String(input.provider ?? current.provider ?? '').trim()
  const model = String(input.model ?? current.model ?? '').trim()
  // Sub-agent audits only exist for the prompt mode; a Skill is the sole
  // authority for how it audits, so the flag is forced off there.
  const subagentAudit = auditMode === 'skill'
    ? false
    : input.subagent_audit === undefined
      ? Boolean(current.subagent_audit)
      : Boolean(input.subagent_audit)
  // 精简输出默认关闭；开启后只输出必要结论，关闭时按原提示词完整输出。
  const conciseOutput = input.concise_output === undefined
    ? (current.concise_output ?? false)
    : Boolean(input.concise_output)

  return {
    name,
    repo_path: repoPath,
    description: String(input.description ?? current.description ?? ''),
    prompt_ids: promptIds,
    audit_mode: auditMode,
    skill_id: skillId,
    subagent_audit: subagentAudit,
    concise_output: conciseOutput,
    enabled,
    provider,
    model,
  }
}

/** Resolve the selected prompts for a task (enabled only). */
export function selectedPrompts(store, task) {
  return task.prompt_ids.map(id => store.getPrompt(id)).filter(prompt => prompt && prompt.enabled)
}

/** Full dashboard state used by the web console. */
export function buildState(store, { dataDir, maxConcurrentRuns } = {}) {
  const tasks = store.listTasks()
  const prompts = store.listPrompts()
  const skills = store.listSkills()
  const findings = store.listFindings()
  const runs = store.listRuns(undefined, 100)
  const promptMap = new Map(prompts.map(prompt => [prompt.id, prompt]))
  const skillMap = new Map(skills.map(skill => [skill.id, skill]))
  const taskMap = new Map(tasks.map(task => [task.id, task]))
  const runSummary = run => {
    const { skill_report: skillReport, ...rest } = run
    return { ...rest, has_skill_report: Boolean(skillReport) }
  }
  // 每个任务的最新运行与 Skill 报告存在性单独查询，避免被全局最近 100 条运行截断。
  const latestRunMap = new Map(
    (typeof store.latestRunsByTask === 'function' ? store.latestRunsByTask() : runs)
      .reduce((list, run) => {
        if (!list.some(item => item.task_id === run.task_id)) list.push(run)
        return list
      }, [])
      .map(run => [run.task_id, run]),
  )
  const skillReportTasks = typeof store.taskIdsWithSkillReport === 'function'
    ? store.taskIdsWithSkillReport()
    : new Set(runs.filter(run => String(run.skill_report ?? '').trim()).map(run => run.task_id))

  // 比较任务当前审计范围与运行快照，范围变化后原会话无法继续，只能重新开始。
  const scopeChangedFor = (task, run) => {
    const saved = run?.progress?.scope
    if (!saved || typeof saved !== 'object') return false
    const auditMode = task.audit_mode === 'skill' ? 'skill' : 'prompts'
    const skill = auditMode === 'skill' && task.skill_id ? skillMap.get(task.skill_id) : undefined
    const unitNames = auditMode === 'skill'
      ? (skill ? [skill.name] : [])
      : (task.prompt_ids ?? [])
        .map(id => promptMap.get(id))
        .filter(prompt => prompt && prompt.enabled)
        .map(prompt => prompt.name)
    const valid = auditMode === 'skill' ? Boolean(skill) : unitNames.length > 0
    const savedUnits = Array.isArray(saved.units)
      ? saved.units.filter(name => typeof name === 'string' && name)
      : []
    const sameUnits = savedUnits.length === unitNames.length
      && savedUnits.every(name => unitNames.includes(name))
    const subagentAudit = auditMode === 'prompts' && Boolean(task.subagent_audit)
    return !valid
      || saved.mode !== auditMode
      || Boolean(saved.subagentAudit) !== subagentAudit
      || !sameUnits
  }

  const taskStats = new Map()
  for (const finding of findings) {
    const stats = taskStats.get(finding.task_id) ?? { total: 0, open: 0 }
    stats.total += 1
    if (finding.status === 'open') stats.open += 1
    taskStats.set(finding.task_id, stats)
  }

  return {
    generatedAt: new Date().toISOString(),
    dataDir,
    maxConcurrentRuns,
    stats: {
      tasks: tasks.length,
      scheduled: tasks.filter(task => task.next_run_at && task.enabled).length,
      running: tasks.filter(task => task.status === 'running').length,
      paused: tasks.filter(task => task.status === 'paused').length,
      interrupted: tasks.filter(task => task.status === 'interrupted').length,
      findings: findings.length,
      openFindings: findings.filter(finding => finding.status === 'open').length,
      verifiedFindings: findings.filter(finding => finding.status === 'verified').length,
      ignoredFindings: findings.filter(finding => finding.status === 'ignored' || finding.status === 'false_positive').length,
      runs: runs.length,
    },
    tasks: tasks.map(task => ({
      ...task,
      // 仅启用提示词参与审计与范围展示，禁用项单独列出供界面标注。
      prompt_names: task.prompt_ids
        .map(id => promptMap.get(id))
        .filter(prompt => prompt && prompt.enabled)
        .map(prompt => prompt.name),
      disabled_prompt_names: task.prompt_ids
        .map(id => promptMap.get(id))
        .filter(prompt => prompt && !prompt.enabled)
        .map(prompt => prompt.name),
      skill_name: task.skill_id ? skillMap.get(task.skill_id)?.name ?? '' : '',
      finding_stats: taskStats.get(task.id) ?? { total: 0, open: 0 },
      has_skill_report: skillReportTasks.has(task.id),
      scope_changed: latestRunMap.has(task.id) ? scopeChangedFor(task, latestRunMap.get(task.id)) : false,
      latest_run: latestRunMap.has(task.id) ? runSummary(latestRunMap.get(task.id)) : null,
    })),
    prompts,
    globalPrompts: typeof store.listGlobalPrompts === 'function' ? store.listGlobalPrompts() : [],
    skills: skills.map(skillSummary),
    findings: findings.map(finding => ({
      ...finding,
      task_name: taskMap.get(finding.task_id)?.name ?? '',
      prompt_name: finding.prompt_id ? promptMap.get(finding.prompt_id)?.name ?? '' : '',
      skill_name: finding.skill_id ? skillMap.get(finding.skill_id)?.name ?? '' : '',
    })),
    runs: runs.map(run => ({
      ...runSummary(run),
      task_name: taskMap.get(run.task_id)?.name ?? '',
      scope_changed: taskMap.has(run.task_id) ? scopeChangedFor(taskMap.get(run.task_id), run) : false,
    })),
    settings: store.allSettings({
      maxConcurrentRuns,
      defaultProvider: '',
      defaultModel: '',
      subagentMaxConcurrent: 3,
      subagentTimeoutMinutes: 30,
    }),
    severities: SEVERITIES,
  }
}

/** Normalise a severity coming from a request. */
export function toSeverity(value, fallback = 'medium') {
  return normaliseSeverity(value, fallback)
}

/** Lightweight skill record for the dashboard; full text is fetched per skill. */
function skillSummary(skill) {
  const references = Array.isArray(skill.references) ? skill.references : []
  return {
    id: skill.id,
    name: skill.name,
    category: skill.category,
    description: skill.description,
    builtin: skill.builtin,
    enabled: skill.enabled,
    created_at: skill.created_at,
    updated_at: skill.updated_at,
    preview: String(skill.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
    reference_paths: references.map(reference => reference.path),
    has_skill_md: Boolean(String(skill.skill_md ?? '').trim()),
  }
}

function inputError(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

function safeSchedule(input, previous) {
  try {
    return applySchedule(input, previous)
  } catch (error) {
    throw inputError(error.message)
  }
}
