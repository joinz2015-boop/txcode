/**
 * Web 服务模块
 * 
 * 本模块提供 TXCode 的 Web 服务功能，使用 Express 框架构建
 * 
 * 主要功能：
 * 1. HTTP 服务器 - 监听指定端口，接受客户端请求
 * 2. 中间件配置 - CORS、JSON 解析、URL 编码
 * 3. API 路由 - 提供聊天、会话、配置、技能等 RESTful API
 * 4. 静态文件服务 - 提供 Vue 前端构建产物
 * 5. SPA 路由支持 - 所有非 API 路由返回 index.html (支持前端路由)
 * 6. 健康检查 - /health 端点用于服务健康检测
 * 7. 优雅关闭 - 处理 SIGTERM/SIGINT 信号、父进程 IPC shutdown 消息与 disconnect，
 *    统一回收 WebSocket、终端进程树、LSP 进程树并关闭数据库连接
 * 
 * 端口配置：默认 40000，可通过命令行参数 --port 指定
 */

import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import * as path from 'path';
import * as fs from 'fs';
import * as readline from 'readline';
import * as http from 'http';
import * as os from 'os';
import { exec } from 'child_process';
import { monitorEventLoopDelay } from 'perf_hooks';
import { registerAllRoutes } from '../../api/index.js';
import { webSocketService } from '../ws/websocket.service.js';
import { terminalService } from '../../service/terminal/index.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.resolve(__dirname, '..', '..', '..');
import { dbService } from '../../core/db/db.service.js';
import { configService } from '../../service/config/config.service.js';
import { logger } from '../../service/logger/logger.js';
import { projectService } from '../../service/project/project.service.js';
import { log } from '../../service/logger/index.js';

/**
 * 事件循环延迟监控
 *
 * 每 30s 采样一次事件循环延迟，p99 超过 500ms 时打 WARN（附当前执行中的工具名），
 * 用于定位阻塞主线程的工具调用（如大目录遍历、同步文件 IO）
 */
const EVENT_LOOP_MONITOR_INTERVAL_MS = 30000;
const EVENT_LOOP_WARN_THRESHOLD_MS = 500;

let eventLoopMonitorStarted = false;

function startEventLoopMonitor(): void {
  if (eventLoopMonitorStarted) return;
  eventLoopMonitorStarted = true;

  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  const timer = setInterval(() => {
    const p99Ms = histogram.percentile(99) / 1e6;
    if (p99Ms > EVENT_LOOP_WARN_THRESHOLD_MS) {
      const currentTool = (globalThis as any).__txcodeCurrentTool || 'idle';
      log.warn(
        '[EventLoop]',
        `event loop delay p99=${p99Ms.toFixed(0)}ms (> ${EVENT_LOOP_WARN_THRESHOLD_MS}ms)`,
        'currentTool:',
        currentTool
      );
    }
    histogram.reset();
  }, EVENT_LOOP_MONITOR_INTERVAL_MS);

  timer.unref?.();
}

/**
 * WebService 类
 * 
 * 封装 Express Web 服务器的创建、配置和启动逻辑
 * 
 * 使用示例：
 *   const webService = new WebService(40000);
 *   await webService.start();
 */
export class WebService {
  private app: Express;
  private port: number;
  private server: http.Server | null = null;

  /**
   * 构造函数
   * 
   * @param port - 服务监听端口，默认 40000
   * 
   * 初始化流程：
   * 1. 保存端口号
   * 2. 创建 Express 应用实例
   * 3. 调用 setupMiddleware() 配置中间件
   * 4. 调用 setupRoutes() 配置路由
   */
  constructor(port: number = 40000) {
    this.port = port;
    this.app = express();
    this.setupMiddleware();   // 配置中间件
    this.setupRoutes();       // 配置路由
  }

