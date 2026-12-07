import { setItem, removeItem } from '@/utils/storage'
import { onBackendReady } from '@/utils/ipc'

const ACTIVE_HOST_KEY = 'host:active'
const HOST_READY_TIMEOUT = 3000
const DEFAULT_BACKEND_PORT = 41000

let baseURL = `http://localhost:${DEFAULT_BACKEND_PORT}`
let localBaseURL = `http://localhost:${DEFAULT_BACKEND_PORT}`
let activeHost = null

let hostReadySettled = false
let resolveHostReady = null
const hostReadyPromise = new Promise((resolve) => { resolveHostReady = resolve })

function markHostReady() {
  if (hostReadySettled) return
  hostReadySettled = true
  if (resolveHostReady) resolveHostReady()
}

export function awaitHostReady() {
  if (hostReadySettled) return Promise.resolve()
  return Promise.race([
    hostReadyPromise,
    new Promise((resolve) => {
      setTimeout(() => {
        if (!hostReadySettled) {
          console.warn('[api] 等待活动主机就绪超时，按当前地址继续:', getBaseURL())
        }
        resolve()
      }, HOST_READY_TIMEOUT)
    })
  ])
}

export function setBaseURL(port) {
  baseURL = `http://localhost:${port}`
  setActiveHost(null)
  markHostReady()
}

export function setLocalBaseURL(port) {
  localBaseURL = `http://localhost:${port}`
}

export function setActiveHost(host) {
  if (host && host.ip && host.port) {
    activeHost = {
      ip: host.ip,
      port: Number(host.port),
      name: host.name || '',
      isLocal: !!host.isLocal,
    }
    setItem(ACTIVE_HOST_KEY, activeHost)
  } else {
    activeHost = null
    removeItem(ACTIVE_HOST_KEY)
  }
}

export function getActiveHost() {
  return activeHost
}

export function getHostBaseURL() {
  return activeHost ? `http://${activeHost.ip}:${activeHost.port}` : localBaseURL
}

export function setBaseURLByHost(host) {
  if (host && host.ip && host.port) {
    baseURL = `http://${host.ip}:${host.port}`
    setActiveHost(host)
    markHostReady()
  }
}

export function getBaseURL() {
  return baseURL
}

export function getLocalBaseURL() {
  return localBaseURL
}

// 重启固定恢复本地主机：清除上次远端主机残留，不再用 localStorage 恢复首屏地址
// （运行中切主机的真实状态以本地后端 hosts.is_active 为准，由 DesktopLayout.initBase 同步）
removeItem(ACTIVE_HOST_KEY)

if (typeof window !== 'undefined' && window.electronAPI) {
  // Electron：主进程探测到本地后端 listen 后推送真实端口 → 记录本地地址并放开首屏请求
  onBackendReady((port) => {
    if (port) {
      setLocalBaseURL(Number(port))
      setBaseURL(Number(port))
    }
    markHostReady()
  })
} else if (typeof window !== 'undefined') {
  // 非 Electron（浏览器直连本地后端/开发代理）无需等待 backend-ready，避免首屏请求等待超时
  markHostReady()
}

async function hostRequest(method, path, data = null) {
  const url = `${localBaseURL}/api${path}`
  const options = {
    method,
    headers: { 'Content-Type': 'application/json' }
  }
  if (data && method !== 'GET') {
    options.body = JSON.stringify(data)
  }
  if (data && method === 'GET') {
    const params = new URLSearchParams(data).toString()
    const res = await fetch(`${url}?${params}`, options)
    const json = await res.json()
    if (json.success === false) throw new Error(json.error || json.message || '请求失败')
    return json
  }
  const res = await fetch(url, options)
  const json = await res.json()
  if (json.success === false) throw new Error(json.error || json.message || '请求失败')
  return json
}

async function request(method, path, data = null) {
  await awaitHostReady()
  const url = `${getBaseURL()}/api${path}`
  const options = {
    method,
    headers: { 'Content-Type': 'application/json' }
  }
  if (data && method !== 'GET') {
    options.body = JSON.stringify(data)
  }
  if (data && method === 'GET') {
    const params = new URLSearchParams(data).toString()
    const res = await fetch(`${url}?${params}`, options)
    const json = await res.json()
    if (json.success === false) throw new Error(json.error || json.message || '请求失败')
    return json
  }
  const res = await fetch(url, options)
  const json = await res.json()
  if (json.success === false) throw new Error(json.error || json.message || '请求失败')
  return json
}

