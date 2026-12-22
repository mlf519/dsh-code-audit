const API = '/dsh-code-audit/api'

const LABELS = {
  taskStatus: { draft: '草稿', scheduled: '已排期', running: '运行中', paused: '已暂停', interrupted: '意外中断', completed: '已完成', failed: '失败', cancelled: '已取消' },
  findingStatus: { open: '待确认', verified: '已确认', ignored: '已忽略', false_positive: '误报', fixed: '已修复' },
  severity: { critical: '严重', high: '高危', medium: '中危', low: '低危', info: '提示' },
  trigger: { manual: '手动', schedule: '定时', tool: 'Agent 工具' },
  schedule: { manual: '手动触发', once: '定时一次', cron: 'Cron 周期', interval: '固定间隔' },
  runStatus: { running: '运行中', paused: '已暂停', interrupted: '意外中断', completed: '已完成', failed: '失败', cancelled: '已取消' },
}

const PAGE_SIZE = 10
// Skill 参考文件上传限制：单文件与单次上传合计均不超过 48MB（与服务端暂存/保存校验一致）。
const MAX_UPLOAD_FILE_BYTES = 48 * 1024 * 1024
// 导入文件会编码进 JSON 请求体（Base64/转义后体积膨胀），按编码后大小限制在 100MB 以内，低于服务端 128MB 上限。
const MAX_IMPORT_ENCODED_BYTES = 100 * 1024 * 1024

const state = {
  data: null,
  tab: 'tasks',
  filters: { task: '', status: '', severity: '', q: '' },
  pages: { tasks: 1, findings: 1, runs: 1, sessions: 1 },
  search: { tasks: '', findings: '', runs: '', sessions: '' },
  modalOpen: false,
  lastRender: 0,
  models: null,
  sessions: [],
  sessionCount: 0,
  sessionView: 'active',
  selectedSessions: new Set(),
  // 拖拽排序期间禁用轮询重渲染，避免打断拖拽。
  promptDragging: false,
  // taskId -> 'pause' | 'cancel'，请求已发出但任务状态尚未更新的等待态。
  taskOps: {},
}

const panel = () => document.getElementById('panel')

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Case-insensitive keyword match across a list of fields. */
function matchesSearch(item, query, fields) {
  const keyword = String(query ?? '').trim().toLowerCase()
  if (!keyword) return true
  return fields.some(field => String(item?.[field] ?? '').toLowerCase().includes(keyword))
}

/** Slice one page (10 rows) out of a list and clamp the stored page number. */
function pageOf(items, key) {
  const total = items.length
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const page = Math.min(Math.max(1, Number(state.pages[key]) || 1), pages)
  state.pages[key] = page
  const start = (page - 1) * PAGE_SIZE
  return { items: items.slice(start, start + PAGE_SIZE), page, pages, total, start }
}

/** Pager controls shared by every tab. */
function pagerHtml(key, { page, pages, total }) {
  if (total <= PAGE_SIZE) return `<div class="pager"><span class="path">共 ${total} 条</span></div>`
  return `<div class="pager">
    <button class="btn small" data-action="page" data-tab="${key}" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
    <span class="path">第 ${page} / ${pages} 页 · 共 ${total} 条</span>
    <button class="btn small" data-action="page" data-tab="${key}" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button>
  </div>`
}

function fmtDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = number => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function toLocalInput(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = number => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${String(seconds % 60).padStart(2, '0')} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

function runElapsed(run) {
  const start = Date.parse(run?.started_at ?? '')
  if (Number.isNaN(start)) return ''
  const end = run.finished_at ? Date.parse(run.finished_at) : Date.now()
  if (Number.isNaN(end)) return ''
  return fmtDuration(end - start)
}

/** Approximate scan progress for a task's latest run or a run row. */
function progressHtml(run) {
  if (!run) return '<span class="path">—</span>'
  const progress = run.progress ?? {}
  const running = run.status === 'running'
  const percent = Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Number(progress.percent)))
    : null
  const parts = []
  let retryBadge = ''
  const scope = progress.scope && typeof progress.scope === 'object' ? progress.scope : null
  if (progress.stage) parts.push(progress.stage)
  if (progress.total) {
    // Skill 模式只有一个审计单元，直接展示 Skill 名称而不是「类型 0/1」。
    if (scope?.mode === 'skill') {
      const skillName = Array.isArray(scope.units) && scope.units[0] ? ` ${scope.units[0]}` : ''
      parts.push(`Skill${skillName} ${progress.done ?? 0}/${progress.total}`)
    } else {
      parts.push(`类型 ${progress.done ?? 0}/${progress.total}`)
    }
  }
  if (progress.steps) parts.push(`${progress.steps} 步`)
  if (progress.toolCalls) parts.push(`${progress.toolCalls} 次工具调用`)
  if (progress.findings) parts.push(`${progress.findings} 个漏洞`)
  const agents = progress.subagents
  if (agents && (agents.total || agents.running || agents.queued || agents.done || agents.failed)) {
    let text = `子 agent ${Number(agents.running) || 0}/${Number(agents.total) || 0}`
    if (Number(agents.queued)) text += `，排队 ${agents.queued}`
    if (Number(agents.done)) text += `，完成 ${agents.done}`
    if (Number(agents.failed)) text += `，失败 ${agents.failed}`
    parts.push(text)
  }
  const typeList = Array.isArray(progress.types) ? progress.types : []
  const failedTypes = typeList
    .filter(item => item?.status === 'failed')
    .map(item => String(item?.name ?? ''))
    .filter(Boolean)
  if (failedTypes.length) parts.push(`失败类型 ${failedTypes.join('、')}`)
  if (running) {
    const elapsed = runElapsed(run)
    if (elapsed) parts.push(`已运行 ${elapsed}`)
    if (progress.prompt) parts.push(progress.prompt)
    if (progress.retry) {
      const digest = progress.retry
      // 与后端等待阶段对应：截断续跑、自动继续、失败重启分别展示。
      const style = digest.truncated
        ? { badge: '等待续跑', action: '续跑' }
        : digest.interrupted
          ? { badge: '等待自动继续', action: '继续' }
          : { badge: '等待失败重启', action: '重启' }
      retryBadge = `<span class="badge medium">${esc(style.badge)}</span> `
      let at = ''
      const when = digest.at ? new Date(digest.at) : null
      if (when && !Number.isNaN(when.getTime())) {
        const pad = value => String(value).padStart(2, '0')
        at = `，${pad(when.getHours())}:${pad(when.getMinutes())} ${style.action}`
      }
      // 阶段名与徽章已写明等待类型，这里只补充第几次重启与预计时间。
      parts.push(`第 ${digest.attempt ?? '?'}/${digest.limit ?? '?'} 次${at}`)
    } else if (progress.retryAttempt) {
      const current = progress.retryAttempt
      const badge = current.truncated
        ? '续跑'
        : current.interrupted
          ? '自动继续'
          : '失败重启'
      // 重试执行期间保留次数徽章，进度上报改写阶段与 note 后仍能看到第几次重启。
      retryBadge = `<span class="badge medium">${esc(`${badge} ${current.attempt ?? '?'}/${current.limit ?? '?'}`)}</span> `
    }
  }
  const metaTitle = typeList.length
    ? typeList.map(item => `${item?.name ?? '未知'}：${item?.status ?? ''}${item?.note ? `（${item.note}）` : ''}`).join('\n')
    : ''
  const indeterminate = percent === null && running
  const width = percent === null ? (running ? 35 : 0) : percent
  return `<div class="progress ${esc(run.status)}">
    <div class="progress-bar${indeterminate ? ' indeterminate' : ''}"><span style="width:${width}%"></span></div>
    <div class="progress-meta"${metaTitle ? ` title="${esc(metaTitle)}"` : ''}>${retryBadge}${esc(parts.join(' · ') || '—')}</div>
    ${progress.note ? `<div class="progress-note" title="${esc(progress.note)}">${esc(progress.note)}</div>` : ''}
  </div>`
}

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    // Session/task listings change on every action; never serve a cached copy.
    cache: 'no-store',
    ...options,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  let payload = {}
  try {
    payload = await response.json()
  } catch {
    payload = {}
  }
  if (!response.ok) {
    const error = new Error(payload.error || `请求失败（${response.status}）`)
    error.status = response.status
    error.payload = payload
    throw error
  }
  return payload
}

let toastTimer = null
function toast(message, isError = false) {
  const node = document.getElementById('toast')
  node.textContent = message
  node.className = `toast${isError ? ' error' : ''}`
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => node.classList.add('hidden'), 3200)
}

function download(url) {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = ''
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

function badge(value, label, kind = value) {
  return `<span class="badge ${esc(kind)}">${esc(label)}</span>`
}

function taskLabel(task) {
  return `<span>${esc(task.name)}</span>`
}

// 弹窗关闭（包括遮罩点击与 Esc）时执行的清理回调，例如清理 Skill 上传暂存目录。
let modalCleanup = null

function openModal(title, bodyHtml, footHtml, onMount) {
  const overlay = document.getElementById('overlay')
  const modal = document.getElementById('modal')
  modalCleanup = null
  modal.innerHTML = `
    <div class="modal-head">
      <h2>${esc(title)}</h2>
      <button class="x" type="button" data-close="1">×</button>
    </div>
    <div class="modal-body">${bodyHtml}</div>
    <div class="modal-foot">${footHtml}</div>`
  overlay.classList.remove('hidden')
  state.modalOpen = true
  modal.querySelector('[data-close]')?.addEventListener('click', closeModal)
  if (onMount) onMount(modal)
}

function closeModal() {
  const cleanup = modalCleanup
  modalCleanup = null
  try {
    cleanup?.()
  } catch {
    // 忽略清理异常，弹窗本身仍需正常关闭
  }
  document.getElementById('overlay').classList.add('hidden')
  document.getElementById('modal').innerHTML = ''
  state.modalOpen = false
}

// Directory browser as a nested dialog so the task form stays visible behind it.
function openDirPicker(startPath, onPick) {
  const overlay = document.createElement('div')
  overlay.className = 'overlay overlay-nested'
  overlay.innerHTML = `
    <div class="modal dir-dialog" role="dialog" aria-modal="true" aria-label="选择代码目录">
      <div class="modal-head">
        <h2>选择代码目录</h2>
        <button class="x" type="button" data-dir-close>×</button>
      </div>
      <div class="modal-body">
        <div class="dir-bar">
          <button class="btn small" type="button" data-dir-root>根目录</button>
          <button class="btn small" type="button" data-dir-up>上一级</button>
          <input class="dir-path" data-dir-path placeholder="输入目录路径后回车">
          <button class="btn small" type="button" data-dir-go>前往</button>
        </div>
        <div class="dir-crumbs" data-dir-crumbs></div>
        <div class="dir-list" data-dir-list></div>
      </div>
      <div class="modal-foot">
        <span class="path" data-dir-current></span>
        <span class="btn-group">
          <button class="btn ghost" type="button" data-dir-close>取消</button>
          <button class="btn primary" type="button" data-dir-pick>选择当前目录</button>
        </span>
      </div>
    </div>`
  document.body.appendChild(overlay)

  const list = overlay.querySelector('[data-dir-list]')
  const pathInput = overlay.querySelector('[data-dir-path]')
  const currentLabel = overlay.querySelector('[data-dir-current]')
  const crumbs = overlay.querySelector('[data-dir-crumbs]')
  const current = { path: '', parent: null }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey, true)
    overlay.remove()
  }
  const onKey = event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }
  document.addEventListener('keydown', onKey, true)

  const renderCrumbs = path => {
    crumbs.innerHTML = ''
    if (!path) {
      crumbs.textContent = '请选择盘符或根目录'
      return
    }
    const parts = []
    let acc = ''
    const normalized = path.replaceAll('\\', '/')
    for (const segment of normalized.split('/').filter(Boolean)) {
      if (!acc && /^[A-Za-z]:$/.test(segment)) acc = `${segment}/`
      else acc = acc ? acc.replace(/\/?$/, '/') + segment : `/${segment}`
      // Windows 盘符根目录需保留盘符后的反斜杠，否则 resolve('D:') 会落到 D 盘当前工作目录。
      const crumbPath = /^[A-Za-z]:\/$/.test(acc) ? `${segment}:\\` : (acc.replace(/\/$/, '') || '/')
      parts.push({ name: segment, path: crumbPath })
    }
    if (parts.length === 0) {
      crumbs.textContent = '/'
      return
    }
    parts.forEach((part, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'dir-crumb'
      button.textContent = part.name
      button.addEventListener('click', () => loadDirs(part.path))
      crumbs.appendChild(button)
      if (index < parts.length - 1) {
        const separator = document.createElement('span')
        separator.className = 'dir-crumb-sep'
        separator.textContent = '/'
        crumbs.appendChild(separator)
      }
    })
  }

  const loadDirs = async path => {
    list.innerHTML = '<div class="dir-empty">加载中…</div>'
    try {
      const payload = await api(`/fs/dirs?path=${encodeURIComponent(path)}`)
      current.path = payload.path
      current.parent = payload.parent
      pathInput.value = payload.path
      currentLabel.textContent = payload.path || '未选择目录'
      renderCrumbs(payload.path)
      list.innerHTML = payload.dirs.length === 0
        ? '<div class="dir-empty">该目录下没有子目录</div>'
        : payload.dirs.map(dir => `<button class="dir-item" type="button" data-dir="${esc(dir.path)}" title="${esc(dir.path)}"><span class="dir-name">${esc(dir.name)}</span><span class="dir-full">${esc(dir.path)}</span></button>`).join('')
    } catch (error) {
      current.path = ''
      current.parent = null
      currentLabel.textContent = '未选择目录'
      renderCrumbs('')
      list.innerHTML = `<div class="dir-empty">${esc(error.message)}</div>`
      if (path) {
        toast('无法访问该目录，已返回根目录', true)
        loadDirs('')
      }
    }
  }

  overlay.addEventListener('click', event => {
    if (event.target === overlay) close()
  })
  overlay.querySelectorAll('[data-dir-close]').forEach(button => button.addEventListener('click', close))
  overlay.querySelector('[data-dir-root]').addEventListener('click', () => loadDirs(''))
  overlay.querySelector('[data-dir-up]').addEventListener('click', () => {
    if (current.parent) loadDirs(current.parent)
    else toast('已经是根目录', true)
  })
  overlay.querySelector('[data-dir-go]').addEventListener('click', () => loadDirs(pathInput.value.trim()))
  pathInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      loadDirs(pathInput.value.trim())
    }
  })
  list.addEventListener('click', event => {
    const item = event.target.closest('[data-dir]')
    if (item) loadDirs(item.dataset.dir)
  })
  overlay.querySelector('[data-dir-pick]').addEventListener('click', () => {
    const chosen = current.path || pathInput.value.trim()
    if (!chosen) return toast('请先选择目录', true)
    onPick(chosen)
    close()
  })

  loadDirs(startPath)
}

async function load({ silent = false } = {}) {
  try {
    const scroll = window.scrollY
    state.data = await api('/state')
    if (state.models === null) await ensureModels()
    renderAll()
    if (silent) window.scrollTo(0, scroll)
    state.lastRender = Date.now()
  } catch (error) {
    if (!silent) toast(error.message, true)
  }
}

