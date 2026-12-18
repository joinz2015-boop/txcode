import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { Tool, ToolContext, ToolResult } from '../tool.types.js'
import { resolveRgPath } from '../utils/rg-locator.js'

const currentDir = import.meta.dirname
const grep_description = fs.readFileSync(path.join(currentDir, 'grep.txt'), 'utf-8')

const IGNORE_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache']
const MAX_RESULTS = 100
const RG_TIMEOUT_MS = 30000

const WALK_MAX_FILE_BYTES = 2 * 1024 * 1024
const WALK_MAX_FILES = 5000
const WALK_MAX_DEPTH = 12
const WALK_TIMEOUT_MS = 30000
const WALK_CONCURRENCY = 4
const WALK_YIELD_EVERY = 20
const BINARY_PROBE_BYTES = 8 * 1024
const MAX_PATTERN_LENGTH = 500
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/

function matchGlob(pattern: string, filePath: string): boolean {
  const normalizedPattern = pattern.replace(/\./g, '\\.').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  const normalizedPath = filePath.replace(/\\/g, '/')
  return new RegExp(`^${normalizedPattern}$`, 'i').test(normalizedPath)
}

function searchWithRg(
  rgPath: string,
  pattern: string,
  directory: string,
  include?: string,
  abortSignal?: AbortSignal
): Promise<ToolResult> {
  const args = ['--no-heading', '--line-number', '--max-count', String(MAX_RESULTS)]

  if (include) {
    args.push('--glob', include)
  }
  for (const d of IGNORE_DIRS) {
    args.push('--glob', `!${d}/**`)
  }
  args.push('--', pattern, '.')

  return new Promise((resolve) => {
    execFile(rgPath, args, {
      cwd: directory,
      timeout: RG_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      signal: abortSignal,
    }, (err, stdout) => {
      if (abortSignal?.aborted) {
        resolve({ success: false, output: '', error: 'grep aborted', metadata: { aborted: true } })
        return
      }
      if (err && (err as any).killed) {
        resolve({ success: false, output: '', error: `rg timeout after ${RG_TIMEOUT_MS}ms`, metadata: { timeout: true } })
        return
      }
      if (err && err.code !== 1) {
        resolve({ success: false, output: '', error: `rg failed: ${err.message}` })
        return
      }

      const lines = stdout.trim().split('\n').filter(Boolean)
      if (lines.length === 0) {
        resolve({
          success: true,
          output: `No matches found: ${pattern}`,
          metadata: { pattern, directory },
        })
        return
      }

      const results = lines.slice(0, MAX_RESULTS).map(line => {
        const idx1 = line.indexOf(':')
        const idx2 = line.indexOf(':', idx1 + 1)
        return {
          file: line.slice(0, idx1).replace(/\\/g, '/'),
          line: parseInt(line.slice(idx1 + 1, idx2), 10) || 1,
          content: line.slice(idx2 + 1).trim().slice(0, 200),
        }
      })

      const output = `Found ${results.length} matches:\n${results.map(r => `${r.file}:${r.line}: ${r.content}`).join('\n')}`
      resolve({
        success: true,
        output,
        metadata: { total: results.length, pattern, directory },
      })
    })
  })
}

