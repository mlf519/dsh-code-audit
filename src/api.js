import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildTaskReport } from './report.js'
import { buildState, createTask, updateTask } from './service.js'
import { BINARY_ENCODING, buildSkillFiles, buildSkillMarkdown, groupSkillFiles, normaliseSkillInput } from './skillpack.js'
import { removeSkillFromDsh, syncSkillToDsh } from './dshskills.js'
import { createZip, readArchive } from './zip.js'
import {
  createStagingUpload,
  deleteStagingUpload,
  readStagedFile,
  stagingRoot,
  uploadIdOf,
  writeStagedFile,
} from './staging.js'
import { parsePromptsDocument, stringifyPromptsDocument } from './yaml.js'
import { FINDING_STATUSES, SEVERITIES, normaliseSeverity } from './util.js'

const WEB_ROOT = fileURLToPath(new URL('./web/', import.meta.url))
const API_PREFIX = '/api/'
// 目录/压缩包导入会把二进制文件按 Base64 上传，体积约为原文件的 1.34 倍。
const MAX_BODY_BYTES = 128 * 1024 * 1024

const STATIC_FILES = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'favicon.svg': 'image/svg+xml',
}

/** Create the HTTP handler for the console and its REST API. */
export function createApiHandler({ store, runner, scheduler, dataDir, listModels, sessionManager, invalidateSkills = () => {} }) {
  const reportsDir = join(dataDir, 'reports')
  mkdirSync(reportsDir, { recursive: true })
  const context = { store, runner, scheduler, dataDir, reportsDir, listModels, sessionManager, invalidateSkills }

  return async function handleRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = decodeURIComponent(url.pathname)
      const base = normalizeBase(pathname)

      if (base === '/' && !pathname.endsWith('/')) {
        res.writeHead(302, { Location: `${pathname}/` })
        res.end()
        return
      }
      if (base.startsWith(API_PREFIX)) {
        await handleApi(req, res, url, base.slice(API_PREFIX.length), context)
        return
      }
      serveStatic(res, base)
    } catch (error) {
      const status = Number(error?.status) || 500
      const payload = { error: String(error?.message ?? error) }
      if (error?.conflict) payload.conflict = error.conflict
      sendJson(res, status, payload)
    }
  }
}

function normalizeBase(pathname) {
  const marker = '/dsh-code-audit'
  if (pathname === marker) return '/'
  if (pathname.startsWith(`${marker}/`)) return pathname.slice(marker.length)
  return pathname
}