// ========== App Info API ==========
export function getAppInfo() {
  return request('GET', '/system/app_info')
}

export function checkVersion() {
  return request('GET', '/system/version_check')
}

// ========== Plan-Code API ==========
export function listPlanSessions() {
  return request('GET', '/plan-code/list')
}

export function createPlanSession(sessionName, parentPlanPath) {
  return request('POST', '/plan-code/create', { sessionName, parentPlanPath })
}

export function renamePlanSession(folderName, sessionName) {
  return request('POST', '/plan-code/update', { folderName, sessionName })
}

export function deletePlanSession(folderName) {
  return request('POST', '/plan-code/delete', { folderName })
}

export function getPlanSessionDetail(folderName) {
  return request('GET', '/plan-code/detail', { folderName })
}

export function saveMeta(folderName, meta) {
  return request('POST', '/plan-code/save-meta', { folderName, meta })
}

export function readPlan(folderName) {
  return request('GET', '/plan-code/read-plan', { folderName })
}

export function savePlan(folderName, content) {
  return request('POST', '/plan-code/save-plan', { folderName, content })
}

// ========== Session API ==========
export function listSessions(limit, offset) {
  return request('GET', '/session/list_session', { limit: limit || 20, offset: offset || 0 })
}

export function getSession(id) {
  return request('GET', '/session/detail_session', { id })
}

export function createSession(title, projectPath) {
  return request('POST', '/session/create_session', { title, projectPath })
}

export function updateSession(id, data) {
  return request('POST', '/session/update_session', { id, ...data })
}

export function deleteSession(id) {
  return request('POST', '/session/delete_session', { id })
}

// ========== Chat API ==========
export function getMessages(sessionId) {
  return request('GET', '/chat/history_chat', { sessionId })
}

// ========== Config API ==========
export function getConfig(key) {
  return request('GET', '/sys_config/get_config', { key })
}

export function setConfig(key, value) {
  return request('POST', '/sys_config/set_config', { key, value })
}

// ========== Proxy Config API ==========
export function getProxyConfig() {
  return request('GET', '/sys_config/proxy_config')
}

export function updateProxyConfig(data) {
  return request('POST', '/sys_config/proxy_config', data)
}

// ========== Provider API ==========
export function listProviders() {
  return request('GET', '/sys_config/list_providers_config')
}

export function getProvider(id) {
  return request('GET', '/sys_config/detail_provider_config', { id })
}

export function createProvider(data) {
  return request('POST', '/sys_config/create_provider_config', data)
}

export function updateProvider(id, data) {
  return request('POST', '/sys_config/update_provider_config', { id, ...data })
}

export function deleteProvider(id) {
  return request('POST', '/sys_config/delete_provider_config', { id })
}

export function setDefaultProvider(id) {
  return request('POST', '/sys_config/set_default_provider_config', { id })
}

// ========== Models API ==========
export function getModels() {
  return request('GET', '/sys_config/list_models_config')
}

export function getModelsByProvider(providerId) {
  return request('GET', '/sys_config/list_models_config', { providerId })
}

export function createModel(data) {
  return request('POST', '/sys_config/create_model_config', data)
}

export function updateModel(id, data) {
  return request('POST', '/sys_config/update_model_config', { id, ...data })
}

export function deleteModel(id) {
  return request('POST', '/sys_config/delete_model_config', { id })
}

// ========== Config Export/Import ==========
export async function exportConfig() {
  await awaitHostReady()
  const url = `${getBaseURL()}/api/sys_config/export_config`
  return fetch(url).then(res => {
    if (!res.ok) throw new Error('导出失败')
    return res.blob()
  })
}

export function importConfig(content) {
  return request('POST', '/sys_config/import_config', { content })
}

// ========== Songbing AI ==========
export function getSongbingConfig() {
  return request('GET', '/songbing/config_songbing')
}

export function startSongbingAuth(platformUrl) {
  return request('POST', '/songbing/auth_start_songbing', { platformUrl })
}

export function verifySongbingAuth(key) {
  return request('POST', '/songbing/auth_verify_songbing', { key })
}

export function cancelSongbingAuth() {
  return request('POST', '/songbing/auth_cancel_songbing')
}

