import { spawn } from 'child_process'
import { Tool, ToolContext, ToolResult } from '../tool.types.js'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import which from 'which'

const currentDir = import.meta.dirname
const bash_description = fs.readFileSync(path.join(currentDir, 'bash.txt'), 'utf-8')

const DEFAULT_TIMEOUT = 120000
const MAX_BYTES = 50 * 1024
const MAX_LINES = 2000
const KILL_ESCALATION_MS = 3000

let activeProcessGroups = new Set<number>()
let exitHookRegistered = false

function registerExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.on('exit', () => {
    for (const pid of activeProcessGroups) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch { /* 进程已退出 */ }
      }
    }
    activeProcessGroups.clear()
  })
}

function trackProcessGroup(pid: number): void {
  activeProcessGroups.add(pid)
  registerExitHook()
}

function untrackProcessGroup(pid: number): void {
  activeProcessGroups.delete(pid)
}

function getGitBashPath(): string | null {
  if (process.platform !== 'win32') return null

  const gitPath = which.sync('git', { nothrow: true })
  if (!gitPath) return null

  const bashPath = path.resolve(path.dirname(gitPath), '..',  'bin', 'bash.exe')

  try {
    if (fs.statSync(bashPath).isFile()) {
      return bashPath
    }
  } catch {}
  return null
}

function getShellConfig(): { shell: string; args: string[]; useBash: boolean } {
  if (process.platform === 'win32') {
    const gitBash = getGitBashPath()
    if (gitBash) {
      return { shell: gitBash, args: ['-c'], useBash: true }
    }
    return { shell: process.env.COMSPEC || 'cmd.exe', args: [], useBash: false }
  }
  return { shell: process.env.SHELL || '/bin/sh', args: ['-c'], useBash: false }
}

export const bashTool: Tool = {
  name: 'bash',
  description: bash_description,
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: '要执行的命令'
      },
      workdir: {
        type: 'string',
        description: '工作目录（可选，默认为当前目录）'
      },
      timeout: {
        type: 'number',
        description: '超时时间，毫秒（可选，默认 120000 = 2分钟）'
      }
    },
    required: ['command']
  },
  execute: async (params: { command: string; workdir?: string; timeout?: number }, context: ToolContext): Promise<ToolResult> => {
    const { command, workdir, timeout = DEFAULT_TIMEOUT } = params
    const cwd = workdir || context.workDir || process.cwd()

    let output = ''
    let truncated = false
    let closed = false

    const { shell, args, useBash } = getShellConfig()
    const useProcessGroup = process.platform !== 'win32'

    const proc = spawn(useBash ? shell : command, useBash ? [...args, command] : [], {
      shell: useBash ? undefined : (shell || true),
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
      windowsHide: true
    })

    if (useProcessGroup && proc.pid) {
      trackProcessGroup(proc.pid)
    }

    let escalated = false

    const killTree = () => {
      if (!proc.pid) return
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore', windowsHide: true })
        return
      }
      const groupPid = proc.pid
      const signalGroup = (sig: NodeJS.Signals) => {
        if (closed) return
        try {
          process.kill(-groupPid, sig)
        } catch {
          try {
            proc.kill(sig)
          } catch { /* 进程已退出 */ }
        }
      }
      signalGroup('SIGTERM')
      if (escalated) return
      escalated = true
      const forceTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_ESCALATION_MS)
      forceTimer.unref?.()
    }

    const appendOutput = (text: string): boolean => {
      if (truncated) return false
      output += text
      if (output.length <= MAX_BYTES) return false
      output = output.slice(0, MAX_BYTES) + '\n\n[output truncated - exceeded ' + MAX_BYTES + ' bytes]'
      truncated = true
      return true
    }

    const destroyStreams = () => {
      proc.stdout?.destroy()
      proc.stderr?.destroy()
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (appendOutput(chunk.toString())) {
        killTree()
        destroyStreams()
      }
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (appendOutput(chunk.toString())) {
        killTree()
        destroyStreams()
      }
    })

    const abortHandler = () => {
      killTree()
      destroyStreams()
    }
    context.abortSignal?.addEventListener('abort', abortHandler)

    const timeoutTimer = setTimeout(() => {
      if (!truncated) {
        output += '\n\n[command timed out after ' + timeout + 'ms]'
      }
      killTree()
      destroyStreams()
    }, timeout)

    try {
      await new Promise<void>((resolve, reject) => {
        proc.on('close', () => {
          closed = true
          clearTimeout(timeoutTimer)
          context.abortSignal?.removeEventListener('abort', abortHandler)
          resolve()
        })
        proc.on('error', (err) => {
          closed = true
          clearTimeout(timeoutTimer)
          context.abortSignal?.removeEventListener('abort', abortHandler)
          reject(err)
        })
      })
    } catch (err: any) {
      if (useProcessGroup && proc.pid) {
        untrackProcessGroup(proc.pid)
      }
      return {
        success: false,
        output,
        error: err.message
      }
    }

    if (useProcessGroup && proc.pid) {
      untrackProcessGroup(proc.pid)
    }

    const lines = output.split('\n').length
    if (lines > MAX_LINES) {
      const truncatedLines = output.split('\n').slice(0, MAX_LINES).join('\n')
      output = truncatedLines + '\n\n[output truncated - exceeded ' + MAX_LINES + ' lines]'
    }

    return {
      success: true,
      output: output || '命令执行成功（无输出）',
      metadata: { exitCode: proc.exitCode }
    }
  }
}
