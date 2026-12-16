import { isIP } from 'node:net'

export type ListenHost = {
  hostname: string
  loopbackOnly: boolean
}

/** True for loopback names and addresses such as localhost, 127.0.0.1 and ::1. */
export function isLoopbackHost(host: string): boolean {
  let value = host.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value === 'localhost') return true
  if (value.startsWith('::ffff:')) value = value.slice(7)
  const family = isIP(value)
  if (family === 4) return value.startsWith('127.')
  return family === 6 && (value === '::1' || value === '0:0:0:0:0:0:0:1')
}

/**
 * Picks the listen address. Open local development is restricted to loopback
 * unless TERMINAL_HOST is set as an explicit override. A server that requires
 * sign-in keeps the existing all-interfaces default.
 */
export function resolveListenHost(
  env: Record<string, string | undefined>,
  localOpen: boolean,
): ListenHost {
  const configured = env.TERMINAL_HOST?.trim()
  if (configured) {
    return { hostname: configured, loopbackOnly: isLoopbackHost(configured) }
  }
  if (localOpen) {
    return { hostname: '127.0.0.1', loopbackOnly: true }
  }
  return { hostname: '0.0.0.0', loopbackOnly: false }
}
