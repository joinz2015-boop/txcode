import { configRepository, ProviderRow, ModelRow, ProxyRow, DingTalkRow } from '../../repository/config.repository.js';
import type { Provider, ProviderInput } from '../../entity/provider.entity.js';
import type { Model, ModelInput } from '../../entity/model.entity.js';
import type { ProxyConfig, Host, HostInput } from '../../entity/config.entity.js';
import type { HostRow } from '../../entity/config.entity.js';
import { v4 as uuidv4 } from 'uuid';

const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export class ConfigService {
  private repo = configRepository;

  getProviders(): Provider[] {
    return this.repo.listProviders().map(this.rowToProvider);
  }

  getProvider(id: string): Provider | undefined {
    const row = this.repo.getProvider(id);
    return row ? this.rowToProvider(row) : undefined;
  }

  getDefaultProvider(): Provider | undefined {
    const row = this.repo.getDefaultProvider();
    return row ? this.rowToProvider(row) : undefined;
  }

  addProvider(provider: ProviderInput): string {
    return this.repo.insertProvider({
      id: provider.id,
      name: provider.name,
      apiKey: provider.apiKey,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      isDefault: provider.isDefault,
    });
  }

  updateProvider(id: string, data: Partial<Provider>): void {
    this.repo.updateProvider(id, {
      name: data.name,
      apiKey: data.apiKey,
      baseUrl: data.baseUrl,
      enabled: data.enabled,
      isDefault: data.isDefault,
    });
  }

  deleteProvider(id: string): void {
    this.repo.deleteProvider(id);
  }

  setDefaultProvider(id: string): void {
    this.repo.setDefaultProvider(id);
  }

  getModels(providerId: string): Model[] {
    return this.repo.listModels(providerId).map(this.rowToModel);
  }

  getAllModels(): Model[] {
    return this.repo.allModels().map(this.rowToModel);
  }

  addModel(model: ModelInput): string {
    return this.repo.insertModel({
      id: model.id,
      providerId: model.providerId,
      name: model.name,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      supportsVision: model.supportsVision,
      supportsTools: model.supportsTools,
      enabled: model.enabled,
    });
  }

  updateModel(id: string, data: Partial<Model>): void {
    this.repo.updateModel(id, {
      name: data.name,
      enabled: data.enabled,
    });
  }

  deleteModel(id: string): void {
    this.repo.deleteModel(id);
  }

  get<T = string>(key: string): T | undefined {
    const value = this.repo.getConfig(key);
    if (!value) return undefined;
    try { return JSON.parse(value) as T; } catch { return value as unknown as T; }
  }

  set(key: string, value: unknown): void {
    const strValue = typeof value === 'string' ? value : JSON.stringify(value);
    this.repo.setConfig(key, strValue);
  }

  /** 上下文大小，读取不到默认 150000 */
  getMaxContextTokens(): number {
    const v = this.get<number>('ai.context.maxTokens');
    return typeof v === 'number' && v > 0 ? v : 150000;
  }

  /** 循环次数，读取不到默认 1000 */
  getMaxIterations(): number {
    const v = this.get<number>('ai.maxIterations');
    return typeof v === 'number' && v > 0 ? v : 1000;
  }

  /** 日志开关，读取不到默认 false（关） */
  isLogEnabled(): boolean {
    const v = this.get<boolean>('log.enabled');
    return v === true;
  }

  /** 思考强度，读取不到或非法时默认 max */
  getReasoningEffort(): string {
    const v = this.get<string>('ai.reasoningEffort');
    return typeof v === 'string' && REASONING_EFFORTS.includes(v) ? v : 'max';
  }

  /** 做梦开关，读取不到默认 true（开） */
  isDreamEnabled(): boolean {
    const v = this.get<boolean>('ai.dream.enabled');
    return typeof v === 'boolean' ? v : true;
  }

  /** 会话命名方式，读取不到或非法时默认 ai（模型命名） */
  getSessionNameMode(): 'ai' | 'prefix' {
    const v = this.get<string>('ai.sessionName.mode');
    return v === 'prefix' ? 'prefix' : 'ai';
  }



  getModelProvider(modelName: string): Provider | undefined {
    const row = this.repo.getModelProvider(modelName);
    return row ? this.rowToProvider(row) : undefined;
  }

  getDefaultModel(): string {
    const existing = this.get<string>('defaultModel');
    if (existing) return existing;
    const models = this.getAllModels();
    if (models.length === 0) throw new Error('无可用模型，请先配置模型');
    const randomModel = models[Math.floor(Math.random() * models.length)];
    this.set('defaultModel', randomModel.name);
    return randomModel.name;
  }

  initDefaultModel(): void {
    const existing = this.get<string>('defaultModel');
    if (existing) return;
    const models = this.getAllModels();
    if (models.length === 0) {
      console.warn('[ConfigService] No models available, skipping default model initialization');
      return;
    }
    const randomModel = models[Math.floor(Math.random() * models.length)];
    this.set('defaultModel', randomModel.name);
    console.log(`[ConfigService] Default model initialized: ${randomModel.name}`);
  }

  getDingdingConfig(): { enabled: boolean; clientId: string; clientSecret: string; botName: string } {
    const row = this.repo.getDingTalkConfig();
    if (!row) return { enabled: false, clientId: '', clientSecret: '', botName: '' };
    return { enabled: Boolean(row.enabled), clientId: row.client_id || '', clientSecret: row.client_secret || '', botName: row.bot_name || '' };
  }

  getProxyConfig(): ProxyConfig | null {
    const row = this.repo.getProxyConfig();
    if (!row) return null;
    return { enabled: Boolean(row.enabled), type: row.type as 'http' | 'socks5', host: row.host || '', port: row.port || 1080 };
  }

  updateProxyConfig(data: Partial<ProxyConfig>): void {
    this.repo.updateProxyConfig({
      enabled: data.enabled,
      type: data.type,
      host: data.host,
      port: data.port,
    });
  }

  updateDingdingConfig(data: { enabled?: boolean; clientId?: string; clientSecret?: string; botName?: string }): void {
    this.repo.updateDingTalkConfig({
      enabled: data.enabled,
      clientId: data.clientId,
      clientSecret: data.clientSecret,
      botName: data.botName,
    });
  }

  /** 主机列表（本地主机行的端口取真实后端端口，避免 41000/41001 错位） */
  getHosts(): Host[] {
    const backendPort = Number(process.env.TXCODE_BACKEND_PORT || 0);
    return this.repo.listHosts().map(row => {
      const host = this.rowToHost(row);
      if (host.isLocal && backendPort > 0) host.port = backendPort;
      return host;
    });
  }

  getHost(id: string): Host | undefined {
    const row = this.repo.getHost(id);
    return row ? this.rowToHost(row) : undefined;
  }

  getActiveHost(): Host | undefined {
    const row = this.repo.getActiveHost();
    return row ? this.rowToHost(row) : undefined;
  }

  createHost(data: HostInput): Host {
    const id = this.repo.insertHost({ name: data.name, ip: data.ip, port: data.port });
    const row = this.repo.getHost(id);
    return this.rowToHost(row!);
  }

  updateHost(id: string, data: Partial<HostInput>): void {
    this.repo.updateHost(id, { name: data.name, ip: data.ip, port: data.port });
  }

  deleteHost(id: string): void {
    const host = this.repo.getHost(id);
    if (!host) throw new Error('主机不存在');
    if (host.is_local === 1) throw new Error('不可删除本地主机');
    if (host.is_active === 1) throw new Error('不可删除当前激活的主机');
    this.repo.deleteHost(id);
  }

  switchHost(id: string): Host {
    const row = this.repo.switchHost(id);
    if (!row) throw new Error('主机不存在');
    return this.rowToHost(row);
  }

  /** 启动重置：活动主机固定为本地行（重启后主机状态确定性为本地）。 */
  resetActiveHostToLocal(): Host | undefined {
    const local = this.repo.listHosts().find(h => h.is_local === 1);
    if (!local) return undefined;
    const row = this.repo.switchHost(local.id);
    return row ? this.rowToHost(row) : undefined;
  }

  async testHost(ip: string, port: number): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`http://${ip}:${port}/api/sys_config/get_config?key=test`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      return res.ok;
    } catch {
      return false;
    }
  }

  private rowToHost(row: HostRow): Host {
    return {
      id: row.id,
      name: row.name,
      ip: row.ip,
      port: row.port,
      isLocal: row.is_local === 1,
      isActive: row.is_active === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToProvider(row: ProviderRow): Provider {
    return { id: row.id, name: row.name, apiKey: row.api_key, baseUrl: row.base_url, enabled: Boolean(row.enabled), isDefault: Boolean(row.is_default) };
  }

  private rowToModel(row: ModelRow): Model {
    return {
      id: row.id, providerId: row.provider_id, name: row.name,
      contextWindow: row.context_window || 4096, maxOutputTokens: row.max_output_tokens || 4096,
      supportsVision: Boolean(row.supports_vision), supportsTools: row.supports_tools !== 0, enabled: Boolean(row.enabled),
    };
  }
}

export const configService = new ConfigService();