async function handleApi(req, res, url, route, context) {
  const { store, runner, dataDir } = context
  const method = req.method ?? 'GET'
  const segments = route.split('/').filter(Boolean)
  const resource = segments[0]

  if (resource === 'state' && method === 'GET') {
    sendJson(res, 200, buildState(store, { dataDir, maxConcurrentRuns: runner.limit() }))
    return
  }

  if (resource === 'models' && method === 'GET') {
    const models = typeof context.listModels === 'function' ? await context.listModels() : []
    sendJson(res, 200, { models })
    return
  }

  if (resource === 'fs' && segments[1] === 'dirs' && method === 'GET') {
    handleDirectoryList(res, url)
    return
  }

  if (resource === 'tasks') {
    await handleTasks(req, res, url, segments, context)
    return
  }

  if (resource === 'prompts') {
    await handlePrompts(req, res, segments, context)
    return
  }

  if (resource === 'global-prompts') {
    await handleGlobalPrompts(req, res, segments, context)
    return
  }

  if (resource === 'skills') {
    await handleSkills(req, res, segments, context)
    return
  }

  if (resource === 'findings') {
    await handleFindings(req, res, segments, context)
    return
  }

  if (resource === 'runs') {
    await handleRuns(req, res, segments, context)
    return
  }

  if (resource === 'settings') {
    if (method === 'PUT') {
      const body = await readJsonBody(req)
      // Validate every submitted field before writing anything, so an invalid
      // value cannot leave the settings half-updated.
      const updates = []
      if (body.maxConcurrentRuns !== undefined) {
        const value = Number(body.maxConcurrentRuns)
        if (!Number.isFinite(value) || value <= 0) throw httpError(400, '最大并发数必须为正整数')
        updates.push(['maxConcurrentRuns', Math.floor(value)])
      }
      if (body.llmRetryDelayMinutes !== undefined) {
        const value = Number(body.llmRetryDelayMinutes)
        if (!Number.isFinite(value) || value < 0 || value > 1440) throw httpError(400, '自动续跑间隔必须为 0–1440 分钟')
        updates.push(['llmRetryDelayMinutes', Math.floor(value)])
      }
      if (body.llmRetryCount !== undefined) {
        const value = Number(body.llmRetryCount)
        if (!Number.isFinite(value) || value < 0 || value > 100) throw httpError(400, '自动续跑次数必须为 0–100')
        updates.push(['llmRetryCount', Math.floor(value)])
      }
      if (body.subagentMaxConcurrent !== undefined) {
        const value = Number(body.subagentMaxConcurrent)
        if (!Number.isFinite(value) || value < 1 || value > 20) throw httpError(400, '子 agent 并发上限必须为 1–20')
        updates.push(['subagentMaxConcurrent', Math.floor(value)])
      }
      if (body.subagentTimeoutMinutes !== undefined) {
        const value = Number(body.subagentTimeoutMinutes)
        if (!Number.isFinite(value) || value < 0 || value > 1440) throw httpError(400, '子 agent 无活动超时必须为 0–1440 分钟')
        updates.push(['subagentTimeoutMinutes', Math.floor(value)])
      }
      if (body.defaultProvider !== undefined) updates.push(['defaultProvider', String(body.defaultProvider).trim()])
      if (body.defaultModel !== undefined) updates.push(['defaultModel', String(body.defaultModel).trim()])
      for (const [key, value] of updates) store.setSetting(key, value)
      sendJson(res, 200, { settings: store.allSettings() })
      return
    }
    if (method === 'GET') {
      sendJson(res, 200, { settings: store.allSettings() })
      return
    }
  }

  if (resource === 'sessions') {
    const manager = context.sessionManager
    if (!manager) throw httpError(503, '当前 DSH 版本不支持会话管理')
    if (method === 'GET' && segments.length === 1) {
      const view = url.searchParams.get('view') === 'archived' ? 'archived' : 'active'
      sendJson(res, 200, { view, sessions: await manager.list({ view }) })
      return
    }
    if (method === 'POST' && segments.length === 2) {
      const action = segments[1]
      if (!['archive', 'restore', 'delete'].includes(action)) throw httpError(404, '接口不存在')
      const body = await readJsonBody(req)
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : []
      if (ids.length === 0) throw httpError(400, '请选择要操作的会话')
      const actionMethod = action === 'delete' ? 'remove' : action
      sendJson(res, 200, { results: await manager[actionMethod](ids) })
      return
    }
  }

  throw httpError(404, '接口不存在')
}