export function syncSongbingModels() {
  return request('POST', '/songbing/sync_models_songbing')
}

// ========== Image Upload ==========
export async function uploadChatImage(file) {
  await awaitHostReady()
  const formData = new FormData()
  formData.append('file', file)
  return fetch(`${getBaseURL()}/api/chat/upload_image_chat`, {
    method: 'POST',
    body: formData
  }).then(res => res.json())
}

// ========== Skill API ==========
export function getSkills() {
  return request('GET', '/skill/list_skill')
}

export function getLocalSkills(projectPath) {
  const query = projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : ''
  return request('GET', `/skill/local_skill${query}`)
}

export function getSkillCategories() {
  return request('GET', '/skill/categories')
}

export function getPublishedSkills(params = {}) {
  const { page = 1, pageSize = 20, keyword, categoryId } = params
  let query = `page=${page}&page_size=${pageSize}`
  if (keyword) query += `&keyword=${encodeURIComponent(keyword)}`
  if (categoryId) query += `&category_id=${categoryId}`
  return request('GET', `/skill/published?${query}`)
}

export function getSkillContent(name) {
  return request('GET', `/skill/detail_skill?name=${encodeURIComponent(name)}`)
}

export function installSkillApi(skillId, skillName) {
  return request('POST', '/skill/install', { skillId, skillName })
}

export function uninstallSkillApi(skillName) {
  return request('POST', '/skill/uninstall', { skillName })
}

// ========== Custom Action API ==========
export function listCustomActions(actionType) {
  return request('GET', '/custom_action/list_custom_action', { type: actionType || 'code' })
}

// ========== Git API ==========
export function gitIsRepo() {
  return request('GET', '/git/is_repo_git')
}

export function gitStatus() {
  return request('GET', '/git/status_git')
}

export function gitDiff(filePath, isNew) {
  let url = `/git/diff_git?file=${encodeURIComponent(filePath)}`
  if (isNew) url += '&isNew=true'
  return request('GET', url)
}

export function gitDiffFull(filePath, opts = {}) {
  const { staged, path } = opts
  let url = `/git/diff_full_git?file=${encodeURIComponent(filePath)}`
  if (staged !== undefined) url += `&staged=${staged}`
  if (path) url += `&path=${encodeURIComponent(path)}`
  return request('GET', url)
}

export function gitRevert(filePath) {
  return request('POST', '/git/revert_git', { file: filePath })
}

export function gitRevertAll() {
  return request('POST', '/git/revert_all_git')
}

export function gitDeleteFile(filePath) {
  return request('POST', '/git/delete_file_git', { file: filePath })
}

export function gitDiscardUntracked() {
  return request('POST', '/git/discard_untracked_git')
}

// ========== Project API ==========
export function getProjects() {
  return request('GET', '/project/list_project')
}

export function getCurrentProject() {
  return request('GET', '/project/current_project')
}

export function setCurrentProject(projectId) {
  return request('POST', '/project/set_current_project', { id: projectId })
}

export function createProject(name, path, description = '') {
  return request('POST', '/project/create_project', { name, path, description })
}

export function deleteProject(id) {
  return request('POST', '/project/delete_project', { id })
}

// ========== File API ==========
export function getDrives() {
  return request('GET', '/file/drives_file')
}

export function browseFilesystem(path = '') {
  return request('GET', '/file/browse_file', { path })
}

export function getFileContent(path) {
  return request('GET', '/file/content_file', { path })
}

export function writeFile(filePath, content) {
  return request('POST', '/file/write_file', { filePath, content })
}

export function createDirectory(filePath) {
  return request('POST', '/file/mkdir_file', { filePath })
}

export function deleteFile(filePath) {
  return request('POST', '/file/delete_file', { filePath })
}

export function renameFile(oldPath, newPath) {
  return request('POST', '/file/rename_file', { oldPath, newPath })
}

export function getFileTree(path = '/') {
  return request('GET', '/file/tree_file', { path })
}

export async function exportFolder(path) {
  await awaitHostReady()
  const url = `${getBaseURL()}/api/file/export_folder?path=${encodeURIComponent(path || '')}`
  return fetch(url).then((response) => {
    if (!response.ok) {
      throw new Error('导出失败: HTTP ' + response.status)
    }
    const disposition = response.headers.get('Content-Disposition') || ''
    const match = disposition.match(/filename\*?=(?:UTF-8''([^;]+)|"([^"]+)")/)
    let filename = 'download.zip'
    if (match) {
      filename = decodeURIComponent(match[1] || match[2] || filename)
    }
    return response.blob().then((blob) => {
      const downloadUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = downloadUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(downloadUrl)
      return { success: true }
    })
  })
}

