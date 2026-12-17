import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BUILTIN_PROMPTS, BUILTIN_PROMPTS_REV } from './prompts.js'
import { newId, nowIso, parseJson } from './util.js'

/** SQLite-backed store for tasks, runs, findings, prompts and settings. */
export class AuditStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.dbPath = join(dataDir, 'code-audit.db')
    mkdirSync(dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
    this.seedBuiltinPrompts()
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL DEFAULT '',
        default_severity TEXT NOT NULL DEFAULT 'medium',
        content TEXT NOT NULL DEFAULT '',
        builtin INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS global_prompts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL DEFAULT '',
        audit_mode TEXT NOT NULL DEFAULT 'both',
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        report_guide TEXT NOT NULL DEFAULT '',
        builtin INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        prompt_ids TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        schedule_type TEXT NOT NULL DEFAULT 'manual',
        schedule_at TEXT,
        schedule_cron TEXT,
        interval_minutes INTEGER,
        next_run_at TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        schedule_error TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'running',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        session_id TEXT,
        trajectory_path TEXT,
        summary TEXT,
        error TEXT,
        findings_count INTEGER NOT NULL DEFAULT 0,
        progress_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS findings (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        prompt_id TEXT REFERENCES prompts(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'medium',
        category TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL DEFAULT '',
        line_start INTEGER,
        line_end INTEGER,
        code_snippet TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT '',
        recommendation TEXT NOT NULL DEFAULT '',
        poc TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        status_note TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_findings_fingerprint ON findings(task_id, fingerprint);
      CREATE INDEX IF NOT EXISTS idx_findings_task ON findings(task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    this.ensureColumn('runs', 'progress_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn('runs', 'skill_report', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('findings', 'poc', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('findings', 'skill_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('tasks', 'audit_mode', "TEXT NOT NULL DEFAULT 'prompts'")
    this.ensureColumn('tasks', 'skill_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('tasks', 'subagent_audit', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('tasks', 'concise_output', 'INTEGER NOT NULL DEFAULT 1')
    this.ensureColumn('skills', 'skill_md', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('skills', 'references_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('skills', 'manifest_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn('prompts', 'sort_order', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('tasks', 'schedule_error', "TEXT NOT NULL DEFAULT ''")
  }

  /** Add a column to an existing table when an older database lacks it. */
  ensureColumn(table, column, definition) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all()
    if (columns.some(entry => entry.name === column)) return
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }

  close() {
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }

  // ---------------------------------------------------------------- prompts

  /**
   * Seed built-in prompts and keep their order in sync with the definition list.
   *
   * Existing databases may predate sort_order, or still carry the merged
   * "文件上传与 XXE" prompt. Both are migrated in place so task selections and
   * finding references keep pointing at a valid row.
   */
  seedBuiltinPrompts() {
    const stamp = nowIso()
    this.renameLegacyPrompt('文件上传与 XXE', '文件上传')

    const rows = this.db.prepare('SELECT id, name, sort_order FROM prompts').all()
    const byName = new Map(rows.map(row => [row.name, row]))
    const insert = this.db.prepare(
      `INSERT INTO prompts (id, name, category, default_severity, content, builtin, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
    )
    const setOrder = this.db.prepare('UPDATE prompts SET sort_order = ? WHERE id = ?')
    const taken = this.db.prepare('SELECT id FROM prompts WHERE sort_order = ? LIMIT 1')
    const shiftOrder = this.db.prepare('UPDATE prompts SET sort_order = sort_order + 10 WHERE sort_order >= ?')
    // 内置提示词按定义顺序占位，编号间隔 10，便于后续插入时留出空隙。
    BUILTIN_PROMPTS.forEach((prompt, index) => {
      const position = (index + 1) * 10
      const existing = byName.get(prompt.name)
      if (existing) {
        if (!Number(existing.sort_order)) setOrder.run(position, existing.id)
        return
      }
      // 位置已被占用（例如旧库的自定义提示词）时整体后移，避免排序冲突。
      if (taken.get(position)) shiftOrder.run(position)
      insert.run(newId('p'), prompt.name, prompt.category, prompt.default_severity, prompt.content, position, stamp, stamp)
    })

    // 自定义提示词与旧库遗留的空排序，按创建时间补到末尾。
    const remaining = this.db
      .prepare('SELECT id FROM prompts WHERE sort_order = 0 ORDER BY created_at, name')
      .all()
    if (remaining.length) {
      const max = Number(this.db.prepare('SELECT MAX(sort_order) AS value FROM prompts').get()?.value ?? 0)
      remaining.forEach((row, index) => setOrder.run(max + (index + 1) * 10, row.id))
    }

    this.refreshBuiltinPromptContent()
  }

  /** 旧版本合并的内置提示词改名，保留 id 与任务勾选关系。 */
  renameLegacyPrompt(legacyName, newName) {
    const legacy = this.db.prepare('SELECT id FROM prompts WHERE name = ? AND builtin = 1').get(legacyName)
    if (!legacy) return
    const occupied = this.db.prepare('SELECT id FROM prompts WHERE name = ?').get(newName)
    if (occupied) return
    this.db.prepare('UPDATE prompts SET name = ?, updated_at = ? WHERE id = ?').run(newName, nowIso(), legacy.id)
  }

  /**
   * 内置提示词正文升级：仅在版本号递增时覆盖，且保留用户的启用状态；
   * 用户自建的提示词完全不受影响。
   */
  refreshBuiltinPromptContent() {
    const storedRev = Number(this.getSetting('builtinPromptsRev', 0)) || 0
    if (storedRev >= BUILTIN_PROMPTS_REV) return
    const update = this.db.prepare(
      'UPDATE prompts SET category = ?, default_severity = ?, content = ?, updated_at = ? WHERE name = ? AND builtin = 1',
    )
    const stamp = nowIso()
    for (const prompt of BUILTIN_PROMPTS) {
      update.run(prompt.category, prompt.default_severity, prompt.content, stamp, prompt.name)
    }
    this.setSetting('builtinPromptsRev', BUILTIN_PROMPTS_REV)
  }

  listPrompts({ enabledOnly = false } = {}) {
    const where = enabledOnly ? ' WHERE enabled = 1' : ''
    return this.db.prepare(`SELECT * FROM prompts${where} ORDER BY sort_order, created_at`).all()
      .map(row => this.mapPrompt(row))
  }

  getPrompt(id) {
    const row = this.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id)
    return row ? this.mapPrompt(row) : undefined
  }

  getPromptByName(name) {
    const row = this.db.prepare('SELECT * FROM prompts WHERE name = ?').get(name)
    return row ? this.mapPrompt(row) : undefined
  }

  createPrompt(input) {
    const stamp = nowIso()
    const id = newId('p')
    const max = Number(this.db.prepare('SELECT MAX(sort_order) AS value FROM prompts').get()?.value ?? 0)
    this.db.prepare(
      `INSERT INTO prompts (id, name, category, default_severity, content, builtin, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.category ?? '',
      input.default_severity ?? 'medium',
      input.content ?? '',
      input.builtin ? 1 : 0,
      input.enabled === false ? 0 : 1,
      max + 10,
      stamp,
      stamp,
    )
    return this.getPrompt(id)
  }

  /** 按给定 id 顺序重排提示词；未出现在列表中的提示词按原顺序排在其后。 */
  reorderPrompts(ids) {
    const current = this.db.prepare('SELECT id FROM prompts ORDER BY sort_order, created_at').all().map(row => row.id)
    const ordered = [...new Set(ids.filter(id => current.includes(id)))]
    for (const id of current) {
      if (!ordered.includes(id)) ordered.push(id)
    }
    const update = this.db.prepare('UPDATE prompts SET sort_order = ?, updated_at = ? WHERE id = ?')
    const stamp = nowIso()
    ordered.forEach((id, index) => update.run((index + 1) * 10, stamp, id))
    return this.listPrompts()
  }

  updatePrompt(id, patch) {
    const current = this.getPrompt(id)
    if (!current) return undefined
    this.db.prepare(
      `UPDATE prompts SET name = ?, category = ?, default_severity = ?, content = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.name ?? current.name,
      patch.category ?? current.category,
      patch.default_severity ?? current.default_severity,
      patch.content ?? current.content,
      patch.enabled === undefined ? (current.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
      nowIso(),
      id,
    )
    return this.getPrompt(id)
  }

  deletePrompt(id) {
    const result = this.db.prepare('DELETE FROM prompts WHERE id = ?').run(id)
    if (result.changes === 0) return false
    // Drop stale references so task runs and coverage reports do not silently
    // lose a vulnerability type.
    const stamp = nowIso()
    const rows = this.db.prepare('SELECT id, prompt_ids FROM tasks').all()
    for (const row of rows) {
      const ids = parseJson(row.prompt_ids, [])
      if (!Array.isArray(ids) || !ids.includes(id)) continue
      this.db.prepare('UPDATE tasks SET prompt_ids = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(ids.filter(promptId => promptId !== id)), stamp, row.id)
    }
    return true
  }

  /** Insert or update a prompt by name; used by YAML import. */
  upsertPromptByName(input) {
    const existing = this.getPromptByName(input.name)
    if (existing) {
      this.updatePrompt(existing.id, {
        category: input.category ?? existing.category,
        default_severity: input.default_severity ?? existing.default_severity,
        content: input.content ?? existing.content,
        enabled: input.enabled === undefined ? existing.enabled : input.enabled,
      })
      return { prompt: this.getPrompt(existing.id), created: false }
    }
    return { prompt: this.createPrompt({ ...input, builtin: false }), created: true }
  }

  // ---------------------------------------------------------- global prompts

  listGlobalPrompts({ enabledOnly = false } = {}) {
    const where = enabledOnly ? ' WHERE enabled = 1' : ''
    return this.db.prepare(`SELECT * FROM global_prompts${where} ORDER BY sort_order, created_at`).all()
      .map(row => this.mapGlobalPrompt(row))
  }

  getGlobalPrompt(id) {
    const row = this.db.prepare('SELECT * FROM global_prompts WHERE id = ?').get(id)
    return row ? this.mapGlobalPrompt(row) : undefined
  }

  getGlobalPromptByName(name) {
    const row = this.db.prepare('SELECT * FROM global_prompts WHERE name = ?').get(name)
    return row ? this.mapGlobalPrompt(row) : undefined
  }

  createGlobalPrompt(input) {
    const stamp = nowIso()
    const id = newId('gp')
    const max = Number(this.db.prepare('SELECT MAX(sort_order) AS value FROM global_prompts').get()?.value ?? 0)
    this.db.prepare(
      `INSERT INTO global_prompts (id, name, content, audit_mode, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.content ?? '',
      input.audit_mode ?? 'both',
      input.enabled === false ? 0 : 1,
      max + 10,
      stamp,
      stamp,
    )
    return this.getGlobalPrompt(id)
  }

  updateGlobalPrompt(id, patch) {
    const current = this.getGlobalPrompt(id)
    if (!current) return undefined
    this.db.prepare(
      `UPDATE global_prompts SET name = ?, content = ?, audit_mode = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.name ?? current.name,
      patch.content ?? current.content,
      patch.audit_mode ?? current.audit_mode,
      patch.enabled === undefined ? (current.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
      nowIso(),
      id,
    )
    return this.getGlobalPrompt(id)
  }

  deleteGlobalPrompt(id) {
    return this.db.prepare('DELETE FROM global_prompts WHERE id = ?').run(id).changes > 0
  }

  /** Enabled global prompts applicable to the given audit mode ('prompts' | 'skill'). */
  enabledGlobalPromptsForMode(auditMode) {
    const mode = auditMode === 'skill' ? 'skill' : 'prompts'
    return this.db.prepare(
      "SELECT * FROM global_prompts WHERE enabled = 1 AND (audit_mode = ? OR audit_mode = 'both') ORDER BY sort_order, created_at",
    ).all(mode).map(row => this.mapGlobalPrompt(row))
  }

  // ----------------------------------------------------------------- skills

  listSkills({ enabledOnly = false } = {}) {
    const sql = enabledOnly
      ? 'SELECT * FROM skills WHERE enabled = 1 ORDER BY builtin DESC, name'
      : 'SELECT * FROM skills ORDER BY builtin DESC, name'
    return this.db.prepare(sql).all().map(row => this.mapSkill(row))
  }

  getSkill(id) {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id)
    return row ? this.mapSkill(row) : undefined
  }

  getSkillByName(name) {
    const row = this.db.prepare('SELECT * FROM skills WHERE name = ?').get(name)
    return row ? this.mapSkill(row) : undefined
  }

  createSkill(input) {
    const stamp = nowIso()
    const id = newId('s')
    this.db.prepare(
      `INSERT INTO skills (id, name, category, description, content, report_guide, skill_md, references_json,
        manifest_json, builtin, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.category ?? '',
      input.description ?? '',
      input.content ?? '',
      input.report_guide ?? '',
      input.skill_md ?? '',
      JSON.stringify(input.references ?? []),
      JSON.stringify(input.manifest ?? {}),
      input.builtin ? 1 : 0,
      input.enabled === false ? 0 : 1,
      stamp,
      stamp,
    )
    return this.getSkill(id)
  }

  updateSkill(id, patch) {
    const current = this.getSkill(id)
    if (!current) return undefined
    this.db.prepare(
      `UPDATE skills SET name = ?, category = ?, description = ?, content = ?, report_guide = ?,
        skill_md = ?, references_json = ?, manifest_json = ?, enabled = ?, updated_at = ? WHERE id = ?`,
    ).run(
      patch.name ?? current.name,
      patch.category ?? current.category,
      patch.description ?? current.description,
      patch.content ?? current.content,
      patch.report_guide ?? current.report_guide,
      patch.skill_md ?? current.skill_md,
      JSON.stringify(patch.references ?? current.references ?? []),
      JSON.stringify(patch.manifest ?? current.manifest ?? {}),
      patch.enabled === undefined ? (current.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
      nowIso(),
      id,
    )
    return this.getSkill(id)
  }

  deleteSkill(id) {
    const result = this.db.prepare('DELETE FROM skills WHERE id = ?').run(id)
    return result.changes > 0
  }

  // ------------------------------------------------------------------ tasks

  listTasks() {
    return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all().map(row => this.mapTask(row))
  }

  getTask(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
    return row ? this.mapTask(row) : undefined
  }

  createTask(input) {
    const stamp = nowIso()
    const id = newId('t')
    this.db.prepare(
      `INSERT INTO tasks (id, name, repo_path, description, prompt_ids, audit_mode, skill_id, subagent_audit,
        concise_output, status, schedule_type, schedule_at, schedule_cron, interval_minutes, next_run_at, enabled,
        provider, model, created_at, updated_at, schedule_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.repo_path,
      input.description ?? '',
      JSON.stringify(input.prompt_ids ?? []),
      input.audit_mode === 'skill' ? 'skill' : 'prompts',
      input.skill_id ?? '',
      input.subagent_audit ? 1 : 0,
      input.concise_output === false ? 0 : 1,
      input.status ?? 'draft',
      input.schedule_type ?? 'manual',
      input.schedule_at ?? null,
      input.schedule_cron ?? null,
      input.interval_minutes ?? null,
      input.next_run_at ?? null,
      input.enabled === false ? 0 : 1,
      input.provider ?? '',
      input.model ?? '',
      stamp,
      stamp,
      input.schedule_error ?? '',
    )
    return this.getTask(id)
  }

  updateTask(id, patch) {
    const current = this.getTask(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    this.db.prepare(
      `UPDATE tasks SET name = ?, repo_path = ?, description = ?, prompt_ids = ?, audit_mode = ?, skill_id = ?,
        subagent_audit = ?, concise_output = ?, status = ?, schedule_type = ?, schedule_at = ?, schedule_cron = ?,
        interval_minutes = ?, next_run_at = ?, enabled = ?, provider = ?, model = ?, updated_at = ?, last_run_at = ?,
        schedule_error = ?
       WHERE id = ?`,
    ).run(
      next.name,
      next.repo_path,
      next.description ?? '',
      JSON.stringify(next.prompt_ids ?? []),
      next.audit_mode === 'skill' ? 'skill' : 'prompts',
      next.skill_id ?? '',
      next.subagent_audit ? 1 : 0,
      next.concise_output === false ? 0 : 1,
      next.status ?? 'draft',
      next.schedule_type ?? 'manual',
      next.schedule_at ?? null,
      next.schedule_cron ?? null,
      next.interval_minutes ?? null,
      next.next_run_at ?? null,
      next.enabled ? 1 : 0,
      next.provider ?? '',
      next.model ?? '',
      nowIso(),
      next.last_run_at ?? null,
      next.schedule_error ?? '',
      id,
    )
    return this.getTask(id)
  }

  deleteTask(id) {
    const result = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
    return result.changes > 0
  }

  /** Tasks whose schedule is due, excluding ones already running. */
  dueTasks(now = nowIso()) {
    return this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? AND status NOT IN ('running', 'paused')
         ORDER BY next_run_at`,
      )
      .all(now)
      .map(row => this.mapTask(row))
  }

  // ------------------------------------------------------------------- runs

  createRun(taskId, trigger) {
    const id = newId('r')
    this.db.prepare(
      `INSERT INTO runs (id, task_id, trigger, status, started_at)
       VALUES (?, ?, ?, 'running', ?)`,
    ).run(id, taskId, trigger, nowIso())
    return this.getRun(id)
  }

  getRun(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
    return row ? this.mapRun(row) : undefined
  }

  listRuns(taskId, limit = 50) {
    const sql = taskId
      ? 'SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?'
      : 'SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?'
    const rows = taskId
      ? this.db.prepare(sql).all(taskId, limit)
      : this.db.prepare(sql).all(limit)
    return rows.map(row => this.mapRun(row))
  }

  /** Latest run per task, independent of the global run-history window. */
  latestRunsByTask() {
    const rows = this.db.prepare(
      `SELECT * FROM runs r
       WHERE r.rowid = (
         SELECT r2.rowid FROM runs r2 WHERE r2.task_id = r.task_id
         ORDER BY r2.started_at DESC, r2.rowid DESC LIMIT 1
       )`,
    ).all()
    return rows.map(row => this.mapRun(row))
  }

  /** Tasks that have at least one archived Skill report. */
  taskIdsWithSkillReport() {
    return new Set(
      this.db.prepare("SELECT DISTINCT task_id FROM runs WHERE TRIM(skill_report) <> ''").all()
        .map(row => row.task_id),
    )
  }

  /** Newest run of a task that has a Skill report submitted. */
  latestSkillReportRun(taskId) {
    const row = this.db.prepare(
      "SELECT * FROM runs WHERE task_id = ? AND TRIM(skill_report) <> '' ORDER BY started_at DESC, rowid DESC LIMIT 1",
    ).get(taskId)
    return row ? this.mapRun(row) : undefined
  }

  /** Sessions belonging to interrupted/failed runs that can still be resumed. */
  resumableSessionIds() {
    return new Set(
      this.db.prepare(
        "SELECT DISTINCT session_id FROM runs WHERE session_id IS NOT NULL AND session_id <> '' AND status IN ('interrupted', 'failed')",
      ).all().map(row => row.session_id),
    )
  }

  activeRuns() {
    return this.db
      .prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at")
      .all()
      .map(row => this.mapRun(row))
  }

  pausedRuns() {
    return this.db
      .prepare("SELECT * FROM runs WHERE status = 'paused' ORDER BY started_at")
      .all()
      .map(row => this.mapRun(row))
  }

  updateRun(id, patch) {
    const current = this.getRun(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    this.db.prepare(
      `UPDATE runs SET status = ?, finished_at = ?, session_id = ?, trajectory_path = ?, summary = ?,
        error = ?, findings_count = ?, progress_json = ?, skill_report = ?
       WHERE id = ?`,
    ).run(
      next.status,
      next.finished_at ?? null,
      next.session_id ?? null,
      next.trajectory_path ?? null,
      next.summary ?? null,
      next.error ?? null,
      next.findings_count ?? 0,
      JSON.stringify(next.progress ?? {}),
      next.skill_report ?? '',
      id,
    )
    return this.getRun(id)
  }

  deleteRun(id) {
    const run = this.getRun(id)
    if (!run) return undefined
    this.db.prepare('DELETE FROM runs WHERE id = ?').run(id)
    return run
  }

  countFindingsForRun(runId) {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM findings WHERE run_id = ?').get(runId)
    return Number(row?.count ?? 0)
  }

  // --------------------------------------------------------------- findings

  addFinding(taskId, input) {
    const stamp = nowIso()
    const fingerprint = input.fingerprint
    const existing = this.db
      .prepare('SELECT id, run_id, title, prompt_id, skill_id FROM findings WHERE task_id = ? AND fingerprint = ?')
      .get(taskId, fingerprint)
    if (existing) {
      // 重复命中时若本次未能匹配到提示词/Skill，保留原有归属，避免把已有漏洞改成未分类。
      const promptId = input.prompt_id ?? existing.prompt_id ?? null
      const skillId = input.skill_id ?? existing.skill_id ?? ''
      this.db.prepare(
        `UPDATE findings SET run_id = ?, title = ?, description = ?, evidence = ?, recommendation = ?, poc = ?,
          code_snippet = ?, severity = ?, category = ?, file_path = ?, line_start = ?, line_end = ?,
          prompt_id = ?, skill_id = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        input.run_id ?? existing.run_id ?? null,
        input.title || existing.title,
        input.description ?? '',
        input.evidence ?? '',
        input.recommendation ?? '',
        input.poc ?? '',
        input.code_snippet ?? '',
        input.severity ?? 'medium',
        input.category ?? '',
        input.file_path ?? '',
        input.line_start ?? null,
        input.line_end ?? null,
        promptId,
        skillId,
        stamp,
        existing.id,
      )
      // 漏洞归属迁移到最近一次运行后，同步重算旧运行记录里的漏洞数，避免历史计数过时。
      if (existing.run_id && input.run_id && existing.run_id !== input.run_id) {
        this.db.prepare(
          'UPDATE runs SET findings_count = (SELECT COUNT(*) FROM findings WHERE run_id = ?) WHERE id = ?',
        ).run(existing.run_id, existing.run_id)
      }
      return { finding: this.getFinding(existing.id), created: false }
    }
    const id = newId('f')
    this.db.prepare(
      `INSERT INTO findings (id, task_id, run_id, prompt_id, skill_id, title, severity, category, file_path,
        line_start, line_end, code_snippet, description, evidence, recommendation, poc, status, status_note,
        fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', '', ?, ?, ?)`,
    ).run(
      id,
      taskId,
      input.run_id ?? null,
      input.prompt_id ?? null,
      input.skill_id ?? '',
      input.title,
      input.severity ?? 'medium',
      input.category ?? '',
      input.file_path ?? '',
      input.line_start ?? null,
      input.line_end ?? null,
      input.code_snippet ?? '',
      input.description ?? '',
      input.evidence ?? '',
      input.recommendation ?? '',
      input.poc ?? '',
      fingerprint,
      stamp,
      stamp,
    )
    return { finding: this.getFinding(id), created: true }
  }

  getFinding(id) {
    const row = this.db.prepare('SELECT * FROM findings WHERE id = ?').get(id)
    return row ? this.mapFinding(row) : undefined
  }

  listFindings({ taskId, runId, status, severity } = {}) {
    const clauses = []
    const params = []
    if (taskId) {
      clauses.push('task_id = ?')
      params.push(taskId)
    }
    if (runId) {
      clauses.push('run_id = ?')
      params.push(runId)
    }
    if (status) {
      clauses.push('status = ?')
      params.push(status)
    }
    if (severity) {
      clauses.push('severity = ?')
      params.push(severity)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db
      .prepare(`SELECT * FROM findings ${where} ORDER BY created_at DESC`)
      .all(...params)
      .map(row => this.mapFinding(row))
  }

  updateFinding(id, patch) {
    const current = this.getFinding(id)
    if (!current) return undefined
    this.db.prepare(
      `UPDATE findings SET status = ?, status_note = ?, updated_at = ? WHERE id = ?`,
    ).run(
      patch.status ?? current.status,
      patch.status_note ?? current.status_note,
      nowIso(),
      id,
    )
    return this.getFinding(id)
  }

  deleteFinding(id) {
    const current = this.getFinding(id)
    const result = this.db.prepare('DELETE FROM findings WHERE id = ?').run(id)
    if (result.changes > 0 && current?.run_id) {
      this.db.prepare(
        'UPDATE runs SET findings_count = (SELECT COUNT(*) FROM findings WHERE run_id = ?) WHERE id = ?',
      ).run(current.run_id, current.run_id)
    }
    return result.changes > 0
  }

  // --------------------------------------------------------------- settings

  getSetting(key, fallback) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    return row ? parseJson(row.value, fallback) : fallback
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
    return value
  }

  allSettings(defaults = {}) {
    const rows = this.db.prepare('SELECT key, value FROM settings').all()
    const stored = {}
    for (const row of rows) stored[row.key] = parseJson(row.value, null)
    return { ...defaults, ...stored }
  }

  // ----------------------------------------------------------------- mappers

  mapPrompt(row) {
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      default_severity: row.default_severity,
      content: row.content,
      builtin: Boolean(row.builtin),
      enabled: Boolean(row.enabled),
      sort_order: Number(row.sort_order ?? 0),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  mapGlobalPrompt(row) {
    return {
      id: row.id,
      name: row.name,
      content: row.content,
      audit_mode: row.audit_mode === 'prompts' || row.audit_mode === 'skill' ? row.audit_mode : 'both',
      enabled: Boolean(row.enabled),
      sort_order: Number(row.sort_order ?? 0),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  mapSkill(row) {
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      description: row.description,
      content: row.content,
      report_guide: row.report_guide ?? '',
      skill_md: row.skill_md ?? '',
      references: parseJson(row.references_json, []),
      manifest: parseJson(row.manifest_json, {}),
      builtin: Boolean(row.builtin),
      enabled: Boolean(row.enabled),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  mapTask(row) {
    return {
      id: row.id,
      name: row.name,
      repo_path: row.repo_path,
      description: row.description,
      prompt_ids: parseJson(row.prompt_ids, []),
      audit_mode: row.audit_mode === 'skill' ? 'skill' : 'prompts',
      skill_id: row.skill_id ?? '',
      subagent_audit: Boolean(row.subagent_audit),
      concise_output: Boolean(row.concise_output ?? 1),
      status: row.status,
      schedule_type: row.schedule_type,
      schedule_at: row.schedule_at,
      schedule_cron: row.schedule_cron,
      interval_minutes: row.interval_minutes,
      next_run_at: row.next_run_at,
      enabled: Boolean(row.enabled),
      provider: row.provider,
      model: row.model,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_run_at: row.last_run_at,
      schedule_error: row.schedule_error ?? '',
    }
  }

  mapRun(row) {
    return {
      id: row.id,
      task_id: row.task_id,
      trigger: row.trigger,
      status: row.status,
      started_at: row.started_at,
      finished_at: row.finished_at,
      session_id: row.session_id,
      trajectory_path: row.trajectory_path,
      summary: row.summary,
      error: row.error,
      findings_count: Number(row.findings_count ?? 0),
      progress: parseJson(row.progress_json, {}),
      skill_report: row.skill_report ?? '',
    }
  }

  mapFinding(row) {
    return {
      id: row.id,
      task_id: row.task_id,
      run_id: row.run_id,
      prompt_id: row.prompt_id,
      skill_id: row.skill_id ?? '',
      title: row.title,
      severity: row.severity,
      category: row.category,
      file_path: row.file_path,
      line_start: row.line_start,
      line_end: row.line_end,
      code_snippet: row.code_snippet,
      description: row.description,
      evidence: row.evidence,
      recommendation: row.recommendation,
      poc: row.poc ?? '',
      status: row.status,
      status_note: row.status_note,
      fingerprint: row.fingerprint,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }
}
