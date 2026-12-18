/** Shared timing limits for sessions, E2B sandboxes and graceful shutdown. */

/** Advertised session lifetime. */
export const SESSION_TTL_MS = 15 * 60 * 1000
/** Maximum time a browser start may take before it is cancelled. */
export const START_TIMEOUT_MS = 60 * 1000
/** Extra sandbox lifetime at create so a slow restore cannot expire before ready. */
export const E2B_STARTUP_HEADROOM_MS = START_TIMEOUT_MS
/** Lifetime of the short-lived E2B startup probe that checks the template. */
export const E2B_TEMPLATE_CHECK_TIMEOUT_MS = 60 * 1000
/** Bound for one E2B PTY kill or sandbox kill request. */
export const E2B_CONTROL_TIMEOUT_MS = 15 * 1000
/** Maximum time to copy a managed /root snapshot on stop. */
export const E2B_STOP_SAVE_TIMEOUT_MS = 30 * 1000
/** Margin for sweep delay, clock skew and timeout extension latency. */
export const E2B_STOP_HEADROOM_SLACK_MS = 15 * 1000
/**
 * Extra sandbox lifetime after setup for sweep delay, PTY stop and final save.
 * The sandbox must outlive the advertised session expiry long enough to save.
 */
export const E2B_STOP_HEADROOM_MS =
  E2B_CONTROL_TIMEOUT_MS + E2B_STOP_SAVE_TIMEOUT_MS + E2B_STOP_HEADROOM_SLACK_MS
/** Enough time for two control calls, one slow save and a small margin. */
export const SHUTDOWN_TIMEOUT_MS =
  E2B_CONTROL_TIMEOUT_MS * 2 + E2B_STOP_SAVE_TIMEOUT_MS + 10 * 1000
