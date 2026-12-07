/**
 * Session 模块
 * 
 * 职责：
 * - 会话 CRUD
 * - 会话切换
 */

export { SessionService, sessionService } from './session.service.js';
export { buildPrefixName, NAME_MAX_LENGTH } from './session-name.service.js';