// ========== Spec API ==========
export function getSpecCategories() {
  return request('GET', '/spec/categories')
}

export function getPublishedSpecs(params = {}) {
  const { page = 1, pageSize = 20, keyword, categoryId, platformCategory } = params
  let query = `page=${page}&page_size=${pageSize}`
  if (keyword) query += `&keyword=${encodeURIComponent(keyword)}`
  if (categoryId) query += `&category_id=${categoryId}`
  if (platformCategory) query += `&platform_category=${encodeURIComponent(platformCategory)}`
  return request('GET', `/spec/published?${query}`)
}

export function getLocalSpecs(projectPath) {
  const query = projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : ''
  return request('GET', `/spec/local_spec${query}`)
}

export function getSpecContent(name) {
  return request('GET', `/spec/detail_spec?name=${encodeURIComponent(name)}`)
}

export function installSpec(specId, specName) {
  return request('POST', '/spec/install', { specId, specName })
}

export function uninstallSpec(specName) {
  return request('POST', '/spec/uninstall', { specName })
}

export function deleteLocalSpec(name) {
  return request('POST', '/spec/delete_spec', { name })
}

// ========== Host Management API (通过本地后端) ==========
export function listHosts() {
  return hostRequest('GET', '/sys_config/list_hosts')
}

export function createHost(data) {
  return hostRequest('POST', '/sys_config/create_host', data)
}

export function updateHost(id, data) {
  return hostRequest('POST', '/sys_config/update_host', { id, ...data })
}

export function deleteHost(id) {
  return hostRequest('POST', '/sys_config/delete_host', { id })
}

export function switchHost(id) {
  return hostRequest('POST', '/sys_config/switch_host', { id })
}

export function testHost(ip, port) {
  return hostRequest('GET', '/sys_config/test_host', { ip, port: String(port) })
}

// ========== System Config API (上下文/循环/日志/思考强度/做梦/会话命名，跟随活动主机) ==========
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const SESSION_NAME_MODES = ['ai', 'prefix']

export async function getSystemConfig() {
  const [ctx, iter, log, effort, dream, nameMode] = await Promise.all([
    request('GET', '/sys_config/get_config', { key: 'ai.context.maxTokens' }),
    request('GET', '/sys_config/get_config', { key: 'ai.maxIterations' }),
    request('GET', '/sys_config/get_config', { key: 'log.enabled' }),
    request('GET', '/sys_config/get_config', { key: 'ai.reasoningEffort' }),
    request('GET', '/sys_config/get_config', { key: 'ai.dream.enabled' }),
    request('GET', '/sys_config/get_config', { key: 'ai.sessionName.mode' }),
  ])
  const effortValue = effort.data?.value
  const dreamValue = dream.data?.value
  const nameModeValue = nameMode.data?.value
  return {
    contextTokens: ctx.data?.value ?? 150000,
    maxIterations: iter.data?.value ?? 1000,
    logEnabled: log.data?.value === true,
    reasoningEffort: REASONING_EFFORTS.includes(effortValue) ? effortValue : 'max',
    dreamEnabled: typeof dreamValue === 'boolean' ? dreamValue : true,
    sessionNameMode: SESSION_NAME_MODES.includes(nameModeValue) ? nameModeValue : 'ai',
  }
}

export async function saveSystemConfig(data) {
  await request('POST', '/sys_config/set_config', { key: 'ai.context.maxTokens', value: data.contextTokens })
  await request('POST', '/sys_config/set_config', { key: 'ai.maxIterations', value: data.maxIterations })
  await request('POST', '/sys_config/set_config', { key: 'log.enabled', value: data.logEnabled })
  await request('POST', '/sys_config/set_config', { key: 'ai.reasoningEffort', value: data.reasoningEffort })
  await request('POST', '/sys_config/set_config', { key: 'ai.dream.enabled', value: data.dreamEnabled })
  await request('POST', '/sys_config/set_config', { key: 'ai.sessionName.mode', value: data.sessionNameMode })
}