async function handleTasks(req, res, url, segments, context) {
  const { store, runner, reportsDir } = context
  const method = req.method ?? 'GET'
  const id = segments[1]
  const action = segments[2]

  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { tasks: store.listTasks() })
    return
  }
  if (method === 'POST' && segments.length === 1) {
    const body = await readJsonBody(req)
    const task = createTask(store, body)
    sendJson(res, 201, { task })
    return
  }
  if (method === 'PUT' && segments.length === 2) {
    const body = await readJsonBody(req)
    const task = updateTask(store, id, body)
    sendJson(res, 200, { task })
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    if (!store.getTask(id)) throw httpError(404, '审计任务不存在')
    // Deleting cascades runs and findings, which would break a live audit.
    if (store.activeRuns().some(run => run.task_id === id)) {
      throw httpError(409, '任务正在运行，请先取消运行后再删除')
    }
    if (runner.pausedRun(id)) throw httpError(409, '任务处于暂停状态，请先取消后再删除')
    runner.discardPaused(id)
    store.deleteTask(id)
    sendJson(res, 200, { deleted: true })
    return
  }
  if (method === 'POST' && action === 'run') {
    const run = await runner.start(id, 'manual')
    sendJson(res, 200, { run })
    return
  }
  if (method === 'POST' && action === 'cancel') {
    const running = store.activeRuns().find(run => run.task_id === id)
    if (running) {
      runner.cancel(running.id)
      sendJson(res, 200, { cancelled: true })
      return
    }
    const paused = typeof runner.pausedRun === 'function' ? runner.pausedRun(id) : null
    if (paused) {
      runner.cancel(paused.runId)
      sendJson(res, 200, { cancelled: true })
      return
    }
    throw httpError(400, '该任务没有正在运行或暂停中的运行')
  }
  if (method === 'POST' && action === 'pause') {
    const running = store.activeRuns().find(run => run.task_id === id)
    if (!running) throw httpError(400, '该任务没有正在进行的运行')
    runner.pause(running.id)
    sendJson(res, 200, { paused: true })
    return
  }
  if (method === 'POST' && action === 'resume') {
    const paused = runner.pausedRun(id)
    if (paused) {
      const run = await runner.resume(paused.runId)
      sendJson(res, 200, { run })
      return
    }
    const resumable = runner.resumableRun(id)
    if (!resumable) throw httpError(400, '该任务没有可继续的暂停、意外中断或失败会话，请点击「运行」重新开始')
    const run = await runner.resume(resumable.id)
    sendJson(res, 200, { run })
    return
  }
  if (method === 'POST' && action === 'toggle') {
    const body = await readJsonBody(req)
    const current = store.getTask(id)
    if (!current) throw httpError(404, '审计任务不存在')
    const task = updateTask(store, id, { enabled: Boolean(body.enabled) })
    sendJson(res, 200, { task })
    return
  }
  if (method === 'GET' && action === 'report') {
    const format = (url.searchParams.get('format') ?? 'markdown').toLowerCase()
    const reportType = (url.searchParams.get('type') ?? 'standard').toLowerCase()
    const report = buildTaskReport(store, id, format, {
      type: reportType === 'skill' ? 'skill' : 'standard',
    })
    try {
      writeFileSync(join(reportsDir, report.filename), report.content)
    } catch {
      // archival copy is best-effort
    }
    res.writeHead(200, {
      'Content-Type': report.mime,
      'Content-Disposition': `attachment; filename="${report.filename}"`,
      'Cache-Control': 'no-store',
    })
    res.end(report.content)
    return
  }
  if (method === 'GET' && action === 'findings') {
    sendJson(res, 200, { findings: store.listFindings({ taskId: id }) })
    return
  }
  if (method === 'GET' && action === 'runs') {
    sendJson(res, 200, { runs: store.listRuns(id, 100) })
    return
  }
  throw httpError(404, '接口不存在')
}

async function handlePrompts(req, res, segments, context) {
  const { store } = context
  const method = req.method ?? 'GET'
  const id = segments[1]

  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { prompts: store.listPrompts() })
    return
  }
  if (method === 'GET' && id === 'export') {
    const prompts = store.listPrompts()
    const stamp = new Date().toISOString().slice(0, 10)
    res.writeHead(200, {
      'Content-Type': 'application/yaml; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-prompts-${stamp}.yml"`,
      'Cache-Control': 'no-store',
    })
    res.end(stringifyPromptsDocument(prompts))
    return
  }
  if (method === 'POST' && id === 'import') {
    const body = await readJsonBody(req)
    const records = parsePromptsDocument(body.yaml ?? '')
    if (records.length === 0) throw httpError(400, '备份文件中没有有效的提示词')
    let created = 0
    let updated = 0
    for (const record of records) {
      const result = store.upsertPromptByName(record)
      if (result.created) created += 1
      else updated += 1
    }
    sendJson(res, 200, { created, updated, total: records.length })
    return
  }
  if (method === 'POST' && segments.length === 1) {
    const body = await readJsonBody(req)
    const name = String(body.name ?? '').trim()
    if (!name) throw httpError(400, '提示词名称不能为空')
    if (store.getPromptByName(name)) throw httpError(400, '同名提示词已存在')
    const prompt = store.createPrompt({
      name,
      category: String(body.category ?? '').trim(),
      default_severity: normaliseSeverity(body.default_severity),
      content: String(body.content ?? ''),
      enabled: body.enabled !== false,
    })
    sendJson(res, 201, { prompt })
    return
  }
  if (method === 'PUT' && id === 'order' && segments.length === 2) {
    const body = await readJsonBody(req)
    const ids = Array.isArray(body.ids) ? body.ids.map(value => String(value)).filter(Boolean) : []
    if (ids.length === 0) throw httpError(400, '缺少提示词顺序')
    sendJson(res, 200, { prompts: store.reorderPrompts(ids) })
    return
  }
  if (method === 'PUT' && segments.length === 2) {
    const body = await readJsonBody(req)
    const current = store.getPrompt(id)
    if (!current) throw httpError(404, '提示词不存在')
    const name = String(body.name ?? current.name).trim()
    if (!name) throw httpError(400, '提示词名称不能为空')
    if (current.builtin && name !== current.name) {
      throw httpError(400, '内置提示词名称不可修改，可新建一个自定义提示词')
    }
    const duplicate = store.getPromptByName(name)
    if (duplicate && duplicate.id !== id) throw httpError(400, '同名提示词已存在')
    const prompt = store.updatePrompt(id, {
      name,
      category: body.category === undefined ? current.category : String(body.category).trim(),
      default_severity: body.default_severity === undefined ? current.default_severity : normaliseSeverity(body.default_severity),
      content: body.content === undefined ? current.content : String(body.content),
      enabled: body.enabled === undefined ? current.enabled : Boolean(body.enabled),
    })
    sendJson(res, 200, { prompt })
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    const prompt = store.getPrompt(id)
    if (!prompt) throw httpError(404, '提示词不存在')
    store.deletePrompt(id)
    sendJson(res, 200, { deleted: true })
    return
  }
  throw httpError(404, '接口不存在')
}