  /**
   * 配置中间件
   * 
   * 中间件是在请求处理管道中执行的函数，可以在请求到达路由之前进行预处理
   * 
   * 配置的中间件：
   * 1. cors() - 跨域资源共享，允许浏览器访问不同域名的资源
   *    - 用于开发环境，前端可能运行在不同的端口
   *    - 生产环境应配置具体的允许域名
   * 
   * 2. express.json() - JSON 请求体解析
   *    - limit: '10mb' - 允许最大 10MB 的请求体
   *    - 用于解析 POST 请求中的 JSON 数据
   * 
   * 3. express.urlencoded() - URL 编码请求体解析
   *    - extended: true - 允许使用高级 URL 编码
   *    - 用于解析表单提交的数据
   */
  private setupMiddleware(): void {
    // CORS 中间件 - 允许跨域请求
    this.app.use(cors());
    
    // JSON 解析中间件 - 解析 JSON 请求体
    this.app.use(express.json({ limit: '10mb' }));
    
    // URL 编码解析中间件 - 解析表单数据
    this.app.use(express.urlencoded({ extended: true }));

    // HTTP 请求耗时 debug 日志中间件（--log-level debug 时打印每个请求）
    this.app.use((req: Request, res: Response, next: any) => {
      const start = Date.now();
      res.on('finish', () => {
        log.debug('[HTTP]', `${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
      });
      next();
    });
  }

  /**
   * 配置路由
   * 
   * 路由是请求路径与处理函数之间的映射
   * 
   * 路由结构：
   * - GET  /health         -> 健康检查 (返回服务状态和时间戳)
   * - /api/*               -> API 路由 (见 apiRouter)
   * - 静态文件             -> Vue 前端构建产物
   * - GET  /{*splat}       -> SPA fallback (所有非 API 路由返回 index.html)
   */
  private setupRoutes(): void {
    /**
     * 健康检查端点
     * 
     * 用途：
     * 1. Kubernetes/负载均衡器 健康探测
     * 2. 监控服务是否正常运行
     * 3. 获取服务启动时间
     * 
     * 响应示例：
     *   {
     *     "status": "ok",
     *     "timestamp": "2024-01-01T00:00:00.000Z"
     *   }
     */
    this.app.get('/health', (req: Request, res: Response) => {
      res.json({ 
        status: 'ok', 
        timestamp: new Date().toISOString() 
      });
    });

    /**
     * API 路由注册
     *
     * 由 src/api/index.ts 的 registerAllRoutes() 在 start() 中完成
     * 此处不再提前挂载空 Router，避免路由顺序问题。
     */

    const uploadDir = path.join(os.homedir(), '.txcode', 'uploads');
    this.app.use('/uploads', express.static(uploadDir));

    this.app.use('/design_html', (req: Request, res: Response) => {
      let decodedPath = req.path;
      try {
        decodedPath = decodeURIComponent(req.path);
      } catch {
        return res.status(400).send('Bad Request');
      }
      if (!decodedPath.endsWith('.html')) {
        return res.status(404).send('Not Found');
      }
      if (decodedPath.includes('..') || decodedPath.includes('~')) {
        return res.status(400).send('Bad Request');
      }
      const projectPath = projectService.getCurrentProjectPath();
      if (!projectPath) {
        return res.status(404).send('Not Found');
      }
      const relativePath = decodedPath.replace(/^\//, '');
      const fullPath = path.join(projectPath, '.txcode', 'design', relativePath);
      const designRoot = path.resolve(path.join(projectPath, '.txcode', 'design'));
      if (!path.resolve(fullPath).startsWith(designRoot)) {
        return res.status(400).send('Bad Request');
      }
      if (!fs.existsSync(fullPath)) {
        return res.status(404).send('Not Found');
      }
      let content = fs.readFileSync(fullPath, 'utf-8');
      const navScript = '<script>(function(){function n(){try{window.parent.postMessage({type:"txcode:design-navigate",pathname:window.location.pathname},"*")}catch(e){}}n();window.addEventListener("hashchange",n)})();</script>';
      const bodyCloseIdx = content.lastIndexOf('</body>');
      if (bodyCloseIdx !== -1) {
        content = content.slice(0, bodyCloseIdx) + navScript + content.slice(bodyCloseIdx);
      } else {
        content += navScript;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(content);
    });

    /**
     * 静态文件服务与 SPA fallback
     * 
     * 检查前端是否已构建：
     * - 如果 tx_desktop/dist 目录存在，提供静态文件服务
     * - 如果不存在，返回提示信息
     * 
     * 静态文件服务配置：
     * - express.static() 会自动处理静态文件的 MIME 类型、缓存等
     * - 访问 http://localhost:40000/ 会返回 index.html
     * 
     * SPA 路由支持：
     * - 使用通配符路由 /{*splat} 捕获所有未匹配的请求
     * - 将请求重定向到 index.html，让前端路由处理
     * - 这样前端可以处理 /chat、/settings 等前端路由
     * - 跳过以 /api 开头的请求，返回 404
     */
    const devWebDistPath = path.join(process.cwd(), 'tx_desktop', 'dist');
    const prodWebDistPath = path.join(packageRoot, 'tx_desktop', 'dist');
    const webDistPath = fs.existsSync(devWebDistPath) ? devWebDistPath : prodWebDistPath;
    
    if (fs.existsSync(webDistPath)) {
      this.app.use(express.static(webDistPath));
    }

    /**
     * 错误处理中间件
     * 
     * 捕获所有未处理的错误，统一返回 JSON 格式的错误响应
     * 
     * 注意：Express 的错误处理中间件需要 4 个参数
     *       这样 Express 会识别它为错误处理中间件
     */
    this.app.use((err: Error, req: Request, res: Response, next: any) => {
      console.error('Error:', err.message);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    });
  }

  /**
   * 启动 Web 服务
   * 
   * 启动流程：
   * 1. 初始化数据库 (dbService.init())
   * 2. 启动 Express 服务器监听指定端口
   * 3. 打印服务信息 (URL、API 文档)
   * 4. 注册信号处理器 (优雅关闭)
   * 
   * @returns {Promise<void>} 服务启动完成后 resolve
   * 
   * @throws {Error} 如果端口已被占用或其他网络错误
   */
  async start(options?: { noBrowser?: boolean }): Promise<void> {
    await dbService.init();

    startEventLoopMonitor();

    // 注册新的显式路由系统（自动扫描 api/**/*_routes.ts）
    await registerAllRoutes(this.app as any);
    log.debug('[WebServer]', 'routes registered');

    // SPA fallback：必须在 API 路由之后注册，否则会拦截所有 /api/* 请求返回 404
    const devWebDistPath = path.join(process.cwd(), 'tx_desktop', 'dist');
    const prodWebDistPath = path.join(packageRoot, 'tx_desktop', 'dist');
    const webDistPath = fs.existsSync(devWebDistPath) ? devWebDistPath : prodWebDistPath;

    if (fs.existsSync(webDistPath)) {
      log.debug('[WebServer]', 'frontend dist found:', webDistPath);
      this.app.get('/{*splat}', (req: Request, res: Response) => {
        if (req.path.startsWith('/api')) {
          return res.status(404).json({ success: false, error: 'Not Found' });
        }
        res.sendFile(path.join(webDistPath, 'index.html'));
      });
    } else {
      log.debug('[WebServer]', 'frontend dist not found, SPA fallback disabled');
      this.app.use('/{*splat}', (req: Request, res: Response) => {
        if (req.path.startsWith('/api')) {
          return res.status(404).json({ success: false, error: 'Not Found' });
        }
        res.send(`<h1>TXCode</h1><p>前端未构建。请运行：cd tx_desktop && npm install && npm run build</p>`);
      });
    }

    const { initJobs } = await import('../../service/job/index.js');
    await initJobs();

    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.app);
      webSocketService.initialize(this.server);

      this.server.listen(this.port, () => {
        // ========== 步骤 3: 打印服务信息 ==========
        log.debug('[WebServer]', 'listening on port:', this.port);
        console.log(`TXCode Web 服务已启动: http://localhost:${this.port}`);
        
        const devWebDistPath = path.join(process.cwd(), 'tx_desktop', 'dist');
        const prodWebDistPath = path.join(packageRoot, 'tx_desktop', 'dist');
        const webDistPathForLog = fs.existsSync(devWebDistPath) ? devWebDistPath : prodWebDistPath;
        if (fs.existsSync(webDistPathForLog)) {
          console.log(`桌面页面: http://localhost:${this.port}`);
        } else {
          console.log(`提示: 前端未构建，请 cd tx_desktop && npm install && npm run build`);
        }
        
        console.log(`API 文档: http://localhost:${this.port}/api`);
        console.log(`按 Ctrl+C 停止服务\n`);

        const url = `http://localhost:${this.port}`;
        if (!options?.noBrowser) {
          if (process.platform === 'win32') {
            exec(`start ${url}`);
          } else if (process.platform === 'darwin') {
            exec(`open ${url}`);
          } else {
            exec(`xdg-open ${url}`);
          }
        }

        /**
         * 优雅关闭处理器
         * 
          * 处理流程：
          * 1. 接收 SIGTERM/SIGINT 信号，或父进程 IPC shutdown 消息 / disconnect
          * 2. 打印关闭提示
          * 3. 关闭 WebSocket、回收终端与 LSP 子进程树
          * 4. 关闭 HTTP 服务器 (停止接受新请求)
          * 5. 关闭调度任务与数据库连接
          * 6. 退出进程
          * 
         * 超时机制：
         * - 如果 3 秒内未正常关闭，强制退出进程
         * - 防止服务挂起无法退出
         */
        let shuttingDown = false;

        const shutdown = async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          log.debug('[WebServer]', 'shutdown triggered');
          console.log('\n正在关闭服务...');

          // 先断开实时通道，避免关闭期间客户端重连
          webSocketService.close();

          // 回收子进程：终端进程树、LSP 进程树（同步执行，避免关闭流程被阻塞）
          try {
            terminalService.destroyAll();
          } catch (e) {
            log.debug('[WebServer]', 'destroy terminals failed:', String(e));
          }

          try {
            const { killAllLSP } = await import('../../core/lsp/index.js');
            killAllLSP();
          } catch (e) {
            log.debug('[WebServer]', 'kill lsp failed:', String(e));
          }

          // 断开 Electron CDP 调试连接（尽力而为，不阻塞关闭流程）
          import('../../service/test/playwrightManager.js')
            .then(({ playwrightManager }) => playwrightManager.disconnect())
            .catch(() => { /* 忽略断开异常 */ });

          this.server?.close(async () => {
            const { shutdownJobs } = await import('../../service/job/index.js');
            await shutdownJobs();
            dbService.close();
            console.log('服务已关闭');
            process.exit(0);
          });
          setTimeout(() => {
            console.log('强制退出');
            process.exit(1);
          }, 3000);
        };

        // 注册信号处理器
        process.on('SIGTERM', shutdown);  // Docker/K8s 发送的终止信号
        process.on('SIGINT', shutdown);   // Ctrl+C 发送的中断信号

        // 父进程（桌面端 main.js）通过 fork 的 IPC 通道通知关闭
        process.on('message', (message: unknown) => {
          if ((message as { type?: string } | null)?.type === 'shutdown') {
            void shutdown();
          }
        });

        // 父进程被强杀时 IPC 通道断开，兜底关闭，避免成为孤儿进程
        process.on('disconnect', () => {
          void shutdown();
        });

        // 进程退出兜底：同步回收终端进程树
        process.on('exit', () => {
          try {
            webSocketService.close();
          } catch { /* 忽略关闭异常 */ }
          try {
            terminalService.destroyAll();
          } catch { /* 忽略关闭异常 */ }
        });

        // ========== Windows 平台特殊处理 ==========
        // Windows 上使用 readline 处理 Ctrl+C 事件
        // 注意：仅在 stdin 是 TTY 时添加 readline 处理
        // 否则在非交互模式下会立即触发 close 事件
        if (process.platform === 'win32' && process.stdin.isTTY) {
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          rl.on('close', () => {
            shutdown();
          });
        }

resolve();
      });
    });
  }

  getApp(): Express {
    return this.app;
  }
}
