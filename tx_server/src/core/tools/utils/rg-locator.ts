/**
 * ripgrep 可执行文件定位
 *
 * 定位顺序：
 * 1. process.env.RG_PATH（显式覆盖）
 * 2. which('rg')（当前 PATH 查找）
 * 3. 常见绝对路径候选（macOS Homebrew / 系统 bin / 应用内置 resources/bin）
 *
 * 缓存策略：
 * - 命中后缓存绝对路径
 * - 未命中不永久缓存，间隔 RETRY_INTERVAL_MS 后允许重新探测
 */

import fs from 'fs'
import path from 'path'
import which from 'which'

const RETRY_INTERVAL_MS = 30000
const POSIX_CANDIDATE_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

let cachedRgPath: string | null = null
let lastResolvedAt = 0

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (process.platform === 'win32') return true
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function builtinCandidateRoots(): string[] {
  const roots: string[] = []
  const resourcesPath = process.env.TXCODE_RESOURCES_PATH
  if (resourcesPath) roots.push(resourcesPath)
  roots.push(path.resolve(path.dirname(process.execPath), '..', 'Resources'))
  roots.push(path.resolve(import.meta.dirname, '..', '..', '..', '..', '..'))
  return roots
}

function candidatePaths(): string[] {
  const candidates: string[] = []
  const explicit = process.env.RG_PATH
  if (explicit) candidates.push(explicit)

  const fromWhich = which.sync('rg', { nothrow: true })
  if (fromWhich) candidates.push(fromWhich)

  if (process.platform !== 'win32') {
    for (const dir of POSIX_CANDIDATE_DIRS) {
      candidates.push(path.join(dir, 'rg'))
    }
  }

  const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg'
  for (const root of builtinCandidateRoots()) {
    candidates.push(path.join(root, 'bin', binaryName))
  }

  return candidates
}

export async function resolveRgPath(): Promise<string | null> {
  if (cachedRgPath) {
    if (isExecutable(cachedRgPath)) return cachedRgPath
    cachedRgPath = null
  }

  const now = Date.now()
  if (lastResolvedAt && now - lastResolvedAt < RETRY_INTERVAL_MS) {
    return null
  }
  lastResolvedAt = now

  for (const candidate of candidatePaths()) {
    if (isExecutable(candidate)) {
      cachedRgPath = candidate
      return candidate
    }
  }

  return null
}