function resolveGlobalPromptMode(body, fallback = 'both') {
  if (Array.isArray(body.modes)) {
    const modes = new Set(body.modes.map(value => String(value).trim().toLowerCase()))
    if (modes.has('both') || (modes.has('prompts') && modes.has('skill'))) return 'both'
    if (modes.has('prompts')) return 'prompts'
    if (modes.has('skill')) return 'skill'
    return ''
  }
  const normalized = String(body.audit_mode ?? fallback).trim().toLowerCase()
  if (normalized === 'both' || normalized === 'all') return 'both'
  if (normalized === 'prompts') return 'prompts'
  if (normalized === 'skill' || normalized === 'skills') return 'skill'
  return ''
}

async function handleGlobalPrompts(req, res, segments, context) {
  const { store } = context
  const method = req.method ?? 'GET'
  const id = segments[1]

  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { globalPrompts: store.listGlobalPrompts() })
    return
  }
  if (method === 'POST' && segments.length === 1) {
    const body = await readJsonBody(req)
    const name = String(body.name ?? '').trim()
    if (!name) throw httpError(400, '全局提示词名称不能为空')
    if (store.getGlobalPromptByName(name)) throw httpError(400, '同名全局提示词已存在')
    const content = String(body.content ?? '')
    if (!content.trim()) throw httpError(400, '全局提示词内容不能为空')
    const auditMode = resolveGlobalPromptMode(body)
    if (!auditMode) throw httpError(400, '请至少选择一种适用的审计模式')
    const globalPrompt = store.createGlobalPrompt({
      name,
      content,
      audit_mode: auditMode,
      enabled: body.enabled !== false,
    })
    sendJson(res, 201, { globalPrompt })
    return
  }
  if (method === 'PUT' && segments.length === 2) {
    const body = await readJsonBody(req)
    const current = store.getGlobalPrompt(id)
    if (!current) throw httpError(404, '全局提示词不存在')
    const name = String(body.name ?? current.name).trim()
    if (!name) throw httpError(400, '全局提示词名称不能为空')
    const duplicate = store.getGlobalPromptByName(name)
    if (duplicate && duplicate.id !== id) throw httpError(400, '同名全局提示词已存在')
    const content = body.content === undefined ? current.content : String(body.content)
    if (!content.trim()) throw httpError(400, '全局提示词内容不能为空')
    const auditMode = resolveGlobalPromptMode(body, current.audit_mode)
    if (!auditMode) throw httpError(400, '请至少选择一种适用的审计模式')
    const globalPrompt = store.updateGlobalPrompt(id, {
      name,
      content,
      audit_mode: auditMode,
      enabled: body.enabled === undefined ? current.enabled : Boolean(body.enabled),
    })
    sendJson(res, 200, { globalPrompt })
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    const globalPrompt = store.getGlobalPrompt(id)
    if (!globalPrompt) throw httpError(404, '全局提示词不存在')
    store.deleteGlobalPrompt(id)
    sendJson(res, 200, { deleted: true })
    return
  }
  throw httpError(404, '接口不存在')
}

