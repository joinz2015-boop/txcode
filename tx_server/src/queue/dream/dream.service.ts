import { DreamQueue } from './dream.queue.js'
import { InitHandler } from './handlers/init.handler.js'
import { ClearSessionHandler } from './handlers/clear-session.handler.js'
import { configService } from '../../service/config/index.js'
import { v4 as uuidv4 } from 'uuid'

class DreamService {
  private intervalMs = 30 * 60 * 1000
  //private intervalMs = 60 * 1000
  private timer: NodeJS.Timeout | null = null
  private queue: DreamQueue = new DreamQueue()
  private disabledLogged = false

  init(): void {
    this.queue.register(new InitHandler())
    this.queue.register(new ClearSessionHandler())
    this.queue.start()

    this.enqueueInit()

    this.timer = setInterval(() => {
      this.enqueueInit()
      this.queue.enqueue({
        id: uuidv4(),
        type: 'clear-session',
        createdAt: new Date(),
      })
    }, this.intervalMs)

  }

  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.queue.stop()
  }

  enqueue(): void {
    this.enqueueInit()
  }

  private isEnabled(): boolean {
    const enabled = configService.isDreamEnabled()
    if (!enabled && !this.disabledLogged) {
      console.log('[Dream] disabled by config')
      this.disabledLogged = true
    }
    if (enabled) this.disabledLogged = false
    return enabled
  }

  private enqueueInit(): void {
    if (!this.isEnabled()) return
    this.queue.enqueue({
      id: uuidv4(),
      type: 'init',
      createdAt: new Date(),
    })
  }
}

export const dreamService = new DreamService()