function renderAll() {
  if (!state.data) return
  renderStats()
  renderCounts()
  renderPanel()
  document.getElementById('data-dir').textContent = `数据目录：${state.data.dataDir}`
}

function renderStats() {
  const stats = state.data.stats
  const stateHint = [
    stats.paused ? `${stats.paused} 个已暂停` : '',
    stats.interrupted ? `${stats.interrupted} 个意外中断` : '',
  ].filter(Boolean).join(' · ')
  const cards = [
    { label: '审计任务', value: stats.tasks, hint: `${stats.scheduled} 个已排期` },
    { label: '运行中', value: stats.running, hint: stateHint || '并发审计会话' },
    { label: '待确认漏洞', value: stats.openFindings, hint: '需要人工复核' },
    { label: '已确认漏洞', value: stats.verifiedFindings, hint: '验证通过的风险' },
    { label: '已忽略/误报', value: stats.ignoredFindings, hint: '不再跟踪' },
  ]
  document.getElementById('stats').innerHTML = cards
    .map(card => `<div class="stat"><div class="label">${card.label}</div><div class="value">${card.value}</div><div class="hint">${card.hint}</div></div>`)
    .join('')
}

function renderCounts() {
  const sessionCount = document.getElementById('count-sessions')
  if (sessionCount) sessionCount.textContent = state.sessionCount ?? state.sessions.length
  if (!state.data) return
  document.getElementById('count-tasks').textContent = state.data.tasks.length
  document.getElementById('count-findings').textContent = state.data.findings.length
  const globalPromptCount = document.getElementById('count-global-prompts')
  if (globalPromptCount) globalPromptCount.textContent = (state.data.globalPrompts ?? []).length
  document.getElementById('count-prompts').textContent = state.data.prompts.length
  document.getElementById('count-skills').textContent = state.data.skills.length
  document.getElementById('count-runs').textContent = state.data.runs.length
}

function renderPanel() {
  if (!state.data && state.tab !== 'sessions') return
  const render = {
    tasks: renderTasks,
    findings: renderFindings,
    'global-prompts': renderGlobalPrompts,
    prompts: renderPrompts,
    skills: renderSkills,
    runs: renderRuns,
    sessions: renderSessions,
    settings: renderSettings,
  }[state.tab]
  panel().innerHTML = render()
  bindPanelExtras()
}

function renderTasks() {
  const query = state.search.tasks
  const tasks = state.data.tasks.filter(task =>
    matchesSearch(task, query, ['name', 'repo_path', 'description', 'status', 'skill_name']),
  )
  const page = pageOf(tasks, 'tasks')
  const rows = page.items.map(task => {
    const running = task.status === 'running'
    const paused = task.status === 'paused'
    const interrupted = task.status === 'interrupted'
    const op = state.taskOps[task.id]
    // 运行中支持暂停/取消等待态；暂停任务支持取消等待态，其他状态变化后清理残留。
    const pendingOp = op && ((running && (op === 'pause' || op === 'cancel')) || (paused && op === 'cancel')) ? op : null
    if (op && !pendingOp) delete state.taskOps[task.id]
    // 审计范围变更后原会话无法继续，只能重新开始；仅对可恢复状态给出提示。
    const scopeChanged = Boolean(task.scope_changed)
    const canResumeBase = paused || interrupted
      || (task.status === 'failed' && Boolean(task.latest_run?.session_id))
    const showScopeChanged = scopeChanged && canResumeBase
    const resumable = !scopeChanged && canResumeBase
    const needsRestart = scopeChanged && canResumeBase
    const disabledPromptNames = Array.isArray(task.disabled_prompt_names) ? task.disabled_prompt_names : []
    const promptBadges = [
      ...task.prompt_names.map(name => `<span class="badge info">${esc(name)}</span>`),
      ...disabledPromptNames.map(name => `<span class="badge ignored" title="该提示词已禁用，不会纳入审计">${esc(name)}（已禁用）</span>`),
    ]
    const promptNames = promptBadges.length
      ? promptBadges.join(' ')
      : '<span class="path">未选择提示词</span>'
    const scope = task.audit_mode === 'skill'
      ? (task.skill_name
          ? `<span class="badge skill">Skill</span> <span class="badge info">${esc(task.skill_name)}</span>`
          : '<span class="badge danger">Skill 已删除</span>')
      : promptNames
    const schedule = task.schedule_type === 'manual'
      ? `<span class="badge manual">手动</span>`
      : `<span class="badge ${task.schedule_type}">${LABELS.schedule[task.schedule_type] ?? task.schedule_type}</span>${task.next_run_at ? `<small class="path">下次：${esc(fmtDate(task.next_run_at))}</small>` : ''}`
    return `<tr>
      <td class="title-cell">${taskLabel(task)}<small>${esc(task.repo_path)}</small></td>
      <td>${scope}</td>
      <td class="nowrap">${schedule}</td>
      <td>${badge(task.status, LABELS.taskStatus[task.status] ?? task.status)}${task.enabled ? '' : ' <span class="path">调度停用</span>'}${showScopeChanged ? '<small class="path" title="审计范围已变更，原会话无法继续，只能重新开始">范围已变更</small>' : ''}${task.schedule_error ? `<small class="path" style="display:block;color:#b42318" title="${esc(task.schedule_error)}">调度异常：${esc(String(task.schedule_error).slice(0, 40))}</small>` : ''}</td>
      <td>${progressHtml(task.latest_run)}</td>
      <td class="nowrap">${task.finding_stats.total} 个 / 待确认 ${task.finding_stats.open}</td>
      <td class="nowrap">${esc(fmtDate(task.last_run_at))}</td>
      <td class="nowrap"><div class="btn-group">
        ${running
          ? `<button class="btn small" data-action="pause-task" data-id="${task.id}" ${pendingOp ? 'disabled' : ''}>${pendingOp === 'pause' ? '暂停中…' : '暂停'}</button><button class="btn small danger" data-action="cancel-task" data-id="${task.id}" ${pendingOp ? 'disabled' : ''}>${pendingOp === 'cancel' ? '取消中…' : '取消'}</button>`
          : `${resumable
            ? `<button class="btn small primary" data-action="resume-task" data-id="${task.id}">继续</button><button class="btn small" data-action="run-task" data-id="${task.id}">重新开始</button>`
            : needsRestart
              ? `<button class="btn small primary" data-action="run-task" data-id="${task.id}" title="审计范围已变更，原会话无法继续，只能重新开始">重新开始</button>`
              : `<button class="btn small primary" data-action="run-task" data-id="${task.id}">运行</button>`}${paused
            ? `<button class="btn small danger" data-action="cancel-task" data-id="${task.id}" ${pendingOp ? 'disabled' : ''}>${pendingOp === 'cancel' ? '取消中…' : '取消'}</button>`
            : ''}`}
        <button class="btn small" data-action="edit-task" data-id="${task.id}">编辑</button>
        <button class="btn small" data-action="report-task" data-id="${task.id}">导出报告</button>
        <button class="btn small" data-action="toggle-task" data-id="${task.id}" data-enabled="${task.enabled ? '1' : '0'}">${task.enabled ? '停用调度' : '启用调度'}</button>
        <button class="btn small danger" data-action="delete-task" data-id="${task.id}">删除</button>
      </div></td>
    </tr>`
  }).join('')

  return `
    <div class="panel-head">
      <div><h2>审计任务</h2><div class="sub">支持按漏洞提示词或按审计 Skill 创建独立审计会话；未选择的范围不会被审计。</div></div>
      <div class="panel-actions">
        <button class="btn" data-action="export-task-report">导出报告</button>
        <button class="btn primary" data-action="new-task">新建任务</button>
      </div>
    </div>
    <div class="filters">
      <input type="search" data-search="tasks" placeholder="搜索任务名称、目录、状态…" value="${esc(query)}">
      <span class="path">共 ${page.total} 条</span>
    </div>
    ${page.total === 0
      ? (state.data.tasks.length === 0
          ? '<div class="empty"><strong>还没有审计任务</strong>新建任务，选择代码目录与审计范围后即可开始审计。<br><br><button class="btn primary" data-action="new-task">新建任务</button></div>'
          : '<div class="empty"><strong>没有匹配的任务</strong>换个关键词再试。</div>')
      : `<div class="table-wrap"><table class="resizable" data-table="tasks"><thead><tr><th>任务</th><th>审计范围</th><th>调度</th><th>状态</th><th>进度</th><th>漏洞</th><th>最近运行</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>${pagerHtml('tasks', page)}`}`
}

function renderFindings() {
  const filters = state.filters
  const tasks = state.data.tasks
  let findings = state.data.findings
  if (filters.task) findings = findings.filter(finding => finding.task_id === filters.task)
  if (filters.status) findings = findings.filter(finding => finding.status === filters.status)
  if (filters.severity) findings = findings.filter(finding => finding.severity === filters.severity)
  if (filters.q) {
    const query = filters.q.toLowerCase()
    findings = findings.filter(finding =>
      `${finding.title} ${finding.file_path} ${finding.category} ${finding.description}`.toLowerCase().includes(query),
    )
  }

  const page = pageOf(findings, 'findings')
  const rows = page.items.map(finding => `<tr>
    <td>${badge(finding.severity, LABELS.severity[finding.severity] ?? finding.severity)}</td>
    <td class="title-cell">${esc(finding.title)}<small>${esc(finding.task_name)} · ${esc(finding.category || '未分类')}${finding.skill_name ? ` · Skill：${esc(finding.skill_name)}` : finding.prompt_name ? ` · ${esc(finding.prompt_name)}` : ''}</small></td>
    <td class="mono">${esc(finding.file_path || '—')}${finding.line_start ? `:${finding.line_start}${finding.line_end && finding.line_end !== finding.line_start ? `-${finding.line_end}` : ''}` : ''}</td>
    <td>${badge(finding.status, LABELS.findingStatus[finding.status] ?? finding.status)}</td>
    <td class="nowrap">${esc(fmtDate(finding.updated_at))}</td>
    <td class="nowrap"><div class="btn-group">
      <button class="btn small" data-action="finding-detail" data-id="${finding.id}">详情</button>
      ${finding.status === 'open' ? `<button class="btn small primary" data-action="verify-finding" data-id="${finding.id}">验证</button><button class="btn small" data-action="ignore-finding" data-id="${finding.id}">忽略</button>` : ''}
      <button class="btn small danger" data-action="delete-finding" data-id="${finding.id}">删除</button>
    </div></td>
  </tr>`).join('')

  const taskOptions = tasks.map(task => `<option value="${task.id}" ${filters.task === task.id ? 'selected' : ''}>${esc(task.name)}</option>`).join('')
  const statusOptions = Object.entries(LABELS.findingStatus).map(([value, label]) => `<option value="${value}" ${filters.status === value ? 'selected' : ''}>${label}</option>`).join('')
  const severityOptions = Object.entries(LABELS.severity).map(([value, label]) => `<option value="${value}" ${filters.severity === value ? 'selected' : ''}>${label}</option>`).join('')

  return `
    <div class="panel-head">
      <div><h2>漏洞管理</h2><div class="sub">验证、忽略或删除审计发现的漏洞。忽略与误报不会计入待确认风险。</div></div>
    </div>
    <div class="filters">
      <select data-filter="task"><option value="">全部任务</option>${taskOptions}</select>
      <select data-filter="status"><option value="">全部状态</option>${statusOptions}</select>
      <select data-filter="severity"><option value="">全部级别</option>${severityOptions}</select>
      <input type="search" data-filter="q" placeholder="搜索标题、文件、分类…" value="${esc(filters.q)}">
      <span class="path">共 ${page.total} 条</span>
    </div>
    ${page.total === 0
      ? `<div class="empty"><strong>没有匹配的漏洞</strong>运行审计任务后，Agent 上报的漏洞会出现在这里。</div>`
      : `<div class="table-wrap"><table class="resizable" data-table="findings"><thead><tr><th>级别</th><th>漏洞</th><th>位置</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>${pagerHtml('findings', page)}`}`
}

function globalPromptModeLabel(mode) {
  if (mode === 'prompts') return '仅漏洞提示词模式'
  if (mode === 'skill') return '仅 Skill 模式'
  return '漏洞提示词 + Skill 模式'
}

function renderGlobalPrompts() {
  const list = Array.isArray(state.data.globalPrompts) ? state.data.globalPrompts : []
  const cards = list.map(item => `<div class="prompt-card">
    <header>
      <h3>${esc(item.name)}</h3>
      <div>${badge('info', item.enabled ? '启用' : '禁用', item.enabled ? 'verified' : 'ignored')}</div>
    </header>
    <div class="meta"><span>适用：${esc(globalPromptModeLabel(item.audit_mode))}</span></div>
    <div class="preview">${esc(String(item.content ?? '').slice(0, 260))}</div>
    <footer>
      <button class="btn small" data-action="edit-global-prompt" data-id="${item.id}">编辑</button>
      <button class="btn small" data-action="toggle-global-prompt" data-id="${item.id}" data-enabled="${item.enabled ? '1' : '0'}">${item.enabled ? '禁用' : '启用'}</button>
      <button class="btn small danger" data-action="delete-global-prompt" data-id="${item.id}">删除</button>
    </footer>
  </div>`).join('')

  return `
    <div class="panel-head">
      <div><h2>全局提示词</h2><div class="sub">启用后会在创建对应模式的任务时自动附加到审计指令中并要求模型强制遵守；漏洞提示词模式只注入适用于该模式的全局提示词，Skill 模式只注入适用于 Skill 模式的全局提示词。</div></div>
      <div class="panel-actions">
        <button class="btn primary" data-action="new-global-prompt">新建全局提示词</button>
      </div>
    </div>
    <div class="panel-body"><div class="prompt-grid">${cards || '<div class="empty"><strong>暂无全局提示词</strong>新建并启用后，会在对应审计模式创建任务时自动注入审计指令。</div>'}</div></div>`
}

function renderPrompts() {
  const cards = state.data.prompts.map(prompt => `<div class="prompt-card" data-prompt-card="${prompt.id}">
    <header>
      <h3><span class="drag-handle" draggable="true" data-prompt-drag="${prompt.id}" title="拖动调整顺序">⋮⋮</span>${esc(prompt.name)}</h3>
      <div>${badge('info', prompt.enabled ? '启用' : '禁用', prompt.enabled ? 'verified' : 'ignored')}</div>
    </header>
    <div class="meta">
      ${prompt.builtin ? '<span>内置</span>' : '<span>自定义</span>'}
      <span>分类：${esc(prompt.category || '未分类')}</span>
      <span>默认：${esc(LABELS.severity[prompt.default_severity] ?? prompt.default_severity)}</span>
    </div>
    <div class="preview">${esc(String(prompt.content ?? '').slice(0, 260))}</div>
    <footer>
      <button class="btn small" data-action="edit-prompt" data-id="${prompt.id}">编辑</button>
      <button class="btn small" data-action="toggle-prompt" data-id="${prompt.id}" data-enabled="${prompt.enabled ? '1' : '0'}">${prompt.enabled ? '禁用' : '启用'}</button>
      <button class="btn small danger" data-action="delete-prompt" data-id="${prompt.id}">删除</button>
    </footer>
  </div>`).join('')

  return `
    <div class="panel-head">
      <div><h2>漏洞审计提示词</h2><div class="sub">提示词决定审计范围与判定标准。拖动卡片左侧手柄可调整顺序，新建 / 编辑任务时按该顺序展示可选提示词。</div></div>
      <div class="panel-actions">
        <button class="btn primary" data-action="new-prompt">新建提示词</button>
        <button class="btn" data-action="import-prompts">导入 YAML</button>
        <button class="btn" data-action="export-prompts">导出 YAML</button>
      </div>
    </div>
    <div class="panel-body"><div class="prompt-grid" data-prompt-grid="1">${cards || '<div class="empty"><strong>暂无提示词</strong>新建或导入提示词后即可创建审计任务。</div>'}</div></div>`
}