async function handleSkills(req, res, segments, context) {
  const { store, invalidateSkills, dataDir } = context
  const method = req.method ?? 'GET'
  const id = segments[1]
  const action = segments[2]
  const stagedRoot = stagingRoot(dataDir)

  if (method === 'POST' && id === 'staging' && segments.length === 2) {
    sendJson(res, 201, { upload_id: createStagingUpload(stagedRoot) })
    return
  }
  if (method === 'POST' && id === 'staging' && action === 'file') {
    const body = await readJsonBody(req)
    const base64 = String(body.content ?? '').replace(/^data:[^,]*,/, '')
    if (!base64.trim()) throw httpError(400, '没有收到文件内容')
    const buffer = decodeBase64Strict(base64, '文件内容')
    const saved = writeStagedFile(stagedRoot, body.upload_id, body.path, buffer)
    sendJson(res, 201, saved)
    return
  }
  if (method === 'DELETE' && id === 'staging' && segments.length === 3) {
    deleteStagingUpload(stagedRoot, action)
    sendJson(res, 200, { deleted: true })
    return
  }
  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { skills: store.listSkills().map(publicSkill) })
    return
  }
  if (method === 'GET' && id === 'export' && action === 'zip') {
    sendZip(res, buildAllSkillsArchive(store), `audit-skills-${stampNow()}.zip`)
    return
  }
  if (method === 'GET' && action === 'export') {
    const skill = store.getSkill(id)
    if (!skill) throw httpError(404, 'Skill 不存在')
    sendZip(res, createZip(buildSkillFiles(skill)), `${slugify(skill.name)}-${stampNow()}.zip`)
    return
  }
  if (method === 'GET' && segments.length === 2) {
    const skill = store.getSkill(id)
    if (!skill) throw httpError(404, 'Skill 不存在')
    sendJson(res, 200, { skill: publicSkill(skill) })
    return
  }
  if (method === 'POST' && id === 'import-files') {
    const body = await readJsonBody(req)
    const files = Array.isArray(body.files) ? body.files : []
    if (files.length === 0) throw httpError(400, '没有收到要导入的文件')
    const groups = groupSkillFiles(files)
    const result = importSkillGroups(store, groups, invalidateSkills, body.conflict)
    sendJson(res, 200, result)
    return
  }
  if (method === 'POST' && id === 'import-zip') {
    const body = await readJsonBody(req)
    const base64 = String(body.zip ?? body.data ?? '').replace(/^data:[^,]*,/, '')
    if (!base64.trim()) throw httpError(400, '没有收到压缩包内容')
    const buffer = decodeBase64Strict(base64, '压缩包内容')
    if (buffer.length === 0) throw httpError(400, '压缩包内容为空')
    const files = await readArchive(buffer)
    if (files.length === 0) throw httpError(400, '压缩包中没有可读取的文件')
    const groups = groupSkillFiles(files)
    const result = importSkillGroups(store, groups, invalidateSkills, body.conflict)
    sendJson(res, 200, result)
    return
  }
  if (method === 'POST' && segments.length === 1) {
    const body = await readJsonBody(req)
    const staged = resolveStagedReferences(dataDir, body.references)
    let fields = normaliseSkillInput({ ...body, references: staged.references })
    const existing = store.getSkillByName(fields.name)
    const mode = conflictMode(body.conflict)
    if (existing && !mode) throw skillConflictError([fields.name])
    if (existing && mode === 'overwrite') {
      // 全量更新：先删掉同名 Skill（含 DSH 镜像），再按提交内容新建。
      removeSkillFromDsh(existing)
      invalidateSkills()
      store.deleteSkill(existing.id)
    } else if (existing) {
      fields = renameSkillFields(fields, uniqueSkillName(store, fields.name))
    }
    const skill = store.createSkill({ ...fields, builtin: false })
    dropStagedUploads(stagedRoot, staged.uploadIds)
    sendJson(res, 201, { skill: publicSkill(skill), dsh: syncSkillMirror(skill, invalidateSkills) })
    return
  }
  if (method === 'PUT' && segments.length === 2) {
    const body = await readJsonBody(req)
    const current = store.getSkill(id)
    if (!current) throw httpError(404, 'Skill 不存在')
    const staged = resolveStagedReferences(dataDir, body.references)
    const fields = normaliseSkillInput({ ...body, references: staged.references }, current)
    if (!fields.name) throw httpError(400, 'Skill 名称不能为空')
    const duplicate = store.getSkillByName(fields.name)
    if (duplicate && duplicate.id !== id) throw httpError(400, '同名 Skill 已存在')
    const skill = store.updateSkill(id, fields)
    dropStagedUploads(stagedRoot, staged.uploadIds)
    sendJson(res, 200, { skill: publicSkill(skill), dsh: syncSkillMirror(skill, invalidateSkills) })
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    const skill = store.getSkill(id)
    if (!skill) throw httpError(404, 'Skill 不存在')
    removeSkillFromDsh(skill)
    // Drop the mirrored `/skill-name` from DSH's catalog right away instead of
    // waiting for the file watcher (a directory removal is not seen by it).
    invalidateSkills()
    store.deleteSkill(id)
    sendJson(res, 200, { deleted: true })
    return
  }
  throw httpError(404, '接口不存在')
}

