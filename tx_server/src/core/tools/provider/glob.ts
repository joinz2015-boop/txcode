import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { Tool, ToolContext, ToolResult } from '../tool.types.js'

const currentDir = import.meta.dirname
const glob_description = fs.readFileSync(path.join(currentDir, 'glob.txt'), 'utf-8')

const IGNORE_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache', '__pycache__']

const GLOB_MAX_RESULTS = 5000
const GLOB_MAX_DEPTH = 12
const GLOB_TIMEOUT_MS = 30000
const GLOB_YIELD_EVERY = 200

interface GlobWalkResult {
  results: string[]
  truncated: boolean
  timedOut: boolean
  aborted: boolean
}

function buildGlobRegex(pattern: string): RegExp {
  const regexStr = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<DOUBLESTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<DOUBLESTAR>>/g, '.*')
    .replace(/\?/g, '[^/]')

  return new RegExp(`^${regexStr}$`, 'i')
}

async function glob(pattern: string, dir: string, abortSignal?: AbortSignal): Promise<GlobWalkResult> {
  const results: string[] = []
  const regex = buildGlobRegex(pattern)
  const deadline = Date.now() + GLOB_TIMEOUT_MS
  let truncated = false
  let timedOut = false
  let aborted = false
  let scanned = 0

  const shouldStop = (): boolean => {
    if (truncated || timedOut || aborted) return true
    if (abortSignal?.aborted) {
      aborted = true
      return true
    }
    if (Date.now() > deadline) {
      timedOut = true
      return true
    }
    return false
  }

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (shouldStop()) return
    if (depth > GLOB_MAX_DEPTH) return

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (shouldStop()) return
      if (results.length >= GLOB_MAX_RESULTS) {
        truncated = true
        return
      }

      const fullPath = path.join(currentDir, entry.name)
      const relativePath = path.relative(dir, fullPath).replace(/\\/g, '/')

      if (entry.isDirectory()) {
        if (IGNORE_DIRS.includes(entry.name) || entry.name.startsWith('.')) continue
        if (regex.test(relativePath) || regex.test(entry.name)) {
          results.push(relativePath)
        }
        await walk(fullPath, depth + 1)
      } else if (regex.test(relativePath) || regex.test(entry.name)) {
        results.push(relativePath)
      }

      scanned++
      if (scanned % GLOB_YIELD_EVERY === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
  }

  await walk(dir, 0)
  return { results: results.sort(), truncated, timedOut, aborted }
}

export const globTool: Tool = {
  name: 'glob',
  description: glob_description,
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'glob 模式，如 "**/*.ts" 匹配所有 ts 文件'
      },
      directory: {
        type: 'string',
        description: '搜索目录的绝对路径（可选，默认当前工作目录）'
      }
    },
    required: ['pattern']
  },
  execute: async (params: { pattern: string; directory?: string }, context: ToolContext): Promise<ToolResult> => {
    const { pattern, directory } = params
    const dir = directory ? path.resolve(directory) : (context.workDir || process.cwd())

    const exists = await fs.promises.access(dir).then(() => true).catch(() => false)
    if (!exists) {
      return { success: false, output: '', error: `Directory not found: ${dir}` }
    }

    const { results, truncated, timedOut, aborted } = await glob(pattern, dir, context.abortSignal)

    const notes: string[] = []
    if (truncated) notes.push(`结果数量已达上限（${GLOB_MAX_RESULTS}），建议使用更精确的 pattern 或指定 directory`)
    if (timedOut) notes.push(`搜索超时（${GLOB_TIMEOUT_MS}ms），结果可能不完整`)
    const noteSuffix = notes.length > 0 ? `\n\n${notes.join('\n')}` : ''

    if (aborted) {
      return {
        success: false,
        output: '',
        error: 'glob aborted',
        metadata: { pattern, directory: dir, aborted: true }
      }
    }

    if (timedOut) {
      return {
        success: false,
        output: '',
        error: `glob timeout after ${GLOB_TIMEOUT_MS}ms`,
        metadata: { pattern, directory: dir, timeout: true }
      }
    }

    if (results.length === 0) {
      return { success: true, output: `No files found matching: ${pattern}\nDirectory: ${dir}${noteSuffix}` }
    }

    const maxShow = 100
    const shown = results.length > maxShow ? results.slice(0, maxShow) : results
    const output = `Found ${results.length} files${results.length > maxShow ? ` (showing first ${maxShow})` : ''}:\n${shown.join('\n')}\n\nDirectory: ${dir}${results.length > maxShow ? `\n... and ${results.length - maxShow} more files` : ''}${noteSuffix}`

    return {
      success: true,
      output,
      metadata: { total: results.length, pattern, directory: dir, truncated }
    }
  }
}
