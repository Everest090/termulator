export {
  E2B_CONTROL_TIMEOUT_MS,
  E2B_STARTUP_HEADROOM_MS,
  E2B_STOP_HEADROOM_MS,
  E2B_STOP_HEADROOM_SLACK_MS,
  E2B_STOP_SAVE_TIMEOUT_MS,
  E2B_TEMPLATE_CHECK_TIMEOUT_MS,
  SESSION_TTL_MS,
  SHUTDOWN_TIMEOUT_MS,
  START_TIMEOUT_MS,
} from './timeouts'

export const DEFAULT_MAX_SESSIONS = 10

export function parseMaxSessions(value: string | undefined): number {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return DEFAULT_MAX_SESSIONS
  if (!/^\d+$/.test(trimmed)) {
    throw new Error('TERMINAL_MAX_SESSIONS must be a positive whole number.')
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('TERMINAL_MAX_SESSIONS must be a positive whole number.')
  }
  return parsed
}

export const MAX_SESSIONS = parseMaxSessions(process.env.TERMINAL_MAX_SESSIONS)