/**
 * Import parsed SKILL.md packages.
 *
 * 遇到同名 Skill 时按 `conflict` 处理：'overwrite' 删除旧记录后新建（全量替换），
 * 'rename' 在原名称后追加当前时间后新建；未指定时返回 409，让前端询问用户。
 */
function importSkillGroups(store, groups, invalidate = () => {}, conflict = '') {
  if (!Array.isArray(groups) || groups.length === 0) throw httpError(400, '没有找到可导入的 SKILL.md')
  const prepared = groups.map(group => {
    try {
      return normaliseSkillInput({
        skill_md: group.skill_md,
        references: group.references,
      })
    } catch (error) {
      throw httpError(Number(error?.status) || 400, String(error?.message ?? error))
    }
  })

  const duplicates = prepared
    .filter(fields => store.getSkillByName(fields.name))
    .map(fields => fields.name)
  const mode = conflictMode(conflict)
  if (duplicates.length > 0 && !mode) throw skillConflictError([...new Set(duplicates)])

  let created = 0
  let updated = 0
  let renamed = 0
  let dshSynced = 0
  const imported = []
  for (const fields of prepared) {
    const existing = store.getSkillByName(fields.name)
    let target = fields
    if (existing && mode === 'overwrite') {
      removeSkillFromDsh(existing)
      invalidate()
      store.deleteSkill(existing.id)
      updated += 1
    } else if (existing) {
      target = renameSkillFields(fields, uniqueSkillName(store, fields.name))
      created += 1
      renamed += 1
    } else {
      created += 1
    }
    const skill = store.createSkill({ ...target, builtin: false })
    if (syncSkillMirror(skill, invalidate).synced) dshSynced += 1
    imported.push({ id: skill.id, name: skill.name })
  }
  return { created, updated, total: groups.length, skills: imported, renamed, dsh_synced: dshSynced }
}

/** 严格校验并解码 Base64；Buffer.from 对非法字符过于宽松，必须提前拦截。 */
function decodeBase64Strict(value, label) {
  const cleaned = String(value ?? '').replace(/\s+/g, '')
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw httpError(400, `${label}不是合法的 Base64`)
  }
  return Buffer.from(cleaned, 'base64')
}

/** 规范化前端传来的冲突处理方式，非法值按“未选择”处理。 */
function conflictMode(value) {
  const mode = String(value ?? '').trim().toLowerCase()
  return mode === 'overwrite' || mode === 'rename' ? mode : ''
}

/**
 * 把临时上传区里的文件读成 Base64，替换前端只传的 `staging_key`。
 * 保存成功后调用方再用返回的 uploadIds 清理临时目录。
 */