function renderSkills() {
  const cards = state.data.skills.map(skill => `<div class="prompt-card">
    <header>
      <h3>${esc(skill.name)}</h3>
      <div>${badge('info', skill.enabled ? '启用' : '禁用', skill.enabled ? 'verified' : 'ignored')}</div>
    </header>
    <div class="meta">
      ${skill.builtin ? '<span>内置</span>' : '<span>自定义</span>'}
      <span>分类：${esc(skill.category || '未分类')}</span>
      <span>${(skill.reference_paths ?? []).length} 个参考文件</span>
    </div>
    <div class="preview">${esc(String(skill.description || skill.preview || '').slice(0, 260))}</div>
    <footer>
      <button class="btn small" data-action="edit-skill" data-id="${skill.id}">编辑</button>
      <button class="btn small" data-action="export-skill" data-id="${skill.id}">导出</button>
      <button class="btn small" data-action="toggle-skill" data-id="${skill.id}" data-enabled="${skill.enabled ? '1' : '0'}">${skill.enabled ? '禁用' : '启用'}</button>
      <button class="btn small danger" data-action="delete-skill" data-id="${skill.id}">删除</button>
    </footer>
  </div>`).join('')

  return `
    <div class="panel-head">
      <div><h2>代码审计 Skill</h2><div class="sub">Skill 使用标准 SKILL.md（YAML frontmatter + Markdown 正文）与 references/ 参考文件；保存或导入后会自动同步到 <code>~/.dsh/skills</code>，可直接在会话中用 <code>/名称</code> 调用。新建任务时也可选择按 Skill 执行，审计过程完全遵循该 Skill 的规定。</div></div>
      <div class="panel-actions">
        <button class="btn primary" data-action="new-skill">新建 Skill</button>
        <button class="btn" data-action="import-skills">导入 Skill</button>
        <button class="btn" data-action="export-skills">导出全部 ZIP</button>
      </div>
    </div>
    <div class="panel-body"><div class="prompt-grid">${cards || '<div class="empty"><strong>暂无审计 Skill</strong>新建或导入 SKILL.md 目录 / ZIP 后，即可在任务中选择按 Skill 审计。</div>'}</div></div>`
}

function renderRuns() {
  const query = state.search.runs
  const runs = state.data.runs.filter(run =>
    matchesSearch(run, query, ['id', 'task_name', 'status', 'trigger', 'summary', 'error']),
  )
  const page = pageOf(runs, 'runs')
  const rows = page.items.map(run => `<tr>
    <td class="mono">${esc(run.id)}<small class="path">${esc(run.task_name)}</small></td>
    <td>${badge(run.status, LABELS.runStatus[run.status] ?? run.status)}</td>
    <td>${progressHtml(run)}</td>
    <td>${esc(LABELS.trigger[run.trigger] ?? run.trigger)}</td>
    <td class="nowrap">${esc(fmtDate(run.started_at))}</td>
    <td class="nowrap">${esc(fmtDate(run.finished_at))}</td>
    <td class="nowrap">${run.findings_count}</td>
    <td class="title-cell"><small>${esc((run.summary || run.error || '—').slice(0, 150))}</small></td>
    <td class="nowrap"><div class="btn-group">
      <button class="btn small" data-action="trajectory-run" data-id="${run.id}">轨迹 JSONL</button>
      ${run.status === 'running'
        ? `<button class="btn small" data-action="pause-run" data-id="${run.id}">暂停</button><button class="btn small danger" data-action="cancel-run" data-id="${run.id}">取消</button>`
        : run.status === 'paused'
          ? (run.scope_changed
              ? `<span class="path" title="审计范围已变更，原会话无法继续，请在任务页重新开始">范围已变更，无法继续</span><button class="btn small danger" data-action="cancel-run" data-id="${run.id}">取消</button>`
              : `<button class="btn small primary" data-action="resume-run" data-id="${run.id}">继续</button><button class="btn small danger" data-action="cancel-run" data-id="${run.id}">取消</button>`)
          : run.status === 'interrupted' || (run.status === 'failed' && run.session_id)
            ? (run.scope_changed
                ? `<span class="path" title="审计范围已变更，原会话无法继续，请在任务页重新开始">范围已变更，无法继续</span><button class="btn small danger" data-action="delete-run" data-id="${run.id}">删除</button>`
                : `<button class="btn small primary" data-action="resume-run" data-id="${run.id}">断点继续</button><button class="btn small danger" data-action="delete-run" data-id="${run.id}">删除</button>`)
            : `<button class="btn small danger" data-action="delete-run" data-id="${run.id}">删除</button>`}
    </div></td>
  </tr>`).join('')

  return `
    <div class="panel-head">
      <div><h2>运行记录</h2><div class="sub">每次审计都会创建独立会话，并记录原生 trajectory JSONL 运行轨迹。</div></div>
    </div>
    <div class="filters">
      <input type="search" data-search="runs" placeholder="搜索运行、任务、状态、结论…" value="${esc(query)}">
      <span class="path">共 ${page.total} 条</span>
    </div>
    ${page.total === 0
      ? (state.data.runs.length === 0
          ? '<div class="empty"><strong>暂无运行记录</strong>启动任务后这里会显示每次审计的状态、耗时与发现数量。</div>'
          : '<div class="empty"><strong>没有匹配的运行记录</strong>换个关键词再试。</div>')
      : `<div class="table-wrap"><table class="resizable" data-table="runs"><thead><tr><th>运行</th><th>状态</th><th>进度</th><th>触发</th><th>开始</th><th>结束</th><th>漏洞</th><th>结论</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>${pagerHtml('runs', page)}`}`
}

/** Populate the tab badge without switching or re-rendering the panel. */
async function loadSessionCount() {
  try {
    const payload = await api('/sessions?view=active')
    const sessions = Array.isArray(payload.sessions) ? payload.sessions : []
    state.sessionCount = sessions.length
    // Do not clobber the list if the user already switched to the archived view.
    if (state.sessionView === 'active') state.sessions = sessions
    renderCounts()
  } catch {
    // The tab still loads on demand when the endpoint is unavailable.
  }
}

async function loadSessions(view = state.sessionView) {
  try {
    const payload = await api(`/sessions?view=${encodeURIComponent(view)}`)
    state.sessionView = payload.view === 'archived' ? 'archived' : 'active'
    state.sessions = Array.isArray(payload.sessions) ? payload.sessions : []
    if (state.sessionView === 'active') state.sessionCount = state.sessions.length
    state.selectedSessions.clear()
    renderCounts()
    renderPanel()
    // The badge always reflects active sessions; refresh it after viewing or
    // restoring from the archive.
    if (state.sessionView === 'archived') loadSessionCount()
  } catch (error) {
    toast(error.message, true)
  }
}

function renderSessions() {
  const archived = state.sessionView === 'archived'
  const query = state.search.sessions
  const sessions = state.sessions.filter(session =>
    matchesSearch(session, query, ['title', 'id', 'cwd']),
  )
  const page = pageOf(sessions, 'sessions')
  const selected = state.selectedSessions
  const rows = page.items.map(session => {
    const tags = []
    const locked = session.live || session.paused
    if (session.live) tags.push(badge('verified', '运行中'))
    if (session.paused) tags.push(badge('medium', '审计暂停中'))
    if (session.archived) tags.push(badge('ignored', '已归档'))
    return `<tr>
      <td class="check-col"><input type="checkbox" data-action="session-toggle" data-id="${esc(session.id)}" ${selected.has(session.id) ? 'checked' : ''} ${locked ? 'disabled' : ''}></td>
      <td class="title-cell">${esc(session.title || '（未命名会话）')}<small class="mono">${esc(session.id)}</small></td>
      <td class="path">${esc(session.cwd || '—')}</td>
      <td class="nowrap">${esc(fmtDate(session.createdAt ? new Date(session.createdAt).toISOString() : ''))}</td>
      <td class="nowrap">${tags.join(' ') || '<span class="path">空闲</span>'}</td>
      <td class="nowrap"><div class="btn-group">
        ${locked
          ? `<button class="btn small" type="button" disabled>${session.live ? '运行中' : '审计暂停中'}</button>`
          : archived
            ? `<button class="btn small primary" data-action="session-restore" data-id="${esc(session.id)}">恢复</button><button class="btn small danger" data-action="session-delete" data-id="${esc(session.id)}">删除</button>`
            : `<button class="btn small" data-action="session-archive" data-id="${esc(session.id)}">归档</button><button class="btn small danger" data-action="session-delete" data-id="${esc(session.id)}">删除</button>`}
      </div></td>
    </tr>`
  }).join('')
  const allChecked = sessions.length > 0 && sessions.every(session => selected.has(session.id) || session.live || session.paused)
  const selectedCount = selected.size

  return `
    <div class="panel-head">
      <div><h2>会话管理</h2><div class="sub">仅列出主会话；归档或删除主会话时，其全部子 agent 会话会一并处置（归档可恢复，删除不可撤销）。</div></div>
      <div class="panel-actions">
        <div class="segmented">
          <button class="btn small ${archived ? '' : 'primary'}" data-action="sessions-view" data-view="active">活跃</button>
          <button class="btn small ${archived ? 'primary' : ''}" data-action="sessions-view" data-view="archived">已归档</button>
        </div>
        <button class="btn small" data-action="sessions-refresh">刷新</button>
      </div>
    </div>
    <div class="filters">
      <input type="search" data-search="sessions" placeholder="搜索会话标题、ID、工作目录…" value="${esc(query)}">
      <span class="path">共 ${page.total} 条</span>
    </div>
    <div class="sessions-bar">
      <label class="checkbox-line"><input type="checkbox" data-action="sessions-select-all" ${allChecked ? 'checked' : ''}> 全选</label>
      <span class="path">已选 ${selectedCount} / ${sessions.length}</span>
      <div class="btn-group">
        ${archived
          ? '<button class="btn small primary" data-action="sessions-restore" data-batch="1">批量恢复</button><button class="btn small danger" data-action="sessions-delete" data-batch="1">批量删除</button>'
          : '<button class="btn small" data-action="sessions-archive" data-batch="1">批量归档</button><button class="btn small danger" data-action="sessions-delete" data-batch="1">批量删除</button>'}
      </div>
    </div>
    ${page.total === 0
      ? `<div class="empty"><strong>${archived ? '暂无归档会话' : '暂无会话'}</strong>${query ? '没有匹配的会话，换个关键词再试。' : archived ? '归档后的会话会出现在这里，可随时恢复。' : 'DSH 产生的会话会自动显示在这里。'}</div>`
      : `<div class="table-wrap"><table class="resizable" data-table="sessions"><thead><tr><th class="check-col"></th><th>会话</th><th>工作目录</th><th>创建时间</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>${pagerHtml('sessions', page)}`}`
}

function renderSettings() {
  const settings = state.data.settings
  return `
    <div class="panel-head"><div><h2>设置</h2><div class="sub">运行并发、自动续跑与默认模型。修改会立即生效。</div></div></div>
    <div class="panel-body">
      <div class="settings-card">
        <h3>运行设置</h3>
        <div class="hint">审计不设总时长限制，模型持续回复时任务会一直保持运行并实时更新进度。</div>
        <form id="settings-form" class="form-grid">
          <div class="field"><label>最大并发审计数</label><input type="number" min="1" step="1" name="maxConcurrentRuns" value="${esc(settings.maxConcurrentRuns ?? 1)}"></div>
          <div class="field"><label>自动继续间隔（分钟）</label><input type="number" min="0" max="1440" step="1" name="llmRetryDelayMinutes" value="${esc(settings.llmRetryDelayMinutes ?? 5)}"><div class="hint">模型回复失败或审计意外中断后等待多久自动发送「继续」，0 表示立即，最大 1440（24 小时）。</div></div>
          <div class="field"><label>自动继续次数上限</label><input type="number" min="0" max="100" step="1" name="llmRetryCount" value="${esc(settings.llmRetryCount ?? 3)}"><div class="hint">模型失败与意外中断共用该次数；次数用尽后才判定失败或意外中断；0 表示不自动继续。</div></div>
          <div class="field full"><label>子 agent 审计参数</label><div class="hint">并发上限仅在提示词审计任务开启「多子 agent 审计」时生效；无活动超时对提示词多 agent 与 Skill 模式都生效。子 agent 失败由主对话负责重试一次，两次均失败则标记「审计失败」。</div></div>
          <div class="field"><label>子 agent 并发上限</label><input type="number" min="1" max="20" step="1" name="subagentMaxConcurrent" value="${esc(settings.subagentMaxConcurrent ?? 3)}"><div class="hint">单个审计主对话同时运行的前台子 agent 数量，超出的子 agent 排队执行。</div></div>
          <div class="field"><label>子 agent 无活动超时（分钟）</label><input type="number" min="0" max="1440" step="1" name="subagentTimeoutMinutes" value="${esc(settings.subagentTimeoutMinutes ?? 30)}"><div class="hint">子 agent 超过该时长没有任何会话活动会被中断并标记失败，供主对话重试或上报失败；0 表示不启用。</div></div>
          ${settingsModelFieldsHtml(state.models ?? [], settings)}
          <div class="full"><button class="btn primary" type="submit">保存设置</button></div>
        </form>
      </div>
      <div class="settings-card">
        <h3>存储</h3>
        <div class="hint">插件独立 SQLite 为主存储，审计轨迹以 DSH 原生 JSONL 保存。</div>
        <div class="info-row"><span>数据目录</span><code>${esc(state.data.dataDir)}</code></div>
        <div class="info-row"><span>SQLite</span><code>${esc(state.data.dataDir)}/code-audit.db</code></div>
        <div class="info-row"><span>运行轨迹</span><code>${esc(state.data.dataDir)}/trajectories/*.jsonl</code></div>
        <div class="info-row"><span>导出报告</span><code>${esc(state.data.dataDir)}/reports/</code></div>
      </div>
      <div class="settings-card">
        <h3>使用说明</h3>
        <div class="hint">控制台只在本机 DSH 服务内提供，无额外认证，请勿将端口暴露到公网。</div>
        <div class="info-row"><span>控制台地址</span><code>/dsh-code-audit/</code></div>
        <div class="info-row"><span>斜杠命令</span><code>/audit list | run &lt;任务ID&gt; | report &lt;任务ID&gt;</code></div>
        <div class="info-row"><span>Agent 工具</span><code>code_audit_*</code></div>
      </div>
    </div>`
}

