export const NAME_MAX_LENGTH = 20

const FALLBACK_NAME = '新会话'

export function buildPrefixName(input?: string | null): string {
  const text = (input || '').replace(/\s+/g, ' ').trim()
  if (!text) return FALLBACK_NAME
  return text.slice(0, NAME_MAX_LENGTH)
}
