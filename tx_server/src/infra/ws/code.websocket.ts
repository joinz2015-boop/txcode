/**
 * Code WebSocket 处理器
 * 
 * 处理 /ws/code 路径的 WebSocket 消息
 * 所有消息广播给所有连接的客户端，前端根据 sessionId 决定是否显示
 */

import { WebSocket } from 'ws';
import { sessionService } from '../../service/session/index.js';
import type { Session } from '../../entity/session.entity.js';
import { codeChatService } from '../../service/codeChat/index.js';
import { projectService } from '../../service/project/project.service.js';
import { memoryService } from '../../service/memory/index.js';
import { configService } from '../../service/config/index.js';
import { buildPrefixName, NAME_MAX_LENGTH } from '../../service/session/session-name.service.js';
import { getProvider } from '../../core/ai/provider/provider.router.js';
import { NameAgent } from '../../core/ai/agents/name/name.agent.js';
import { log } from '../../service/logger/index.js';

export class CodeWebSocketHandler {
  private wsClients: Set<WebSocket> = new Set();
  private abortControllers: Map<string, AbortController> = new Map();

  handle(ws: WebSocket): void {
    this.wsClients.add(ws);
    log.debug('[CodeWebSocket]', 'client connected, total:', this.wsClients.size);
    ws.send(JSON.stringify({ type: 'connected', message: 'WebSocket connected' }));

    ws.on('message', async (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        log.debug('[CodeWebSocket]', 'message received:', msg.type);
        await this.handleMessage(ws, msg);
      } catch (e) {
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid message format' }));
      }
    });

    ws.on('close', () => {
      this.wsClients.delete(ws);
      log.debug('[CodeWebSocket]', 'client disconnected, remaining:', this.wsClients.size);
    });
  }

  broadcast(message: any): void {
    const data = JSON.stringify(message);
    for (const client of this.wsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    }
  }

  private async handleMessage(ws: WebSocket, msg: any): Promise<void> {
    const { type, data } = msg;

    switch (type) {
      case 'chat':
        await this.handleChat(data);
        break;
      case 'stop':
        this.handleStop(data);
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      case 'get_running_sessions':
        this.handleGetRunningSessions(ws);
        break;
      case 'name_session':
        await this.handleNameSession(data);
        break;
      default:
        ws.send(JSON.stringify({ type: 'error', error: 'Unknown message type' }));
    }
  }

  private handleGetRunningSessions(ws: WebSocket): void {
    const sessions = sessionService.getAll();
    const runningSessionIds = sessions
      .filter(s => s.status === 'processing')
      .map(s => s.id);
    ws.send(JSON.stringify({ type: 'running_sessions', data: { runningSessionIds } }));
  }

  private async handleNameSession(data: any): Promise<void> {
    const { sessionId, folderName, userInput } = data;
    if (!sessionId || !folderName) return;
    try {
      if (configService.getSessionNameMode() === 'prefix') {
        const name = buildPrefixName(userInput);
        this.broadcast({ type: 'rename', data: { folderName, sessionName: name } });
        return;
      }
      const provider = getProvider();
      const agent = new NameAgent({ provider, sessionId, memoryService, userInput });
      const result = await agent.run();
      const name = result.name.slice(0, NAME_MAX_LENGTH);
      this.broadcast({ type: 'rename', data: { folderName, sessionName: name } });
    } catch (e) {
      console.error('[NameSession] Error:', e);
    }
  }

  private handleStop(data: any): void {
    const { sessionId } = data;
    if (!sessionId) return;

    const controller = this.abortControllers.get(sessionId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(sessionId);
      sessionService.setIdle(sessionId);
    }
  }

  private async handleChat(data: any): Promise<void> {
    const { message, sessionId, projectPath, enableDevLog, mediaFiles, agent, planFilePath, webContentsId } = data;

    if (!sessionId) {
      this.broadcast({ type: 'error', error: 'sessionId is required' });
      return;
    }

    let session = sessionService.get(sessionId);
    let chatMessage = message;
    if (!session) {
      const title = message.length > 10 ? message.slice(0, 10) + '...' : message;
      session = sessionService.createWithId(sessionId, title, projectPath);
    }

    const existingController = this.abortControllers.get(sessionId);
    if (existingController) {
      existingController.abort();
    }

    const abortController = new AbortController();
    this.abortControllers.set(sessionId, abortController);

    let processedMediaFiles: any[] | undefined;
    if (mediaFiles?.length > 0) {
      processedMediaFiles = mediaFiles.map((mf: any) => ({
        filePath: mf.filePath,
        type: mf.type || 'image/png',
      }));
    }

    try {
      sessionService.switchTo(session.id);
      sessionService.setProcessing(session.id);

      log.debug('[CodeWebSocket]', 'chat start, sessionId:', session.id);

      const result = await codeChatService.handleChat({
        message: chatMessage,
        sessionId: session.id,
        projectPath: projectPath || session.projectPath || projectService.getCurrentProjectPath(),
        enableDevLog,
        abortSignal: abortController.signal,
        mediaFiles: processedMediaFiles,
        agentName: agent || 'code',
        planFilePath,
        webContentsId,
        onStep: (step: any, iteration: number, usage?: any) => {
          this.broadcast({ type: 'step', data: { ...step, iteration, sessionId: session.id, usage: usage ? {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
          } : undefined } });
        },
        onCompact: (info: { beforeTokens: number; afterTokens: number; summary?: string }) => {
          this.broadcast({ type: 'compact', data: { ...info, sessionId: session.id } });
        },
      });

      log.debug('[CodeWebSocket]', 'chat completed, sessionId:', session.id, 'iterations:', result.iterations);

      this.broadcast({
        type: 'done',
        data: {
          sessionId: session.id,
          response: result.answer,
          iterations: result.iterations,
          success: result.success,
          usage: result.usage ? {
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            totalTokens: result.usage.totalTokens,
          } : undefined,
        }
      });
      sessionService.setCompleted(session.id);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      const isAbort = error instanceof Error && (
        error.name === 'AbortError' ||
        errorMsg === 'ABORTED' ||
        errorMsg.toLowerCase().includes('abort')
      );
      if (isAbort) {
        this.broadcast({ type: 'stopped', sessionId: session?.id || sessionId, reason: 'user_cancelled' });
      } else {
        this.broadcast({ type: 'error', sessionId: session?.id || sessionId, error: errorMsg });
      }
      sessionService.setIdle(sessionId);
    } finally {
      this.abortControllers.delete(sessionId);
    }
  }
}

export const codeWebSocketHandler = new CodeWebSocketHandler();