/** Default column widths (percent) for the resizable tables. */
const COLUMN_DEFAULTS = {
  tasks: [20, 12, 8, 8, 17, 8, 10, 17],
  findings: [7, 28, 31, 8, 12, 14],
  runs: [14, 8, 14, 7, 9, 9, 6, 20, 13],
  sessions: [5, 27, 32, 12, 10, 14],
}
const COLUMN_STORAGE = 'dsh-code-audit:columns:'

function storedColumnWidths(name, count) {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLUMN_STORAGE + name) || 'null')
    if (
      Array.isArray(parsed)
      && parsed.length === count
      && parsed.every(width => Number.isFinite(width) && width > 0)
    ) {
      return parsed
    }
  } catch {
    // localStorage may be unavailable or hold malformed data
  }
  return COLUMN_DEFAULTS[name] ?? null
}

function saveColumnWidths(name, widths) {
  try {
    localStorage.setItem(COLUMN_STORAGE + name, JSON.stringify(widths.map(width => Number(width.toFixed(2)))))
  } catch {
    // ignore storage failures
  }
}

/** Intrinsic width of the action column so its buttons never wrap. */
function actionColumnWidth(table) {
  let width = 0
  table.querySelectorAll('tbody tr').forEach(row => {
    const group = row.lastElementChild?.querySelector('.btn-group')
    if (group) width = Math.max(width, group.scrollWidth)
  })
  // 26px covers the cell's left/right padding.
  return width ? Math.ceil(width) + 26 : 0
}

/** Action column keeps one line; the other columns share the remaining space. */
function applyTableWidths(table) {
  const name = table.dataset.table
  const headers = [...table.querySelectorAll('thead th')]
  const tableWidth = table.getBoundingClientRect().width
  if (!name || !tableWidth || headers.length < 2) return
  const stored = storedColumnWidths(name, headers.length)
  if (!stored) return
  const last = headers.length - 1
  const actionPercent = Math.min(
    92,
    Math.max(stored[last], (actionColumnWidth(table) / tableWidth) * 100),
  )
  const weights = stored.slice(0, last)
  const weightSum = weights.reduce((total, weight) => total + weight, 0) || 1
  const budget = Math.max(0, 100 - actionPercent)
  headers.forEach((th, index) => {
    const percent = index === last ? actionPercent : (weights[index] / weightSum) * budget
    th.style.width = `${percent}%`
  })
}

/** Drag the divider on a header's right edge to resize its column. */
function startColumnDrag(event, table, index) {
  if (event.button !== 0) return
  event.preventDefault()
  event.stopPropagation()
  const headers = [...table.querySelectorAll('thead th')]
  const tableWidth = table.getBoundingClientRect().width
  if (!tableWidth || headers.length < 2) return
  const last = headers.length - 1
  const startX = event.clientX
  const startWidths = headers.map(th => (th.getBoundingClientRect().width / tableWidth) * 100)
  const pairWidth = startWidths[index] + startWidths[index + 1]
  const minPercent = Math.max(1.5, (56 / tableWidth) * 100)
  // Keep the action column wide enough for its buttons to stay on one line.
  const minRight = index + 1 === last
    ? Math.max(minPercent, (actionColumnWidth(table) / tableWidth) * 100)
    : minPercent
  const next = startWidths.slice()
  const move = moveEvent => {
    const delta = ((moveEvent.clientX - startX) / tableWidth) * 100
    const left = Math.max(
      minPercent,
      Math.min(pairWidth - minRight, startWidths[index] + delta),
    )
    next[index] = left
    next[index + 1] = pairWidth - left
    headers.forEach((th, column) => { th.style.width = `${next[column]}%` })
  }
  const stop = () => {
    document.removeEventListener('pointermove', move)
    document.removeEventListener('pointerup', stop)
    document.removeEventListener('pointercancel', stop)
    document.body.classList.remove('col-resizing')
    saveColumnWidths(table.dataset.table, next)
    applyTableWidths(table)
  }
  document.body.classList.add('col-resizing')
  document.addEventListener('pointermove', move)
  document.addEventListener('pointerup', stop)
  document.addEventListener('pointercancel', stop)
}

/** Apply saved/default widths and attach resize handles after each render. */
function bindResizableTables() {
  panel().querySelectorAll('table.resizable').forEach(table => {
    const name = table.dataset.table
    const headers = [...table.querySelectorAll('thead th')]
    if (!name || headers.length < 2) return
    applyTableWidths(table)
    headers.forEach((th, index) => {
      if (index === headers.length - 1) return
      const handle = document.createElement('span')
      handle.className = 'col-resizer'
      handle.title = '拖动调整列宽，双击恢复默认'
      handle.addEventListener('pointerdown', event => startColumnDrag(event, table, index))
      handle.addEventListener('dblclick', event => {
        event.preventDefault()
        event.stopPropagation()
        try {
          localStorage.removeItem(COLUMN_STORAGE + name)
        } catch {
          // ignore
        }
        applyTableWidths(table)
      })
      th.appendChild(handle)
    })
  })
}

/**
 * 提示词卡片拖拽排序：拖动左侧手柄时实时调整 DOM 顺序，松手后保存到后端，
 * 新建 / 编辑任务的可选列表沿用同一顺序。
 */
function bindPromptSorting() {
  const grid = panel().querySelector('[data-prompt-grid]')
  if (!grid) return
  let draggedId = ''
  grid.addEventListener('dragstart', event => {
    const handle = event.target.closest('[data-prompt-drag]')
    if (!handle) return
    draggedId = handle.dataset.promptDrag
    state.promptDragging = true
    event.dataTransfer.effectAllowed = 'move'
    // Firefox 只有写入拖拽数据后才会继续触发 dragover / drop。
    event.dataTransfer.setData('text/plain', draggedId)
    handle.closest('[data-prompt-card]')?.classList.add('dragging')
  })
  grid.addEventListener('dragover', event => {
    if (!draggedId) return
    const target = event.target.closest('[data-prompt-card]')
    const dragging = grid.querySelector('.dragging')
    if (!target || !dragging || target === dragging) return
    event.preventDefault()
    const rect = target.getBoundingClientRect()
    const before = event.clientY < rect.top + rect.height / 2
    grid.insertBefore(dragging, before ? target : target.nextSibling)
  })
  grid.addEventListener('drop', event => {
    if (draggedId) event.preventDefault()
  })
  grid.addEventListener('dragend', () => {
    state.promptDragging = false
    grid.querySelector('.dragging')?.classList.remove('dragging')
    if (!draggedId) return
    draggedId = ''
    savePromptOrder(grid)
  })
}

/** 把卡片 DOM 顺序保存到后端，保证任务表单可选列表顺序一致。 */
async function savePromptOrder(grid) {
  const ids = [...grid.querySelectorAll('[data-prompt-card]')].map(node => node.dataset.promptCard)
  if (ids.join('|') === state.data.prompts.map(prompt => prompt.id).join('|')) return
  try {
    const payload = await api('/prompts/order', { method: 'PUT', body: { ids } })
    state.data.prompts = payload.prompts
    toast('提示词顺序已保存')
  } catch (error) {
    toast(error.message, true)
  }
  renderPanel()
}

