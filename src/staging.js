import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 与 api.js 的请求体上限（128MB）对齐：Base64 上传会膨胀约 1.34 倍，
// 文本参考文件保存时还会转义进 JSON（最坏约 2 倍体积），单文件与合计上限
// 按 48MB 控制，保证上传与保存请求都不会超过 128MB 请求体限制。
const MAX_FILE_BYTES = 48 * 1024 * 1024
const MAX_TOTAL_BYTES = 48 * 1024 * 1024
const MAX_FILES = 2000
const TTL_MS = 24 * 60 * 60 * 1000
const UPLOAD_ID = /^u_[a-z0-9]{8}$/

/**
 * Skill 编辑时的临时上传区：新建 / 编辑 Skill 上传的二进制文件先落到
 * `<dataDir>/staging/<uploadId>/`，保存时再整体读入并写入 DSH Skill 目录，
 * 避免大文件走浏览器内存和 JSON 请求体。
 */
export function stagingRoot(dataDir) {
  return join(dataDir, 'staging')
}

/** 创建一次上传会话目录，同时清理超过 24 小时的旧会话。 */
export function createStagingUpload(root) {
  mkdirSync(root, { recursive: true })
  cleanupExpired(root)
  const uploadId = `u_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  mkdirSync(join(root, uploadId), { recursive: true })
  return uploadId
}

/** 写入一个暂存文件；目录不存在时自动创建。 */
export function writeStagedFile(root, uploadId, relPath, buffer) {
  if (!UPLOAD_ID.test(String(uploadId ?? ''))) throw stagingError('上传会话不存在或已过期，请重新上传')
  const path = safeRelPath(relPath)
  if (!path) throw stagingError('参考文件相对路径不合法')
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? [])
  if (data.length > MAX_FILE_BYTES) throw stagingError(`单个文件超过 ${formatSize(MAX_FILE_BYTES)}，请压缩后再上传`)

  const dir = join(root, uploadId)
  if (!existsSync(dir)) throw stagingError('上传会话不存在或已过期，请重新上传')
  const used = listFiles(root, uploadId)
  if (used.length >= MAX_FILES) throw stagingError(`暂存文件数量过多，上限 ${MAX_FILES} 个`)
  const total = used.reduce((sum, file) => sum + file.size, 0)
  if (total + data.length > MAX_TOTAL_BYTES) {
    throw stagingError(`暂存文件总大小超过 ${formatSize(MAX_TOTAL_BYTES)}，请分批上传`)
  }

  const target = join(dir, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, data)
  return { staging_key: `${uploadId}/${path}`, path, size: data.length }
}

/** 列出一次上传会话里已暂存的文件。 */
export function listStagedFiles(root, uploadId) {
  if (!UPLOAD_ID.test(String(uploadId ?? ''))) return []
  return listFiles(root, uploadId)
}

/** 读取暂存文件；过期或缺失时返回 null。 */
export function readStagedFile(root, stagingKey) {
  const key = String(stagingKey ?? '').trim()
  const index = key.indexOf('/')
  if (index <= 0) return null
  const uploadId = key.slice(0, index)
  const path = safeRelPath(key.slice(index + 1))
  if (!UPLOAD_ID.test(uploadId) || !path) return null
  const target = join(root, uploadId, path)
  try {
    return readFileSync(target)
  } catch {
    return null
  }
}

/** 从 `staging_key` 中取出上传会话 ID。 */
export function uploadIdOf(stagingKey) {
  const key = String(stagingKey ?? '').trim()
  const index = key.indexOf('/')
  return index > 0 ? key.slice(0, index) : ''
}

/** 删除一次上传会话目录。 */
export function deleteStagingUpload(root, uploadId) {
  if (!UPLOAD_ID.test(String(uploadId ?? ''))) return false
  const dir = join(root, uploadId)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}

function listFiles(root, uploadId) {
  const dir = join(root, uploadId)
  if (!existsSync(dir)) return []
  const files = []
  const walk = (current, prefix) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full, rel)
        continue
      }
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        size = 0
      }
      files.push({ path: rel, size })
    }
  }
  walk(dir, '')
  return files
}

function cleanupExpired(root) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    try {
      if (now - statSync(dir).mtimeMs > TTL_MS) rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响本次上传
    }
  }
}

/** 去掉 `..`、盘符和多余的斜杠，只保留安全的相对路径。 */
function safeRelPath(value) {
  let path = String(value ?? '')
    .replaceAll('\\', '/')
    .trim()
    .replace(/^\.?\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return ''
  if (path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return ''
  return path.length > 200 ? '' : path
}

function formatSize(size) {
  if (size >= 1024 * 1024) return `${Math.round(size / 1024 / 1024)}MB`
  return `${Math.round(size / 1024)}KB`
}

function stagingError(message) {
  const error = new Error(message)
  error.status = 400
  return error
}
