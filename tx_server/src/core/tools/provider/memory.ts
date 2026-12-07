import fs from 'fs'
import path from 'path'
import { Tool, ToolContext, ToolResult } from '../tool.types.js'

const memory_description = fs.readFileSync(path.join(import.meta.dirname, 'memory.txt'), 'utf-8')

const MEMORY_FILE = 'MEMORY.md'
const MEMORY_LIMIT = 2200
const MAX_ENTRIES = 10
const MAX_ENTRY_CHARS = 300
const ENTRY_SEPARATOR = '\n§\n'

export function getMemoryPath(workDir: string): string {
  return path.join(workDir, '.txcode', 'memory', MEMORY_FILE)
}

export function loadMemory(workDir: string): string | null {
  const memoryPath = getMemoryPath(workDir)
  if (!fs.existsSync(memoryPath)) return null
  return fs.readFileSync(memoryPath, 'utf-8')
}

export function ensureMemoryDir(workDir: string): void {
  const memoryDir = path.join(workDir, '.txcode', 'memory')
  if (!fs.existsSync(memoryDir)) {
    fs.mkdirSync(memoryDir, { recursive: true })
  }
}

function parseEntries(content: string): string[] {
  if (!content || !content.includes(ENTRY_SEPARATOR)) {
    return content ? [content] : []
  }
  return content.split(ENTRY_SEPARATOR).filter(e => e.trim())
}

function renderEntries(entries: string[]): string {
  return entries.map(e => e.trim()).join(ENTRY_SEPARATOR)
}

function saveMemory(workDir: string, content: string): string {
  ensureMemoryDir(workDir)
  const memoryPath = getMemoryPath(workDir)
  const tempPath = memoryPath + '.tmp'
  fs.writeFileSync(tempPath, content, 'utf-8')
  fs.renameSync(tempPath, memoryPath)
  return content
}

const FORBIDDEN_PATTERNS = [
  '已修复', '待修复', '已完成', '待完成', '待处理',
  'task done', 'task completed', 'task pending',
  'fixed', 'resolved', 'in progress',
  'todo', 'to-do', '待办', '已完成工作', '任务进度', '会话结果'
]

function isLowValueContent(content: string): boolean {
  const lowerContent = content.toLowerCase()
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (lowerContent.includes(pattern.toLowerCase())) {
      return true
    }
  }
  return false
}

export const memoryTool: Tool = {
  name: 'memory',
  description: memory_description,
  parameters: {
    type: 'object',
    properties: {
      content: { type: 'string', description: '要添加的记忆条目（仅添加，不支持修改/删除/查询）' },
    },
    required: ['content'],
  },
  execute: async (params: { content?: string }, context: ToolContext): Promise<ToolResult> => {
    const workDir = context.workDir || process.cwd()

    const rawContent = (params.content || '').trim()
    if (!rawContent) {
      return { success: false, output: '', error: 'content required' }
    }

    if (isLowValueContent(rawContent)) {
      return {
        success: true,
        output: '禁止记录任务进度、会话结果、已完成工作日志或临时的待办事项状态。如果对话中没有高价值信息可以选择不记录记忆。',
        metadata: { blocked: true, reason: 'low-value content' }
      }
    }

    const currentContent = loadMemory(workDir) || ''
    const entries = parseEntries(currentContent)
    entries.push(rawContent.slice(0, MAX_ENTRY_CHARS))

    let evicted = 0
    while (entries.length > MAX_ENTRIES) {
      entries.shift()
      evicted++
    }

    let text = renderEntries(entries)
    while (text.length > MEMORY_LIMIT && entries.length > 1) {
      entries.shift()
      text = renderEntries(entries)
      evicted++
    }
    if (text.length > MEMORY_LIMIT) {
      text = text.slice(0, MEMORY_LIMIT)
    }

    saveMemory(workDir, text)

    return {
      success: true,
      output: `Memory added. Entries: ${entries.length}/${MAX_ENTRIES}, Chars: ${text.length}/${MEMORY_LIMIT}${evicted > 0 ? `, Evicted: ${evicted} oldest` : ''}`,
      metadata: { saved: text.length, entries: entries.length, evicted }
    }
  }
}