function bindPanelExtras() {
  bindResizableTables()
  bindPromptSorting()
  panel().querySelectorAll('[data-filter]').forEach(node => {
    node.addEventListener(node.tagName === 'SELECT' ? 'change' : 'input', event => {
      const key = event.target.dataset.filter
      state.filters[key] = event.target.value
      state.pages.findings = 1
      if (key === 'q') state.keepFocus = 'filter:q'
      renderPanel()
    })
  })
  panel().querySelectorAll('[data-search]').forEach(node => {
    node.addEventListener('input', event => {
      const key = event.target.dataset.search
      state.search[key] = event.target.value
      state.pages[key] = 1
      state.keepFocus = `search:${key}`
      renderPanel()
    })
  })
  if (state.keepFocus) {
    const [kind, key] = state.keepFocus.split(':')
    const selector = kind === 'search' ? `[data-search="${key}"]` : `[data-filter="${key}"]`
    const input = panel().querySelector(selector)
    if (input) {
      const position = input.value.length
      input.focus()
      input.setSelectionRange?.(position, position)
    }
    state.keepFocus = ''
  }
  if (state.tab === 'settings') {
    const form = document.getElementById('settings-form')
    const providerSelect = form?.querySelector('#settings-provider')
    const modelSelect = form?.querySelector('#settings-model')
    providerSelect?.addEventListener('change', () => {
      const previous = modelSelect.value
      modelSelect.innerHTML = modelOptionsHtml((state.models ?? []).filter(model => model.id), providerSelect.value, previous, '使用 DSH 默认模型')
      if (![...modelSelect.options].some(option => option.value === previous)) modelSelect.value = ''
    })
    form?.addEventListener('submit', async event => {
      event.preventDefault()
      const data = new FormData(form)
      try {
        await api('/settings', {
          method: 'PUT',
          body: {
            maxConcurrentRuns: Number(data.get('maxConcurrentRuns')),
            llmRetryDelayMinutes: Number(data.get('llmRetryDelayMinutes')),
            llmRetryCount: Number(data.get('llmRetryCount')),
            subagentMaxConcurrent: Number(data.get('subagentMaxConcurrent')),
            subagentTimeoutMinutes: Number(data.get('subagentTimeoutMinutes')),
            defaultProvider: String(data.get('defaultProvider') ?? ''),
            defaultModel: String(data.get('defaultModel') ?? ''),
          },
        })
        toast('设置已保存')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  }
}

// ---------------------------------------------------------------- task modal

async function ensureModels() {
  try {
    const payload = await api('/models')
    state.models = Array.isArray(payload.models) ? payload.models : []
  } catch {
    state.models = []
  }
  return state.models
}

function modelFieldHtml(models, task) {
  const usable = models.filter(model => model.id)
  const provider = task?.provider ?? ''
  const selectedModel = task?.model ?? ''
  if (usable.length === 0) {
    return `<div class="field"><label>模型服务商（可选）</label><input name="provider" value="${esc(provider)}" placeholder="留空使用全局默认"><div class="hint">未获取到客户端模型列表，可手动填写。</div></div>
      <div class="field"><label>模型（可选）</label><input name="model" value="${esc(selectedModel)}" placeholder="留空使用全局默认"></div>`
  }
  const providers = new Map()
  for (const model of usable) if (!providers.has(model.provider)) providers.set(model.provider, model.providerName || model.provider)
  const providerOptions = [...providers.entries()]
    .map(([id, name]) => `<option value="${esc(id)}" ${provider === id ? 'selected' : ''}>${esc(name)}</option>`)
    .join('')
  const currentProvider = provider && !providers.has(provider)
    ? `<option value="${esc(provider)}" selected>${esc(provider)}（当前配置）</option>`
    : ''
  return `<div class="field"><label>模型服务商</label><select name="provider" id="task-provider"><option value="">使用全局默认</option>${currentProvider}${providerOptions}</select></div>
    <div class="field"><label>模型</label><select name="model" id="task-model">${modelOptionsHtml(usable, provider, selectedModel)}</select><div class="hint">列表来自客户端已配置的模型，留空使用全局默认。</div></div>`
}

function modelOptionsHtml(models, provider, selected, emptyLabel = '使用全局默认') {
  const list = provider ? models.filter(model => model.provider === provider) : models
  const seen = new Set()
  const options = list
    .filter(model => model.id && !seen.has(`${model.provider}/${model.id}`) && seen.add(`${model.provider}/${model.id}`))
    .map(model => `<option value="${esc(model.id)}" ${model.id === selected ? 'selected' : ''}>${esc(model.name)}${provider ? '' : ` · ${esc(model.providerName)}`}</option>`)
  if (selected && !list.some(model => model.id === selected)) {
    options.unshift(`<option value="${esc(selected)}" selected>${esc(selected)}（当前配置）</option>`)
  }
  return `<option value="">${esc(emptyLabel)}</option>${options.join('')}`
}

function settingsModelFieldsHtml(models, settings) {
  const usable = models.filter(model => model.id)
  const provider = settings.defaultProvider ?? ''
  const selectedModel = settings.defaultModel ?? ''
  if (usable.length === 0) {
    return `<div class="field"><label>默认模型服务商（可选）</label><input name="defaultProvider" placeholder="例如 deepseek" value="${esc(provider)}"><div class="hint">未获取到客户端模型列表，可手动填写；留空使用 DSH 默认模型。</div></div>
      <div class="field"><label>默认模型（可选）</label><input name="defaultModel" placeholder="例如 deepseek-chat" value="${esc(selectedModel)}"></div>`
  }
  const providers = new Map()
  for (const model of usable) if (!providers.has(model.provider)) providers.set(model.provider, model.providerName || model.provider)
  const providerOptions = [...providers.entries()]
    .map(([id, name]) => `<option value="${esc(id)}" ${provider === id ? 'selected' : ''}>${esc(name)}</option>`)
    .join('')
  const currentProvider = provider && !providers.has(provider)
    ? `<option value="${esc(provider)}" selected>${esc(provider)}（当前配置）</option>`
    : ''
  return `<div class="field"><label>默认模型服务商（可选）</label><select name="defaultProvider" id="settings-provider"><option value="">使用 DSH 默认模型</option>${currentProvider}${providerOptions}</select><div class="hint">留空使用 DSH 默认模型。</div></div>
    <div class="field"><label>默认模型（可选）</label><select name="defaultModel" id="settings-model">${modelOptionsHtml(usable, provider, selectedModel, '使用 DSH 默认模型')}</select></div>`
}

async function openTaskModal(task) {
  const prompts = state.data.prompts
  const selected = new Set(task?.prompt_ids ?? [])
  const scheduleType = task?.schedule_type ?? 'manual'
  const auditMode = task?.audit_mode === 'skill' ? 'skill' : 'prompts'
  const skills = state.data.skills
  const subagentAudit = task?.subagent_audit === true
  const conciseOutput = task?.concise_output === true
  const currentSkillId = task?.skill_id ?? ''
  const enabledSkills = skills.filter(skill => skill.enabled)
  const currentSkillAvailable = enabledSkills.some(skill => skill.id === currentSkillId)
  const skillOptions = [
    currentSkillId && !currentSkillAvailable
      ? '<option value="" selected>（原 Skill 已禁用或删除，请重新选择）</option>'
      : '',
    ...enabledSkills
      .map(skill => `<option value="${skill.id}" ${skill.id === currentSkillId ? 'selected' : ''}>${esc(skill.name)}</option>`),
  ].join('')
  const enabledPrompts = prompts.filter(prompt => prompt.enabled)
  // 已禁用但任务原本选中的提示词也要显示为只读勾选项，保存时保留，避免静默丢失选择。
  const disabledSelected = prompts.filter(prompt => !prompt.enabled && selected.has(prompt.id))
  const promptOptions = [...enabledPrompts, ...disabledSelected]
  const promptList = promptOptions.length === 0
    ? '<div class="path">暂无启用的提示词，请先在「审计提示词」中启用或创建。</div>'
    : promptOptions.map(prompt => {
        const disabled = !prompt.enabled
        return `<label class="prompt-item ${selected.has(prompt.id) ? 'selected' : ''}${disabled ? ' disabled' : ''}" data-prompt-id="${prompt.id}"${disabled ? ' title="该提示词已禁用，保存任务时将保留其选择"' : ''}>
        <input type="checkbox" value="${prompt.id}" ${selected.has(prompt.id) ? 'checked' : ''} ${disabled ? 'disabled data-prompt-disabled="1"' : ''}>
        <span><span class="name">${esc(prompt.name)}</span><br><span class="meta">${disabled ? '已禁用 · ' : ''}${esc(prompt.category || '未分类')} · ${esc(LABELS.severity[prompt.default_severity] ?? prompt.default_severity)}</span></span>
      </label>`
      }).join('')

  const models = await ensureModels()
  const repoPath = task?.repo_path ?? ''

  const body = `
    <form id="task-form" class="form-grid">
      <div class="field"><label>任务名称 *</label><input name="name" required maxlength="120" value="${esc(task?.name ?? '')}" placeholder="例如：支付模块安全审计"></div>
      <div class="field"><label>代码目录 *</label>
        <div class="input-row">
          <input name="repo_path" required value="${esc(repoPath)}" placeholder="D:\\projects\\your-app">
          <button class="btn" type="button" data-dir-toggle>选择目录</button>
        </div>
        <div class="hint">本地绝对路径，Agent 将以该目录作为工作目录只读审计。</div>
      </div>
      <div class="field full"><label>任务说明</label><textarea name="description" rows="3" placeholder="关注的业务模块、已知风险点、审计边界…">${esc(task?.description ?? '')}</textarea></div>
      <div class="field full">
        <label>审计模式</label>
        <div class="mode-switch">
          <label class="mode-option ${auditMode === 'prompts' ? 'active' : ''}" data-mode="prompts">
            <input type="radio" name="audit_mode" value="prompts" ${auditMode === 'prompts' ? 'checked' : ''}>
            <span><b>按漏洞提示词</b><small>只审计勾选的漏洞类型，沿用现有提示词体系。</small></span>
          </label>
          <label class="mode-option ${auditMode === 'skill' ? 'active' : ''}" data-mode="skill">
            <input type="radio" name="audit_mode" value="skill" ${auditMode === 'skill' ? 'checked' : ''}>
            <span><b>按审计 Skill</b><small>完全按照所选 Skill 的规定执行审计。</small></span>
          </label>
        </div>
      </div>
      <div class="field full" data-mode-panel="prompts" ${auditMode === 'skill' ? 'hidden' : ''}>
        <div class="field-head">
          <label>漏洞审计提示词（只审计勾选的类型）</label>
          <div class="btn-group">
            <button class="btn small" type="button" data-prompt-all>全选</button>
            <button class="btn small ghost" type="button" data-prompt-none>取消全选</button>
          </div>
        </div>
        <div class="prompt-list">${promptList}</div>
      </div>
      <div class="field full" data-subagent-panel ${auditMode === 'skill' ? 'hidden' : ''}>
        <label>多子 agent 审计</label>
        <button type="button" class="switch" data-subagent-switch data-on="${subagentAudit ? '1' : '0'}" aria-pressed="${subagentAudit}">
          <span class="switch-knob"></span>
          <span class="switch-text switch-left">开启</span>
          <span class="switch-text switch-right">关闭</span>
        </button>
        <div class="hint">开启后为每个勾选的漏洞类型单独创建前台子 agent 并行审计；子 agent 失败由主对话重试一次，两次均失败则在报告中标记「审计失败」。关闭时仅在主对话内审计。</div>
      </div>
      <div class="field full" data-mode-panel="skill" ${auditMode === 'prompts' ? 'hidden' : ''}>
        <label>审计 Skill *</label>
        <select name="skill_id">
          ${skillOptions || '<option value="">暂无可用 Skill，请先在「审计 Skill」中创建</option>'}
        </select>
        <div class="hint">Agent 会严格按该 Skill 的规定执行审计（含 Skill 要求的报告与文件产出），本插件只附加进度上报、漏洞记录与报告导出。</div>
      </div>
      <div class="field full">
        <label>精简思考输出</label>
        <button type="button" class="switch" data-concise-switch data-on="${conciseOutput ? '1' : '0'}" aria-pressed="${conciseOutput}">
          <span class="switch-knob"></span>
          <span class="switch-text switch-left">开启</span>
          <span class="switch-text switch-right">关闭</span>
        </button>
        <div class="hint">默认关闭：开启后要求主对话和子 agent 只输出必要结论，不复述代码和工具结果，长内容写入文件；关闭后按原提示词完整输出。</div>
      </div>
      <div class="field"><label>调度方式</label><select name="schedule_type">
        ${Object.entries(LABELS.schedule).map(([value, label]) => `<option value="${value}" ${scheduleType === value ? 'selected' : ''}>${label}</option>`).join('')}
      </select></div>
      <div class="field" id="field-once" ${scheduleType === 'once' ? '' : 'hidden'}><label>执行时间</label><input type="datetime-local" name="schedule_at" value="${esc(toLocalInput(task?.schedule_at))}"></div>
      <div class="field" id="field-cron" ${scheduleType === 'cron' ? '' : 'hidden'}><label>Cron 表达式</label><input name="schedule_cron" value="${esc(task?.schedule_cron ?? '')}" placeholder="0 2 * * *"><div class="hint">5 字段：分 时 日 月 周。</div></div>
      <div class="field" id="field-interval" ${scheduleType === 'interval' ? '' : 'hidden'}><label>间隔分钟数</label><input type="number" min="1" step="1" name="interval_minutes" value="${esc(task?.interval_minutes ?? 60)}"></div>
      ${modelFieldHtml(models, task)}
      <div class="field full"><label class="checkbox-line"><input type="checkbox" name="enabled" ${task?.enabled === false ? '' : 'checked'}> 启用调度（停用后不会按计划自动执行）</label></div>
    </form>`
  const foot = `<button class="btn ghost" data-cancel="1" type="button">取消</button><button class="btn primary" type="submit" form="task-form">${task ? '保存修改' : '创建任务'}</button>`

  openModal(task ? '编辑审计任务' : '新建审计任务', body, foot, modal => {
    const form = modal.querySelector('#task-form')
    const select = form.querySelector('[name="schedule_type"]')
    const toggle = () => {
      for (const type of ['once', 'cron', 'interval']) {
        modal.querySelector(`#field-${type}`).hidden = select.value !== type
      }
    }
    select.addEventListener('change', toggle)

    const modeRadios = [...form.querySelectorAll('[name="audit_mode"]')]
    const syncMode = () => {
      const mode = modeRadios.find(radio => radio.checked)?.value ?? 'prompts'
      modal.querySelectorAll('[data-mode-panel]').forEach(node => {
        node.hidden = node.dataset.modePanel !== mode
      })
      modal.querySelectorAll('.mode-option').forEach(node => {
        node.classList.toggle('active', node.dataset.mode === mode)
      })
      // Sub-agent splitting only applies to prompt-mode audits; Skill mode
      // keeps its own execution rules.
      const subagentPanel = modal.querySelector('[data-subagent-panel]')
      if (subagentPanel) subagentPanel.hidden = mode !== 'prompts'
      // Skill mode decides the whole audit scope, so vulnerability prompts are
      // not applicable and must not be selectable.
      const promptPanel = modal.querySelector('[data-mode-panel="prompts"]')
      promptPanel?.querySelectorAll('input').forEach(input => {
        input.disabled = mode === 'skill' || input.dataset.promptDisabled === '1'
      })
    }
    modeRadios.forEach(radio => radio.addEventListener('change', syncMode))
    syncMode()

    modal.querySelectorAll('.prompt-item').forEach(item => {
      item.addEventListener('click', event => {
        if (event.target.tagName !== 'INPUT') event.preventDefault()
        const input = item.querySelector('input')
        if (input.disabled) return
        if (event.target.tagName !== 'INPUT') input.checked = !input.checked
        item.classList.toggle('selected', input.checked)
      })
    })
    const setAllPrompts = checked => {
      modal.querySelectorAll('.prompt-item').forEach(item => {
        const input = item.querySelector('input')
        if (input.dataset.promptDisabled === '1') return
        input.checked = checked
        item.classList.toggle('selected', checked)
      })
    }
    modal.querySelector('[data-prompt-all]')?.addEventListener('click', () => setAllPrompts(true))
    modal.querySelector('[data-prompt-none]')?.addEventListener('click', () => setAllPrompts(false))

    const subagentSwitch = modal.querySelector('[data-subagent-switch]')
    subagentSwitch?.addEventListener('click', () => {
      const next = subagentSwitch.dataset.on !== '1'
      subagentSwitch.dataset.on = next ? '1' : '0'
      subagentSwitch.setAttribute('aria-pressed', String(next))
    })

    const conciseSwitch = modal.querySelector('[data-concise-switch]')
    conciseSwitch?.addEventListener('click', () => {
      const next = conciseSwitch.dataset.on !== '1'
      conciseSwitch.dataset.on = next ? '1' : '0'
      conciseSwitch.setAttribute('aria-pressed', String(next))
    })

    const repoInput = form.querySelector('[name="repo_path"]')
    const providerSelect = form.querySelector('#task-provider')
    const modelSelect = form.querySelector('#task-model')
    providerSelect?.addEventListener('change', () => {
      const previous = modelSelect.value
      const next = modelOptionsHtml(models.filter(model => model.id), providerSelect.value, previous)
      modelSelect.innerHTML = next
      if (![...modelSelect.options].some(option => option.value === previous)) modelSelect.value = ''
    })

    form.querySelector('[data-dir-toggle]').addEventListener('click', () => {
      openDirPicker(repoInput.value.trim(), path => {
        repoInput.value = path
      })
    })

    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    form.addEventListener('submit', async event => {
      event.preventDefault()
      const data = new FormData(form)
      const scheduleType = data.get('schedule_type')
      const mode = String(data.get('audit_mode') ?? 'prompts') === 'skill' ? 'skill' : 'prompts'
      const skillId = String(data.get('skill_id') ?? '').trim()
      if (mode === 'skill' && !skillId) return toast('请选择审计 Skill', true)
      const promptIds = mode === 'skill'
        ? []
        : [...form.querySelectorAll('.prompt-item input:checked')].map(input => input.value)
      const payload = {
        name: String(data.get('name') ?? '').trim(),
        repo_path: String(data.get('repo_path') ?? '').trim(),
        description: String(data.get('description') ?? ''),
        audit_mode: mode,
        skill_id: mode === 'skill' ? skillId : '',
        prompt_ids: promptIds,
        subagent_audit: mode === 'prompts' && form.querySelector('[data-subagent-switch]')?.dataset.on === '1',
        concise_output: form.querySelector('[data-concise-switch]')?.dataset.on === '1',
        schedule_type: scheduleType,
        enabled: data.get('enabled') === 'on',
        provider: String(data.get('provider') ?? ''),
        model: String(data.get('model') ?? ''),
      }
      if (scheduleType === 'once') {
        const value = String(data.get('schedule_at') ?? '')
        if (!value) return toast('请选择执行时间', true)
        payload.schedule_at = new Date(value).toISOString()
      }
      if (scheduleType === 'cron') payload.schedule_cron = String(data.get('schedule_cron') ?? '').trim()
      if (scheduleType === 'interval') payload.interval_minutes = Number(data.get('interval_minutes'))
      const scopeChanged = Boolean(task) && (
        payload.audit_mode !== task.audit_mode
        || payload.skill_id !== (task.skill_id ?? '')
        || payload.subagent_audit !== Boolean(task.subagent_audit)
        || (payload.audit_mode === 'prompts' && (
          payload.prompt_ids.length !== (task.prompt_ids ?? []).length
          || payload.prompt_ids.some(promptId => !(task.prompt_ids ?? []).includes(promptId))
        ))
      )
      try {
        if (task) await api(`/tasks/${task.id}`, { method: 'PUT', body: payload })
        else await api('/tasks', { method: 'POST', body: payload })
        closeModal()
        const resumableBefore = task && (
          task.status === 'paused'
          || task.status === 'interrupted'
          || (task.status === 'failed' && Boolean(task.latest_run?.session_id))
        )
        if (task && scopeChanged && resumableBefore) {
          toast('任务已更新；审计范围已变更，原运行无法继续，请重新开始')
        } else {
          toast(task ? '任务已更新' : '任务已创建')
        }
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

function openReportModal(task) {
  const formatButtons = ['markdown', 'html', 'json']
    .map(format => `<button class="btn" data-format="${format}" type="button">${format === 'markdown' ? 'Markdown' : format.toUpperCase()}</button>`)
    .join('')
  const skillButtons = task.has_skill_report
    ? ['markdown', 'html', 'json']
      .map(format => `<button class="btn" data-skill-format="${format}" type="button">${format === 'markdown' ? 'Markdown' : format.toUpperCase()}</button>`)
      .join('')
    : ''
  const body = `
    <p class="prose">任务审计到一半也可导出标准报告：报告包含当前已发现的漏洞，尚未审计的范围以空章节保留。</p>
    <div class="report-group">
      <div class="group-head">标准审计报告</div>
      <div class="btn-group">${formatButtons}</div>
      <div class="hint">统一格式，包含报告信息、执行摘要、覆盖范围、漏洞详情、PoC 请求包与运行历史。</div>
    </div>
    ${task.has_skill_report ? `<div class="report-group">
      <div class="group-head">Skill 报告（归档）</div>
      <div class="btn-group">${skillButtons}</div>
      <div class="hint">最近一次由 Skill 规定格式提交并归档的报告原文。</div>
    </div>` : ''}`
  const foot = `<button class="btn ghost" data-cancel="1" type="button">关闭</button>`
  openModal(`导出报告 · ${task.name}`, body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    modal.querySelectorAll('[data-format]').forEach(button => {
      button.addEventListener('click', () => {
        const format = button.dataset.format
        closeModal()
        download(`${API}/tasks/${task.id}/report?format=${format}&type=standard`)
        toast(`已开始导出报告（${format}）`)
      })
    })
    modal.querySelectorAll('[data-skill-format]').forEach(button => {
      button.addEventListener('click', () => {
        const format = button.dataset.skillFormat
        closeModal()
        download(`${API}/tasks/${task.id}/report?format=${format}&type=skill`)
        toast(`已开始导出 Skill 报告（${format}）`)
      })
    })
  })
}

// ------------------------------------------------------------ finding modal

function openFindingModal(finding) {
  const location = `${finding.file_path || '—'}${finding.line_start ? `:${finding.line_start}${finding.line_end && finding.line_end !== finding.line_start ? `-${finding.line_end}` : ''}` : ''}`
  const body = `
    <div class="detail-grid">
      <dt>严重级别</dt><dd>${badge(finding.severity, LABELS.severity[finding.severity] ?? finding.severity)}</dd>
      <dt>当前状态</dt><dd>${badge(finding.status, LABELS.findingStatus[finding.status] ?? finding.status)}</dd>
      <dt>所属任务</dt><dd>${esc(finding.task_name)}</dd>
      <dt>分类</dt><dd>${esc(finding.category || '未分类')}${finding.skill_name ? ` · Skill：${esc(finding.skill_name)}` : finding.prompt_name ? ` · ${esc(finding.prompt_name)}` : ''}</dd>
      <dt>位置</dt><dd class="mono">${esc(location)}</dd>
      <dt>发现时间</dt><dd>${esc(fmtDate(finding.created_at))}</dd>
      <dt>更新时间</dt><dd>${esc(fmtDate(finding.updated_at))}</dd>
    </div>
    ${finding.description ? `<div class="section-title">漏洞描述</div><div class="prose">${esc(finding.description)}</div>` : ''}
    ${finding.evidence ? `<div class="section-title">触发路径 / 数据流</div><div class="prose">${esc(finding.evidence)}</div>` : ''}
    ${finding.code_snippet ? `<div class="section-title">证据代码</div><div class="snippet">${esc(finding.code_snippet)}</div>` : ''}
    ${finding.poc ? `<div class="section-title">PoC 请求包 / 复现示例</div><pre class="poc">${esc(finding.poc)}</pre>` : ''}
    ${finding.recommendation ? `<div class="section-title">修复建议</div><div class="prose">${esc(finding.recommendation)}</div>` : ''}
    <div class="field" style="margin-top:18px"><label>处理备注</label><input id="finding-note" value="${esc(finding.status_note ?? '')}" placeholder="例如：已验证可利用 / 业务已加白名单"></div>`
  const foot = `
    <button class="btn ghost" data-cancel="1" type="button">关闭</button>
    <button class="btn" data-status="open" type="button">重新打开</button>
    <button class="btn" data-status="false_positive" type="button">标记误报</button>
    <button class="btn" data-status="ignored" type="button">忽略</button>
    <button class="btn primary" data-status="verified" type="button">验证通过</button>`
  openModal(finding.title, body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    modal.querySelectorAll('[data-status]').forEach(button => {
      button.addEventListener('click', async () => {
        try {
          await api(`/findings/${finding.id}`, {
            method: 'PATCH',
            body: {
              status: button.dataset.status,
              status_note: String(modal.querySelector('#finding-note')?.value ?? ''),
            },
          })
          closeModal()
          toast(`已标记为「${LABELS.findingStatus[button.dataset.status]}」`)
          await load({ silent: true })
        } catch (error) {
          toast(error.message, true)
        }
      })
    })
  })
}

// ------------------------------------------------------------- prompt modal

function openPromptModal(prompt) {
  const body = `
    <form id="prompt-form" class="form-grid">
      <div class="field"><label>名称 *</label><input name="name" required maxlength="120" value="${esc(prompt?.name ?? '')}" placeholder="例如：SQL 注入" ${prompt?.builtin ? 'readonly title="内置提示词名称不可修改"' : ''}>${prompt?.builtin ? '<div class="hint">内置提示词名称用于后续版本更新内置模板，不可修改。</div>' : ''}</div>
      <div class="field"><label>分类</label><input name="category" value="${esc(prompt?.category ?? '')}" placeholder="例如：注入"></div>
      <div class="field"><label>默认严重级别</label><select name="default_severity">
        ${Object.entries(LABELS.severity).map(([value, label]) => `<option value="${value}" ${(prompt?.default_severity ?? 'medium') === value ? 'selected' : ''}>${label}</option>`).join('')}
      </select></div>
      <div class="field"><label class="checkbox-line"><input type="checkbox" name="enabled" ${prompt?.enabled === false ? '' : 'checked'}> 启用</label></div>
      <div class="field full"><label>审计提示词内容</label><textarea name="content" rows="14" placeholder="审计目标、检查清单、判定标准、误报排除、严重级别建议…">${esc(prompt?.content ?? '')}</textarea><div class="hint">这段内容会原样注入审计会话，请明确审计范围与判定标准。</div></div>
    </form>`
  const foot = `
    ${prompt ? '<button class="btn danger" data-delete="1" type="button">删除</button>' : ''}
    <button class="btn ghost" data-cancel="1" type="button">取消</button>
    <button class="btn primary" type="submit" form="prompt-form">${prompt ? '保存' : '创建'}</button>`
  openModal(prompt ? '编辑审计提示词' : '新建审计提示词', body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    modal.querySelector('[data-delete]')?.addEventListener('click', async () => {
      const message = prompt.builtin
        ? `确定删除内置提示词「${prompt.name}」？插件重启后内置模板会重新创建。`
        : `确定删除提示词「${prompt.name}」？`
      if (!confirm(message)) return
      try {
        await api(`/prompts/${prompt.id}`, { method: 'DELETE' })
        closeModal()
        toast('提示词已删除')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
    modal.querySelector('#prompt-form').addEventListener('submit', async event => {
      event.preventDefault()
      const data = new FormData(event.target)
      const payload = {
        name: String(data.get('name') ?? '').trim(),
        category: String(data.get('category') ?? ''),
        default_severity: String(data.get('default_severity') ?? 'medium'),
        enabled: data.get('enabled') === 'on',
        content: String(data.get('content') ?? ''),
      }
      try {
        if (prompt) await api(`/prompts/${prompt.id}`, { method: 'PUT', body: payload })
        else await api('/prompts', { method: 'POST', body: payload })
        closeModal()
        toast(prompt ? '提示词已保存' : '提示词已创建')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

function openGlobalPromptModal(globalPrompt) {
  const mode = globalPrompt?.audit_mode === 'prompts'
    ? 'prompts'
    : globalPrompt?.audit_mode === 'skill'
      ? 'skill'
      : 'both'
  const body = `
    <form id="global-prompt-form" class="form-grid">
      <div class="field full"><label>名称 *</label><input name="name" required maxlength="120" value="${esc(globalPrompt?.name ?? '')}" placeholder="例如：输出语言与 PoC 强制要求"></div>
      <div class="field full">
        <label>适用审计模式 *</label>
        <div class="btn-group" style="gap:16px">
          <label class="checkbox-line"><input type="checkbox" name="mode_prompts" ${mode === 'prompts' || mode === 'both' ? 'checked' : ''}> 漏洞提示词模式</label>
          <label class="checkbox-line"><input type="checkbox" name="mode_skill" ${mode === 'skill' || mode === 'both' ? 'checked' : ''}> Skill 模式</label>
        </div>
        <div class="hint">可同时勾选两种模式。创建任务时只会组合与当前任务审计模式匹配且已启用的全局提示词。</div>
      </div>
      <div class="field full"><label>全局提示词内容 *</label><textarea name="content" rows="12" required placeholder="例如：所有审计结论与漏洞描述必须使用简体中文；发现高危及以上漏洞必须给出完整 HTTP PoC 与 curl 命令；禁止修改被审计仓库中的任何文件…">${esc(globalPrompt?.content ?? '')}</textarea><div class="hint">这段内容会与任务审计指令一并发送给模型，作为强制遵守的最高优先级要求。</div></div>
      <div class="field full"><label class="checkbox-line"><input type="checkbox" name="enabled" ${globalPrompt?.enabled === false ? '' : 'checked'}> 启用</label></div>
    </form>`
  const foot = `
    ${globalPrompt ? '<button class="btn danger" data-delete="1" type="button">删除</button>' : ''}
    <button class="btn ghost" data-cancel="1" type="button">取消</button>
    <button class="btn primary" type="submit" form="global-prompt-form">${globalPrompt ? '保存' : '创建'}</button>`
  openModal(globalPrompt ? '编辑全局提示词' : '新建全局提示词', body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    modal.querySelector('[data-delete]')?.addEventListener('click', async () => {
      if (!confirm(`确定删除全局提示词「${globalPrompt.name}」？`)) return
      try {
        await api(`/global-prompts/${globalPrompt.id}`, { method: 'DELETE' })
        closeModal()
        toast('全局提示词已删除')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
    modal.querySelector('#global-prompt-form').addEventListener('submit', async event => {
      event.preventDefault()
      const data = new FormData(event.target)
      const usePrompts = data.get('mode_prompts') === 'on'
      const useSkill = data.get('mode_skill') === 'on'
      if (!usePrompts && !useSkill) return toast('请至少选择一种适用的审计模式', true)
      const payload = {
        name: String(data.get('name') ?? '').trim(),
        content: String(data.get('content') ?? ''),
        audit_mode: usePrompts && useSkill ? 'both' : usePrompts ? 'prompts' : 'skill',
        enabled: data.get('enabled') === 'on',
      }
      try {
        if (globalPrompt) await api(`/global-prompts/${globalPrompt.id}`, { method: 'PUT', body: payload })
        else await api('/global-prompts', { method: 'POST', body: payload })
        closeModal()
        toast(globalPrompt ? '全局提示词已保存' : '全局提示词已创建')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

async function openSkillModal(skillId) {
  let skill = null
  if (skillId) {
    try {
      skill = (await api(`/skills/${skillId}`)).skill
    } catch (error) {
      toast(error.message, true)
      return
    }
  }
  const references = Array.isArray(skill?.references) ? skill.references : []
  const body = `
    <form id="skill-form" class="form-grid">
      <div class="field"><label>分类</label><input name="category" value="${esc(skill?.category ?? '')}" placeholder="例如：Web / Java / 通用"></div>
      <div class="field full"><label>SKILL.md *</label><textarea name="skill_md" rows="18" spellcheck="false" placeholder="---&#10;name: web-vuln-audit&#10;description: Web 应用漏洞审计&#10;---&#10;&#10;# 审计流程&#10;...">${esc(skillMarkdownForEditor(skill))}</textarea><div class="hint">标准格式：YAML frontmatter（name 必填，可加 description、tools、file_patterns 等）+ Markdown 正文。审计时正文与参考文件会一起注入会话。</div></div>
      <div class="field full">
        <label>参考文件（references/）</label>
        <div id="skill-refs" class="ref-list">${references.map(reference => refRow(reference)).join('')}</div>
        <div class="ref-actions">
          <button type="button" class="btn small" id="skill-ref-add">添加参考文件</button>
          <button type="button" class="btn small" id="skill-ref-upload">上传文件</button>
          <input type="file" id="skill-ref-upload-input" class="hidden-input" multiple>
        </div>
        <div class="hint">上传后默认放在 references/ 下，也可以直接在路径框里填写相对目录（如 references/lib/app.jar、assets/icons/a.png），目录不存在会自动创建。文本文件可直接编辑；二进制文件（含 .jar、.zip）先存到临时目录，点保存时再一并写入 Skill 和 DSH。单个文件与单次上传合计均不超过 48MB，超限请压缩或拆分后上传。</div>
      </div>
      <div class="field full"><label class="checkbox-line"><input type="checkbox" name="enabled" ${skill?.enabled === false ? '' : 'checked'}> 启用</label></div>
    </form>`
  const foot = `
    ${skill ? '<button class="btn danger" data-delete="1" type="button">删除</button>' : ''}
    <button class="btn ghost" data-cancel="1" type="button">取消</button>
    <button class="btn primary" type="submit" form="skill-form">${skill ? '保存' : '创建'}</button>`
  openModal(skill ? '编辑审计 Skill' : '新建审计 Skill', body, foot, modal => {
    const refs = modal.querySelector('#skill-refs')
    // 二进制文件先上传到服务端临时目录，点保存时再整体写入 Skill。
    let stagingId = ''
    const ensureStaging = async () => {
      if (!stagingId) {
        stagingId = String((await api('/skills/staging', { method: 'POST', body: {} })).upload_id ?? '')
      }
      return stagingId
    }
    const dropStaging = () => {
      if (!stagingId) return
      const id = stagingId
      stagingId = ''
      fetch(`${API}/skills/staging/${id}`, { method: 'DELETE', cache: 'no-store' }).catch(() => {})
    }
    modalCleanup = dropStaging
    modal.querySelector('#skill-ref-add')?.addEventListener('click', () => {
      refs.insertAdjacentHTML('beforeend', refRow({ path: '', content: '' }))
    })
    const uploadInput = modal.querySelector('#skill-ref-upload-input')
    modal.querySelector('#skill-ref-upload')?.addEventListener('click', () => uploadInput.click())
    uploadInput?.addEventListener('change', async event => {
      const picked = [...(event.target.files ?? [])]
      event.target.value = ''
      if (picked.length === 0) return
      const used = new Set(
        [...refs.querySelectorAll('.ref-path')].map(input => input.value.trim()).filter(Boolean),
      )
      let added = 0
      try {
        const tooLarge = picked.find(file => (Number(file.size) || 0) > MAX_UPLOAD_FILE_BYTES)
        if (tooLarge) throw new Error(`文件「${tooLarge.name}」超过 48MB，请压缩或拆分后再上传`)
        const pickedBytes = picked.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
        if (pickedBytes > MAX_UPLOAD_FILE_BYTES) {
          throw new Error('单次上传文件合计不能超过 48MB，请分批添加或压缩后再上传')
        }
        for (const file of picked) {
          const name = file.name || 'file'
          const path = uniqueRefPath(`references/${name}`, used)
          const bytes = new Uint8Array(await file.arrayBuffer())
          if (bytes.length === 0) continue
          used.add(path)
          if (isTextBytes(bytes)) {
            refs.insertAdjacentHTML('beforeend', refRow({ path, content: decodeText(bytes) }))
            added += 1
            continue
          }
          const uploadId = await ensureStaging()
          const staged = await api('/skills/staging/file', {
            method: 'POST',
            body: { upload_id: uploadId, path, content: bytesToBase64(bytes) },
          })
          refs.insertAdjacentHTML('beforeend', refRow(
            { path, encoding: BINARY_ENCODING, size: staged.size ?? bytes.length },
            { stagingKey: staged.staging_key },
          ))
          added += 1
        }
        if (added === 0) toast('没有读到可添加的文件内容', true)
      } catch (error) {
        toast(error.message, true)
      }
    })
    refs.addEventListener('click', event => {
      const remove = event.target.closest('.ref-remove')
      if (!remove) return
      remove.closest('.ref-item')?.remove()
    })
    modal.querySelector('[data-cancel]')?.addEventListener('click', () => {
      dropStaging()
      closeModal()
    })
    modal.querySelector('[data-close]')?.addEventListener('click', dropStaging)
    modal.querySelector('[data-delete]')?.addEventListener('click', async () => {
      if (!confirm(`确定删除审计 Skill「${skill.name}」？已被任务引用的 Skill 删除后，相关任务需重新选择。`)) return
      try {
        await api(`/skills/${skill.id}`, { method: 'DELETE' })
        closeModal()
        toast('Skill 已删除')
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
    modal.querySelector('#skill-form').addEventListener('submit', async event => {
      event.preventDefault()
      const data = new FormData(event.target)
      const references = [...modal.querySelectorAll('.ref-item')]
        .map(item => {
          const path = String(item.querySelector('.ref-path')?.value ?? '').trim()
          // 二进制文件不回传内容：新上传的走临时目录 staging_key，已保存的按原路径回填。
          if (item.dataset.encoding === BINARY_ENCODING) {
            const stagingKey = item.dataset.stagingKey || ''
            return {
              path,
              encoding: BINARY_ENCODING,
              size: Number(item.dataset.size) || 0,
              source_path: item.dataset.sourcePath || path,
              ...(stagingKey ? { staging_key: stagingKey } : {}),
            }
          }
          return { path, content: String(item.querySelector('.ref-body')?.value ?? '') }
        })
        .filter(reference => reference.path
          && (reference.encoding === BINARY_ENCODING || reference.content.trim()))
      const skillMd = String(data.get('skill_md') ?? '')
      if (!skillMd.trim()) return toast('SKILL.md 不能为空', true)
      const payload = {
        category: String(data.get('category') ?? '').trim(),
        skill_md: skillMd,
        references,
        enabled: data.get('enabled') === 'on',
      }
      const requestedName = frontmatterName(skillMd) || skill?.name || ''
      try {
        let saved
        let applied = ''
        try {
          saved = skill
            ? await api(`/skills/${skill.id}`, { method: 'PUT', body: payload })
            : await api('/skills', { method: 'POST', body: payload })
        } catch (error) {
          // 新建时同名冲突：先询问用户要全量更新还是重命名添加。
          if (error.status !== 409 || !error.payload?.conflict) throw error
          applied = await askSkillConflict(error.payload.conflict.names)
          if (!applied) return
          saved = await api('/skills', {
            method: 'POST',
            body: { ...payload, conflict: applied },
          })
        }
        // 保存成功后服务端已清理临时目录，这里只清空本地引用。
        stagingId = ''
        closeModal()
        const renamed = !skill && saved?.skill?.name && saved.skill.name !== requestedName
        const baseMessage = renamed
          ? `已创建，重命名为「${saved.skill.name}」`
          : applied === 'overwrite'
            ? `已全量更新 Skill「${saved.skill.name}」`
            : (skill ? 'Skill 已保存' : 'Skill 已创建')
        const dsh = saved?.dsh ?? null
        const syncLabels = {
          'invalid-name': '名称需为 kebab-case（小写字母、数字与连字符），无法同步为会话命令',
          'missing-description': '缺少 description，无法同步为会话命令',
          conflict: '与已有同名 Skill 冲突，未同步为会话命令',
          disabled: 'Skill 已禁用，未同步为会话命令',
          'io-error': '写入 DSH 目录失败，未同步为会话命令',
        }
        if (dsh?.synced) toast(`${baseMessage}，并同步为会话命令 /${dsh.name}`)
        else if (dsh?.reason) toast(`${baseMessage}；${syncLabels[dsh.reason] ?? `未同步为会话命令：${dsh.reason}`}`, dsh.reason !== 'disabled')
        else toast(baseMessage)
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

/** 同名 Skill 冲突时询问：全量更新（删旧建新）或重命名添加（名称后追加当前时间）。 */
function askSkillConflict(names) {
  const list = (Array.isArray(names) ? names : []).filter(Boolean)
  const shown = list.slice(0, 3).map(name => `「${name}」`).join('、')
  const suffix = list.length > 3 ? ` 等 ${list.length} 个` : ''
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.className = 'overlay overlay-nested'
    overlay.innerHTML = `
      <div class="modal conflict-dialog" role="dialog" aria-modal="true" aria-label="同名 Skill 处理">
        <div class="modal-head">
          <h2>已存在同名 Skill</h2>
          <button class="x" type="button" data-conflict-cancel>×</button>
        </div>
        <div class="modal-body">
          <p class="conflict-text">${esc(shown)}${esc(suffix)} 已存在，请选择处理方式：</p>
          <ul class="conflict-list">
            <li><strong>更新内容</strong>：全量更新，先删除已有的同名 Skill 再新建；引用它的任务需要重新选择。</li>
            <li><strong>重命名添加</strong>：保留已有 Skill，在原名称后追加当前时间（精确到分，如 202612161005）后新建。</li>
          </ul>
        </div>
        <div class="modal-foot">
          <span class="btn-group">
            <button class="btn ghost" type="button" data-conflict-cancel>取消</button>
            <button class="btn" type="button" data-conflict="rename">重命名添加</button>
            <button class="btn primary" type="button" data-conflict="overwrite">更新内容</button>
          </span>
        </div>
      </div>`
    document.body.appendChild(overlay)
    let closed = false
    const finish = mode => {
      if (closed) return
      closed = true
      overlay.remove()
      resolve(mode)
    }
    overlay.addEventListener('click', event => {
      const mode = event.target.closest('[data-conflict]')?.dataset.conflict
      if (mode) {
        finish(mode)
        return
      }
      if (event.target.closest('[data-conflict-cancel]') || event.target === overlay) finish('')
    })
  })
}

/** 从 SKILL.md frontmatter 中取出 name，用于提示重命名后的名称。 */
function frontmatterName(markdown) {
  const match = String(markdown ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return ''
  const line = match[1].split(/\r?\n/).find(item => /^name\s*:/.test(item))
  if (!line) return ''
  return line.replace(/^name\s*:/, '').trim().replace(/^["']|["']$/g, '')
}

function skillMarkdownForEditor(skill) {
  if (!skill) {
    return ['---', 'name: ', 'description: ', '---', '', '# 审计流程', '', '1. '].join('\n')
  }
  if (String(skill.skill_md ?? '').trim()) return skill.skill_md
  const quote = value => JSON.stringify(String(value ?? ''))
  const lines = ['---', `name: ${quote(skill.name)}`]
  if (skill.description) lines.push(`description: ${quote(skill.description)}`)
  if (skill.category) lines.push(`category: ${quote(skill.category)}`)
  lines.push('---', '', String(skill.content ?? ''))
  return lines.join('\n')
}

const BINARY_ENCODING = 'base64'
const SKILL_ARCHIVE_FILE = /\.(zip|rar)$/i

function refRow(reference, options = {}) {
  const path = String(reference?.path ?? '')
  if (reference?.encoding === BINARY_ENCODING) {
    const size = Number(reference?.size) || 0
    const stagingKey = options.stagingKey ? ` data-staging-key="${esc(options.stagingKey)}"` : ''
    return `<div class="ref-item ref-binary" data-encoding="${BINARY_ENCODING}" data-size="${size}" data-source-path="${esc(path)}"${stagingKey}>
    <div class="ref-head">
      <input class="ref-path" value="${esc(path)}" placeholder="references/xxx" spellcheck="false">
      <span class="ref-tag">二进制</span>
      <button type="button" class="btn small danger ref-remove">移除</button>
    </div>
    <div class="ref-note">${esc(binaryNote(path, size))}</div>
  </div>`
  }
  return `<div class="ref-item">
    <div class="ref-head">
      <input class="ref-path" value="${esc(path)}" placeholder="references/xxx.md" spellcheck="false">
      <button type="button" class="btn small danger ref-remove">移除</button>
    </div>
    <textarea class="ref-body" rows="5" placeholder="参考文件内容">${esc(reference?.content ?? '')}</textarea>
  </div>`
}

function binaryNote(path, size) {
  const name = String(path ?? '').split('/').pop() || '未知文件'
  const suffix = size > 0 ? ` · ${formatSize(size)}` : ''
  return `${name}${suffix} 为二进制文件，不预览内容；保存后原样写入 Skill 目录。`
}

/** 同名参考文件自动加序号，避免上传时互相覆盖。 */
function uniqueRefPath(path, used) {
  if (!used.has(path)) return path
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  const base = dot > slash ? path.slice(0, dot) : path
  const ext = dot > slash ? path.slice(dot) : ''
  let index = 2
  let candidate = `${base}-${index}${ext}`
  while (used.has(candidate)) {
    index += 1
    candidate = `${base}-${index}${ext}`
  }
  return candidate
}

function formatSize(size) {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

function openSkillImportModal() {
  const body = `<div class="transfer-grid">
    <div class="field">
      <label>选择 Skill 文件夹、ZIP / RAR 压缩包或 SKILL.md</label>
      <div class="skill-drop" id="skill-import-drop">
        <div class="skill-drop-text" id="skill-import-summary">把 Skill 文件夹或压缩包拖到这里，或点下面的按钮选择；插件会自动判断是目录还是压缩包</div>
        <div class="skill-drop-actions">
          <button type="button" class="btn small" id="skill-import-pick">选择文件 / 压缩包</button>
          <button type="button" class="btn small" id="skill-import-pickdir">选择文件夹</button>
        </div>
        <input type="file" id="skill-import-file" accept=".md,.markdown,.zip,.rar,.txt" multiple>
        <input type="file" id="skill-import-dir" webkitdirectory multiple>
      </div>
    </div>
    <div class="field"><label>或直接粘贴 SKILL.md 内容</label><textarea id="skill-import-text" placeholder="---&#10;name: web-vuln-audit&#10;description: ...&#10;---&#10;&#10;# 审计流程"></textarea></div>
    <div class="hint">支持标准 SKILL.md + references/ 目录、ZIP/RAR 压缩包；目录与压缩包内的所有文件都会导入，二进制文件（如 .jar）保留原样、编辑时不预览内容。单个参考文件及单个 Skill 参考文件合计不超过 48MB，超限请压缩或拆分后导入。遇到同名 Skill 会弹框选择更新内容或重命名添加。</div>
  </div>`
  const foot = `<button class="btn ghost" data-cancel="1" type="button">取消</button><button class="btn primary" id="skill-import-submit" type="button">导入</button>`
  openModal('导入审计 Skill', body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    const selection = { files: [], fromDirectory: false }
    const summary = modal.querySelector('#skill-import-summary')
    const setSelection = (files, fromDirectory) => {
      selection.files = files
      selection.fromDirectory = fromDirectory
      summary.textContent = describeSkillSelection(files, fromDirectory)
    }
    const fileInput = modal.querySelector('#skill-import-file')
    const dirInput = modal.querySelector('#skill-import-dir')
    modal.querySelector('#skill-import-pick').addEventListener('click', () => fileInput.click())
    modal.querySelector('#skill-import-pickdir').addEventListener('click', () => dirInput.click())
    fileInput.addEventListener('change', async event => {
      const files = [...(event.target.files ?? [])].map(file => ({ file, path: file.name }))
      setSelection(files, false)
      const textFile = files.length === 1 && /\.(md|markdown|txt)$/i.test(files[0].path) ? files[0].file : null
      if (textFile) modal.querySelector('#skill-import-text').value = await textFile.text()
    })
    dirInput.addEventListener('change', event => {
      const files = [...(event.target.files ?? [])].map(file => ({
        file,
        path: file.webkitRelativePath || file.name,
      }))
      setSelection(files, true)
      modal.querySelector('#skill-import-text').value = ''
    })
    const drop = modal.querySelector('#skill-import-drop')
    drop.addEventListener('dragover', event => {
      event.preventDefault()
      drop.classList.add('is-over')
    })
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'))
    drop.addEventListener('drop', async event => {
      event.preventDefault()
      drop.classList.remove('is-over')
      try {
        const files = await collectDroppedFiles(event.dataTransfer)
        if (files.length === 0) {
          toast('没有识别到可导入的文件', true)
          return
        }
        setSelection(files, files.some(item => item.path.includes('/')))
        modal.querySelector('#skill-import-text').value = ''
      } catch (error) {
        toast(error.message, true)
      }
    })
    const runImport = async conflict => {
      const text = String(modal.querySelector('#skill-import-text').value ?? '').trim()
      const { files, fromDirectory } = selection
      const mode = conflict ? { conflict } : {}
      const single = !fromDirectory && files.length === 1 ? files[0] : null
      if (single && SKILL_ARCHIVE_FILE.test(single.path)) {
        return api('/skills/import-zip', {
          method: 'POST',
          body: { zip: await fileToBase64(single.file), ...mode },
        })
      }
      const payload = []
      const encoder = new TextEncoder()
      let encodedBytes = 0
      for (const item of files) {
        const entry = await readImportFile(item.file, item.path)
        if (!entry) continue
        encodedBytes += entry.encoding === BINARY_ENCODING
          ? String(entry.content).length
          : encoder.encode(String(entry.content)).length
        if (encodedBytes > MAX_IMPORT_ENCODED_BYTES) {
          throw new Error('所选内容编码后超过 100MB（请求体上限约 128MB），请分批导入，或打包成 ZIP / RAR 后再导入')
        }
        payload.push(entry)
      }
      if (text) payload.push({ path: 'SKILL.md', content: text })
      if (payload.length === 0) throw new Error('请选择包含 SKILL.md 的文件或目录')
      return api('/skills/import-files', { method: 'POST', body: { files: payload, ...mode } })
    }
    modal.querySelector('#skill-import-submit').addEventListener('click', async () => {
      try {
        let result
        try {
          result = await runImport('')
        } catch (error) {
          // 同名冲突：先询问用户，再按选择重新导入。
          if (error.status !== 409 || !error.payload?.conflict) throw error
          const mode = await askSkillConflict(error.payload.conflict.names)
          if (!mode) return
          result = await runImport(mode)
        }
        closeModal()
        const synced = Number(result.dsh_synced ?? 0)
        const renamed = Number(result.renamed ?? 0)
        toast(`导入完成：新增 ${result.created}，更新 ${result.updated}${renamed ? `，重命名 ${renamed} 个` : ''}${synced ? `，已同步 ${synced} 个到 DSH` : ''}`)
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

function describeSkillSelection(files, fromDirectory) {
  if (!files || files.length === 0) return '把 Skill 文件夹或压缩包拖到这里，或点下面的按钮选择；插件会自动判断是目录还是压缩包'
  if (!fromDirectory && files.length === 1) return `已选择：${files[0].path}`
  const first = files[0].path
  const root = first.includes('/') ? `${first.split('/')[0]}/` : ''
  return `已选择 ${files.length} 个文件${root ? `（${root}）` : ''}`
}

/** 递归收集拖入的文件夹 / 压缩包内容，保留相对路径。 */
async function collectDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer?.items ?? [])]
  const entries = items
    .map(item => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean)
  if (entries.length === 0) {
    return [...(dataTransfer?.files ?? [])].map(file => ({ file, path: file.name }))
  }
  const collected = []
  for (const entry of entries) await walkDroppedEntry(entry, '', collected)
  return collected
}

async function walkDroppedEntry(entry, prefix, collected) {
  if (!entry) return
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    collected.push({ file, path: prefix ? `${prefix}/${file.name}` : file.name })
    return
  }
  if (!entry.isDirectory) return
  const base = prefix ? `${prefix}/${entry.name}` : entry.name
  const reader = entry.createReader()
  while (true) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (batch.length === 0) break
    for (const child of batch) await walkDroppedEntry(child, base, collected)
  }
}

/** 读取单个导入文件：可解码为 UTF-8 的按文本，其余按 Base64 保留原始字节。 */
async function readImportFile(file, explicitPath) {
  if (typeof file?.arrayBuffer !== 'function') return null
  const bytes = new Uint8Array(await file.arrayBuffer())
  const path = explicitPath || file.webkitRelativePath || file.name
  if (!path) return null
  if (isTextBytes(bytes)) return { path, content: decodeText(bytes) }
  if (bytes.length === 0) return null
  return { path, content: bytesToBase64(bytes), encoding: BINARY_ENCODING, size: bytes.length }
}

function isTextBytes(bytes) {
  if (bytes.length === 0) return true
  const sample = bytes.subarray(0, Math.min(8192, bytes.length))
  if (sample.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

function decodeText(bytes) {
  return new TextDecoder('utf-8').decode(bytes)
}

async function fileToBase64(file) {
  return bytesToBase64(new Uint8Array(await file.arrayBuffer()))
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000
  let binary = ''
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

function openImportModal() {
  const body = `<div class="transfer-grid">
    <div class="field"><label>选择 YAML / JSON 备份文件</label><input type="file" id="import-file" accept=".yml,.yaml,.json,.txt"></div>
    <div class="field"><label>或直接粘贴内容</label><textarea id="import-text" placeholder="version: 1&#10;prompts:&#10;  - name: ..."></textarea></div>
    <div class="hint">导入按名称合并：同名提示词更新内容，新名称则创建。内置提示词也会按名称更新。</div>
  </div>`
  const foot = `<button class="btn ghost" data-cancel="1" type="button">取消</button><button class="btn primary" id="import-submit" type="button">导入</button>`
  openModal('导入审计提示词', body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    modal.querySelector('#import-file').addEventListener('change', async event => {
      const file = event.target.files?.[0]
      if (!file) return
      modal.querySelector('#import-text').value = await file.text()
    })
    modal.querySelector('#import-submit').addEventListener('click', async () => {
      const yaml = String(modal.querySelector('#import-text').value ?? '')
      if (!yaml.trim()) return toast('请提供要导入的 YAML 内容', true)
      try {
        const result = await api('/prompts/import', { method: 'POST', body: { yaml } })
        closeModal()
        toast(`导入完成：新增 ${result.created}，更新 ${result.updated}`)
        await load({ silent: true })
      } catch (error) {
        toast(error.message, true)
      }
    })
  })
}

function openExportTaskPicker() {
  const tasks = state.data.tasks
  const options = tasks.map(task =>
    `<option value="${task.id}">${esc(task.name)}（${esc(LABELS.taskStatus[task.status] ?? task.status)} · ${esc(task.id)}${task.has_skill_report ? ' · 含 Skill 报告' : ''}）</option>`,
  ).join('')
  const body = tasks.length === 0
    ? '<div class="empty">暂无任务可导出。</div>'
    : `<div class="field"><label>选择任务</label><select id="export-task">${options}</select>
        <div class="hint">标准报告在任何阶段都可导出；审计进行中导出时，尚未审计的范围以空章节保留。</div></div>
      <div class="field"><label>报告类型</label><select id="export-type">
        <option value="standard">标准审计报告</option>
      </select></div>
      <div class="field"><label>导出格式</label><select id="export-format">
        <option value="markdown">Markdown</option>
        <option value="html">HTML</option>
        <option value="json">JSON</option>
      </select></div>`
  const foot = `<button class="btn ghost" data-cancel="1" type="button">取消</button><button class="btn primary" id="export-go" type="button" ${tasks.length === 0 ? 'disabled' : ''}>导出</button>`
  openModal('导出审计报告', body, foot, modal => {
    modal.querySelector('[data-cancel]')?.addEventListener('click', closeModal)
    const taskSelect = modal.querySelector('#export-task')
    const typeSelect = modal.querySelector('#export-type')
    const syncTypes = () => {
      if (!taskSelect || !typeSelect) return
      const selected = tasks.find(item => item.id === taskSelect.value)
      const previous = typeSelect.value
      typeSelect.innerHTML = `<option value="standard">标准审计报告</option>${selected?.has_skill_report ? '<option value="skill">Skill 报告（归档）</option>' : ''}`
      if (previous === 'skill' && selected?.has_skill_report) typeSelect.value = 'skill'
    }
    taskSelect?.addEventListener('change', syncTypes)
    syncTypes()
    modal.querySelector('#export-go')?.addEventListener('click', () => {
      const id = taskSelect.value
      const format = modal.querySelector('#export-format').value
      const type = typeSelect?.value === 'skill' ? 'skill' : 'standard'
      closeModal()
      download(`${API}/tasks/${id}/report?format=${format}&type=${type}`)
      toast(type === 'skill' ? `已开始导出 Skill 报告（${format}）` : `已开始导出报告（${format}）`)
    })
  })
}

// ------------------------------------------------------------------ actions

async function handleAction(action, target) {
  const id = target.dataset.id
  const task = state.data.tasks.find(item => item.id === id)
  const finding = state.data.findings.find(item => item.id === id)
  const prompt = state.data.prompts.find(item => item.id === id)
  const globalPrompt = (state.data.globalPrompts ?? []).find(item => item.id === id)
  const skill = state.data.skills.find(item => item.id === id)

  if (action === 'new-task') return openTaskModal(null)
  if (action === 'page') {
    state.pages[target.dataset.tab] = Number(target.dataset.page) || 1
    renderPanel()
    return
  }
  if (action === 'edit-task' && task) return openTaskModal(task)
  if (action === 'report-task' && task) return openReportModal(task)
  if (action === 'new-global-prompt') return openGlobalPromptModal(null)
  if (action === 'edit-global-prompt' && globalPrompt) return openGlobalPromptModal(globalPrompt)
  if (action === 'new-prompt') return openPromptModal(null)
  if (action === 'edit-prompt' && prompt) return openPromptModal(prompt)
  if (action === 'import-prompts') return openImportModal()
  if (action === 'new-skill') return openSkillModal(null)
  if (action === 'edit-skill' && skill) return openSkillModal(skill.id)
  if (action === 'import-skills') return openSkillImportModal()
  if (action === 'export-task-report') return openExportTaskPicker()
  if (action === 'export-prompts') {
    download(`${API}/prompts/export`)
    return toast('已开始导出提示词 YAML')
  }
  if (action === 'export-skill' && skill) {
    download(`${API}/skills/${skill.id}/export`)
    return toast('已开始导出 Skill ZIP')
  }
  if (action === 'export-skills') {
    download(`${API}/skills/export/zip`)
    return toast('已开始导出全部 Skill ZIP')
  }
  if (action === 'finding-detail' && finding) return openFindingModal(finding)

  if (action === 'sessions-refresh') return loadSessions()
  if (action === 'sessions-view') return loadSessions(target.dataset.view)
  if (action === 'session-toggle') {
    if (target.checked) state.selectedSessions.add(id)
    else state.selectedSessions.delete(id)
    renderPanel()
    return
  }
  if (action === 'sessions-select-all') {
    state.selectedSessions.clear()
    if (target.checked) {
      const query = state.search.sessions
      for (const session of state.sessions) {
        if (session.live || session.paused) continue
        if (!matchesSearch(session, query, ['title', 'id', 'cwd'])) continue
        state.selectedSessions.add(session.id)
      }
    }
    renderPanel()
    return
  }
  if (['session-archive', 'sessions-archive', 'session-restore', 'sessions-restore', 'session-delete', 'sessions-delete'].includes(action)) {
    const ids = id ? [id] : [...state.selectedSessions]
    if (ids.length === 0) return toast('请先选择会话', true)
    const verb = action.includes('archive') ? 'archive' : action.includes('restore') ? 'restore' : 'delete'
    const label = verb === 'archive' ? '归档' : verb === 'restore' ? '恢复' : '删除'
    if (verb === 'delete' && !confirm(`确定删除选中的 ${ids.length} 个会话？删除后不可恢复。`)) return
    try {
      const payload = await api(`/sessions/${verb}`, { method: 'POST', body: { ids } })
      const failed = (payload.results ?? []).filter(row => !row.ok)
      if (failed.length) toast(`${failed.length} 个会话${label}失败：${failed[0].error}`, true)
      else toast(`已${label} ${ids.length} 个会话`)
      await loadSessions()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'run-task' && task) {
    target.disabled = true
    try {
      await api(`/tasks/${task.id}/run`, { method: 'POST' })
      toast('审计已启动')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
      target.disabled = false
    }
    return
  }
  if (action === 'cancel-task' && task) {
    if (state.taskOps[task.id]) return
    state.taskOps[task.id] = 'cancel'
    renderPanel()
    // 状态更新依赖轮询；若后端迟迟没有变化，按钮恢复可点击。
    setTimeout(() => {
      if (state.taskOps[task.id] !== 'cancel') return
      delete state.taskOps[task.id]
      renderPanel()
    }, 15000)
    try {
      await api(`/tasks/${task.id}/cancel`, { method: 'POST' })
      toast('已请求取消审计')
      await load({ silent: true })
    } catch (error) {
      if (state.taskOps[task.id] === 'cancel') delete state.taskOps[task.id]
      toast(error.message, true)
      renderPanel()
    }
    return
  }
  if (action === 'pause-task' && task) {
    if (state.taskOps[task.id]) return
    state.taskOps[task.id] = 'pause'
    renderPanel()
    // 状态更新依赖轮询；若后端迟迟没有变化，按钮恢复可点击。
    setTimeout(() => {
      if (state.taskOps[task.id] !== 'pause') return
      delete state.taskOps[task.id]
      renderPanel()
    }, 15000)
    try {
      await api(`/tasks/${task.id}/pause`, { method: 'POST' })
      toast('已暂停审计，点击「继续」可从中断点恢复')
      await load({ silent: true })
    } catch (error) {
      if (state.taskOps[task.id] === 'pause') delete state.taskOps[task.id]
      toast(error.message, true)
      renderPanel()
    }
    return
  }
  if (action === 'resume-task' && task) {
    try {
      await api(`/tasks/${task.id}/resume`, { method: 'POST' })
      toast('已继续审计（原会话断点恢复）')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'toggle-task' && task) {
    try {
      await api(`/tasks/${task.id}/toggle`, { method: 'POST', body: { enabled: target.dataset.enabled !== '1' } })
      toast(target.dataset.enabled === '1' ? '已停用调度' : '已启用调度')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'delete-task' && task) {
    if (!confirm(`确定删除任务「${task.name}」？关联的漏洞与运行记录会一并删除。`)) return
    try {
      await api(`/tasks/${task.id}`, { method: 'DELETE' })
      toast('任务已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'verify-finding' && finding) return setFindingStatus(finding, 'verified')
  if (action === 'ignore-finding' && finding) return setFindingStatus(finding, 'ignored')
  if (action === 'delete-finding' && finding) {
    if (!confirm(`确定删除漏洞「${finding.title}」？`)) return
    try {
      await api(`/findings/${finding.id}`, { method: 'DELETE' })
      toast('漏洞记录已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'toggle-global-prompt' && globalPrompt) {
    try {
      await api(`/global-prompts/${globalPrompt.id}`, {
        method: 'PUT',
        body: { enabled: target.dataset.enabled !== '1' },
      })
      toast(target.dataset.enabled === '1' ? '全局提示词已禁用' : '全局提示词已启用')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'delete-global-prompt' && globalPrompt) {
    if (!confirm(`确定删除全局提示词「${globalPrompt.name}」？`)) return
    try {
      await api(`/global-prompts/${globalPrompt.id}`, { method: 'DELETE' })
      toast('全局提示词已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'toggle-prompt' && prompt) {
    try {
      await api(`/prompts/${prompt.id}`, {
        method: 'PUT',
        body: { enabled: target.dataset.enabled !== '1' },
      })
      toast(target.dataset.enabled === '1' ? '提示词已禁用' : '提示词已启用')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'delete-prompt' && prompt) {
    const message = prompt.builtin
      ? `确定删除内置提示词「${prompt.name}」？插件重启后内置模板会重新创建。`
      : `确定删除提示词「${prompt.name}」？`
    if (!confirm(message)) return
    try {
      await api(`/prompts/${prompt.id}`, { method: 'DELETE' })
      toast('提示词已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'toggle-skill' && skill) {
    try {
      await api(`/skills/${skill.id}`, {
        method: 'PUT',
        body: { enabled: target.dataset.enabled !== '1' },
      })
      toast(target.dataset.enabled === '1' ? 'Skill 已禁用' : 'Skill 已启用')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'delete-skill' && skill) {
    if (!confirm(`确定删除审计 Skill「${skill.name}」？已被任务引用的 Skill 删除后，相关任务需重新选择。`)) return
    try {
      await api(`/skills/${skill.id}`, { method: 'DELETE' })
      toast('Skill 已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'trajectory-run') {
    download(`${API}/runs/${id}/trajectory`)
    return toast('已开始下载轨迹 JSONL')
  }
  if (action === 'pause-run') {
    try {
      await api(`/runs/${id}/pause`, { method: 'POST' })
      toast('已暂停运行，点击「继续」可从中断点恢复')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'resume-run') {
    try {
      await api(`/runs/${id}/resume`, { method: 'POST' })
      toast('已继续审计（原会话断点恢复）')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'cancel-run') {
    try {
      await api(`/runs/${id}/cancel`, { method: 'POST' })
      toast('已请求取消运行')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'delete-run') {
    if (!confirm('确定删除该运行记录？对应的轨迹 JSONL 文件会一并删除。')) return
    try {
      await api(`/runs/${id}`, { method: 'DELETE' })
      toast('运行记录已删除')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
}

async function setFindingStatus(finding, status) {
  try {
    await api(`/findings/${finding.id}`, { method: 'PATCH', body: { status } })
    toast(`已标记为「${LABELS.findingStatus[status]}」`)
    await load({ silent: true })
  } catch (error) {
    toast(error.message, true)
  }
}

// --------------------------------------------------------------------- init

function bindEvents() {
  document.getElementById('tabs').addEventListener('click', event => {
    const tab = event.target.closest('[data-tab]')
    if (!tab) return
    state.tab = tab.dataset.tab
    document.querySelectorAll('.tab').forEach(node => node.classList.toggle('active', node === tab))
    renderPanel()
    if (state.tab === 'sessions') loadSessions()
  })

  panel().addEventListener('click', event => {
    const target = event.target.closest('[data-action]')
    if (!target) return
    // Let checkbox/radio default behavior update .checked before the handler reads it.
    const isCheckable = target.tagName === 'INPUT' && (target.type === 'checkbox' || target.type === 'radio')
    if (!isCheckable) event.preventDefault()
    handleAction(target.dataset.action, target).catch(error => toast(error.message, true))
  })

  document.getElementById('overlay').addEventListener('click', event => {
    if (event.target.id === 'overlay') closeModal()
  })
  document.addEventListener('keydown', event => {
    // A nested dialog (directory picker) handles Escape itself.
    if (event.key === 'Escape' && state.modalOpen && !document.querySelector('.overlay-nested')) closeModal()
  })
}

async function poll() {
  if (document.hidden || state.modalOpen || state.promptDragging || document.body.classList.contains('col-resizing')) return
  const active = document.activeElement
  if (active && active.closest('#panel') && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
    // 搜索框与筛选条件可以在刷新后恢复焦点继续轮询；设置表单等正在编辑的输入仍暂停刷新。
    if (active.dataset.search) state.keepFocus = `search:${active.dataset.search}`
    else if (active.dataset.filter) state.keepFocus = `filter:${active.dataset.filter}`
    else return
  }
  await load({ silent: true })
}

bindEvents()
// Window resizing can make the action column too narrow for one-line buttons.
let columnResizeTimer = null
window.addEventListener('resize', () => {
  if (columnResizeTimer) clearTimeout(columnResizeTimer)
  columnResizeTimer = setTimeout(() => {
    panel().querySelectorAll('table.resizable').forEach(applyTableWidths)
  }, 150)
})
load().then(loadSessionCount)
setInterval(poll, 4000)