function resolveStagedReferences(dataDir, references) {
  const list = Array.isArray(references) ? references : null
  if (!list) return { references, uploadIds: [] }
  const root = stagingRoot(dataDir)
  const uploadIds = new Set()
  const resolved = list.map(item => {
    const key = String(item?.staging_key ?? '').trim()
    if (!key) return item
    const buffer = readStagedFile(root, key)
    if (!buffer) {
      throw httpError(400, `上传的参考文件已过期，请重新上传：${String(item?.path ?? key)}`)
    }
    const uploadId = uploadIdOf(key)
    if (uploadId) uploadIds.add(uploadId)
    return {
      path: item?.path,
      content: buffer.toString('base64'),
      encoding: BINARY_ENCODING,
      size: buffer.length,
    }
  })
  return { references: resolved, uploadIds: [...uploadIds] }
}

/** 保存成功后删除本次上传的临时目录；失败时保留，便于重试。 */
function dropStagedUploads(root, uploadIds) {
  for (const uploadId of uploadIds ?? []) deleteStagingUpload(root, uploadId)
}

/** 同名冲突：409 + 冲突名称列表，前端据此弹框询问。 */
function skillConflictError(names) {
  const error = httpError(409, `同名 Skill 已存在：${names.join('、')}`)
  error.conflict = { type: 'skill-name', names }
  return error
}

/** 重命名规则：原名后追加当前时间（精确到分），仍冲突则继续追加。 */
function uniqueSkillName(store, base) {
  const stamp = minuteStamp()
  let name = `${base}${stamp}`
  while (store.getSkillByName(name)) name += stamp
  return name
}