async function searchWithWalk(
  pattern: string,
  directory: string,
  include: string | undefined,
  context: ToolContext
): Promise<ToolResult> {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return {
      success: false,
      output: '',
      error: `Pattern too long for built-in walk search (max ${MAX_PATTERN_LENGTH} chars)`,
    }
  }
  if (NESTED_QUANTIFIER_PATTERN.test(pattern)) {
    return {
      success: false,
      output: '',
      error: 'Pattern contains nested quantifiers that may cause catastrophic backtracking, simplify the pattern',
    }
  }

  const results: { file: string; line: number; content: string }[] = []
  const filePaths: string[] = []
  const deadline = Date.now() + WALK_TIMEOUT_MS
  let timedOut = false
  let aborted = false
  let skippedLargeFiles = 0
  let skippedBinaryFiles = 0
  let filesTruncated = false

  const shouldStop = (): boolean => {
    if (timedOut || aborted) return true
    if (results.length >= MAX_RESULTS) return true
    if (context.abortSignal?.aborted) {
      aborted = true
      return true
    }
    if (Date.now() > deadline) {
      timedOut = true
      return true
    }
    return false
  }

  const collectFiles = async (currentDir: string, depth: number): Promise<void> => {
    if (shouldStop()) return
    if (depth > WALK_MAX_DEPTH) return

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (shouldStop()) return
      if (filePaths.length >= WALK_MAX_FILES) {
        filesTruncated = true
        return
      }

      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.includes(entry.name) && !entry.name.startsWith('.')) {
          await collectFiles(fullPath, depth + 1)
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const relPath = path.relative(directory, fullPath).replace(/\\/g, '/')
        if (include && !matchGlob(include, relPath) && !matchGlob(include, entry.name)) {
          continue
        }
        filePaths.push(fullPath)
      }
    }
  }

  await collectFiles(directory, 0)

  const regex = new RegExp(pattern)
  let sinceYield = 0

  const searchFile = async (filePath: string): Promise<void> => {
    if (shouldStop()) return

    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(filePath)
    } catch {
      return
    }
    if (!stat.isFile()) return
    if (stat.size > WALK_MAX_FILE_BYTES) {
      skippedLargeFiles++
      return
    }
    if (stat.size === 0) return

    let buffer: Buffer
    try {
      buffer = await fs.promises.readFile(filePath)
    } catch {
      return
    }

    const probeLength = Math.min(buffer.length, BINARY_PROBE_BYTES)
    for (let i = 0; i < probeLength; i++) {
      if (buffer[i] === 0) {
        skippedBinaryFiles++
        return
      }
    }

    const content = buffer.toString('utf-8')
    const lines = content.split('\n')
    const relPath = path.relative(directory, filePath).replace(/\\/g, '/')

    for (let j = 0; j < lines.length && results.length < MAX_RESULTS; j++) {
      if (regex.test(lines[j])) {
        results.push({
          file: relPath,
          line: j + 1,
          content: lines[j].trim().slice(0, 200),
        })
      }
    }
  }

  for (let i = 0; i < filePaths.length && results.length < MAX_RESULTS; i += WALK_CONCURRENCY) {
    if (shouldStop()) break
    const batch = filePaths.slice(i, i + WALK_CONCURRENCY)
    await Promise.all(batch.map(searchFile))
    sinceYield += batch.length
    if (sinceYield >= WALK_YIELD_EVERY) {
      sinceYield = 0
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  const notes: string[] = []
  if (skippedLargeFiles > 0) {
    notes.push(`已跳过 ${skippedLargeFiles} 个大文件（> ${Math.round(WALK_MAX_FILE_BYTES / 1024 / 1024)}MB），可用 rg/read_file 精确查看`)
  }
  if (skippedBinaryFiles > 0) {
    notes.push(`已跳过 ${skippedBinaryFiles} 个二进制文件`)
  }
  if (filesTruncated) {
    notes.push(`文件数量已达上限（${WALK_MAX_FILES}），结果可能不完整，建议指定 directory 或 include 缩小范围`)
  }
  const noteSuffix = notes.length > 0 ? `\n\n${notes.join('\n')}` : ''

  const output = results.length === 0
    ? `No matches found: ${pattern}${noteSuffix}`
    : `Found ${results.length} matches:\n${results.map(r => `${r.file}:${r.line}: ${r.content}`).join('\n')}${noteSuffix}`

  if (aborted) {
    return {
      success: false,
      output: results.length > 0 ? output : '',
      error: 'grep aborted',
      metadata: { pattern, directory, aborted: true },
    }
  }

  if (timedOut) {
    return {
      success: false,
      output: results.length > 0 ? output : '',
      error: `grep timeout after ${WALK_TIMEOUT_MS}ms (built-in walk search)`,
      metadata: { pattern, directory, timeout: true },
    }
  }

  return {
    success: true,
    output,
    metadata: results.length === 0
      ? { pattern, directory }
      : { total: results.length, pattern, directory, skippedLargeFiles, skippedBinaryFiles },
  }
}

export const grepTool: Tool = {
  name: 'grep',
  description: grep_description,
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: '正则表达式模式',
      },
      directory: {
        type: 'string',
        description: '搜索目录（可选）',
      },
      include: {
        type: 'string',
        description: '文件模式过滤（可选，如 "*.ts"）',
      },
    },
    required: ['pattern'],
  },
  execute: async (params: { pattern: string; directory?: string; include?: string }, context: ToolContext): Promise<ToolResult> => {
    const { pattern, directory, include } = params
    const dir = directory ? path.resolve(directory) : (context.workDir || process.cwd())

    try {
      new RegExp(pattern)
    } catch {
      return { success: false, output: '', error: `Invalid regex pattern: ${pattern}` }
    }

    const rgPath = await resolveRgPath()
    if (rgPath) {
      const result = await searchWithRg(rgPath, pattern, dir, include, context.abortSignal)
      if (result.success || result.metadata?.aborted || result.metadata?.timeout) {
        return result
      }
    }

    return await searchWithWalk(pattern, dir, include, context)
  },
}