function minuteStamp() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`
}

/** 改名后重建 SKILL.md，保证 frontmatter 的 name 与记录一致。 */
function renameSkillFields(fields, name) {
  const manifest = {
    ...(fields.manifest && typeof fields.manifest === 'object' ? fields.manifest : {}),
    name,
  }
  const skillMd = buildSkillMarkdown({
    manifest,
    content: fields.content,
    name,
    description: fields.description,
    category: fields.category,
  })
  return { ...fields, name, manifest, skill_md: skillMd }
}

/** Mirror a skill into DSH; failures must never break the import/save request. */
function syncSkillMirror(skill, invalidate = () => {}) {
  try {
    const result = syncSkillToDsh(skill)
    // Disabling a skill removes its mirror inside sync, so refresh either way.
    invalidate()
    return result
  } catch (error) {
    return { synced: false, reason: 'io-error', error: String(error?.message ?? error) }
  }
}

function buildAllSkillsArchive(store) {
  const skills = store.listSkills()
  if (skills.length === 0) throw httpError(400, '没有可导出的 Skill')
  const entries = []
  const usedNames = new Set()
  for (const skill of skills) {
    let slug = slugify(skill.name)
    if (usedNames.has(slug)) slug = `${slug}-${skill.id.slice(-4)}`
    usedNames.add(slug)
    for (const file of buildSkillFiles(skill)) {
      entries.push({
        path: `${slug}/${file.path}`,
        content: file.content,
        ...(file.encoding ? { encoding: file.encoding } : {}),
      })
    }
  }
  return createZip(entries)
}

function sendZip(res, buffer, filename) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  })
  res.end(buffer)
}

function slugify(name) {
  const slug = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'skill'
}

function stampNow() {
  return new Date().toISOString().slice(0, 10)
}

async function handleFindings(req, res, segments, context) {
  const { store } = context
  const method = req.method ?? 'GET'
  const id = segments[1]

  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { findings: store.listFindings() })
    return
  }
  if (method === 'PATCH' && segments.length === 2) {
    const body = await readJsonBody(req)
    if (body.status !== undefined && !FINDING_STATUSES.includes(body.status)) {
      throw httpError(400, '无效的漏洞状态')
    }
    const updated = store.updateFinding(id, {
      status: body.status,
      status_note: body.status_note,
    })
    if (!updated) throw httpError(404, '漏洞记录不存在')
    sendJson(res, 200, { finding: updated })
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    if (!store.deleteFinding(id)) throw httpError(404, '漏洞记录不存在')
    sendJson(res, 200, { deleted: true })
    return
  }
  throw httpError(404, '接口不存在')
}

async function handleRuns(req, res, segments, context) {
  const { store, runner, dataDir } = context
  const method = req.method ?? 'GET'
  const id = segments[1]
  const action = segments[2]

  if (method === 'GET' && segments.length === 1) {
    sendJson(res, 200, { runs: store.listRuns(undefined, 100) })
    return
  }
  if (method === 'GET' && action === 'trajectory') {
    const run = store.getRun(id)
    if (!run) throw httpError(404, '运行记录不存在')
    const trajectory = run.trajectory_path
    if (!trajectory || !existsSync(trajectory)) throw httpError(404, '该运行没有轨迹文件')
    const root = resolve(dataDir)
    if (!resolve(trajectory).startsWith(root + sep)) throw httpError(403, '轨迹文件不在插件数据目录内')
    const content = readFileSync(trajectory)
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': `attachment; filename="${run.id}.jsonl"`,
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
    })
    res.end(content)
    return
  }
  if (method === 'DELETE' && segments.length === 2) {
    const run = store.getRun(id)
    if (!run) throw httpError(404, '运行记录不存在')
    if (run.status === 'running' || run.status === 'paused') {
      throw httpError(409, '运行中的记录不能删除，请先取消运行')
    }
    store.deleteRun(id)
    const trajectory = run.trajectory_path
    if (trajectory && resolve(trajectory).startsWith(resolve(dataDir) + sep)) {
      try {
        unlinkSync(trajectory)
      } catch {
        // Trajectory already missing; the record is still removed.
      }
    }
    sendJson(res, 200, { deleted: true })
    return
  }
  if (method === 'POST' && action === 'cancel') {
    runner.cancel(id)
    sendJson(res, 200, { cancelled: true })
    return
  }
  if (method === 'POST' && action === 'pause') {
    runner.pause(id)
    sendJson(res, 200, { paused: true })
    return
  }
  if (method === 'POST' && action === 'resume') {
    const run = await runner.resume(id)
    sendJson(res, 200, { run })
    return
  }
  throw httpError(404, '接口不存在')
}

/** List child directories for the task form's directory picker. */
function handleDirectoryList(res, url) {
  const raw = String(url.searchParams.get('path') ?? '').trim()
  if (!raw) {
    const roots = process.platform === 'win32'
      ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => `${letter}:\\`).filter(path => existsSync(path))
      : ['/']
    sendJson(res, 200, {
      path: '',
      parent: null,
      dirs: roots.map(path => ({ name: path, path })),
    })
    return
  }
  const normalized = process.platform === 'win32' && /^[A-Za-z]:$/.test(raw) ? `${raw}\\` : raw
  const target = resolve(normalized)
  let info
  try {
    info = statSync(target)
  } catch {
    throw httpError(404, '目录不存在或无法访问')
  }
  if (!info.isDirectory()) throw httpError(400, '所选路径不是目录')
  const parent = dirname(target)
  const dirs = readdirSync(target, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => ({ name: entry.name, path: join(target, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  sendJson(res, 200, { path: target, parent: parent === target ? null : parent, dirs })
}

function serveStatic(res, base) {
  const name = base === '/' ? 'index.html' : base.replace(/^\//, '')
  const mime = STATIC_FILES[name]
  if (!mime) {
    sendJson(res, 404, { error: 'Not found' })
    return
  }
  try {
    const content = readFileSync(join(WEB_ROOT, name))
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' })
    res.end(content)
  } catch {
    sendJson(res, 500, { error: 'UI 资源缺失，请重新安装插件' })
  }
}

async function readJsonBody(req) {
  return new Promise((resolvePromise, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(httpError(400, '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** 二进制参考文件不在前端预览，只返回路径与大小。 */
function publicSkill(skill) {
  if (!skill || !Array.isArray(skill.references)) return skill
  return {
    ...skill,
    references: skill.references.map(reference => (
      reference?.encoding === BINARY_ENCODING
        ? {
            path: reference.path,
            encoding: BINARY_ENCODING,
            size: Number(reference.size) || 0,
          }
        : reference
    )),
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}
