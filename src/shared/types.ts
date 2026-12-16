/** Messages the browser sends to the terminal server. */
export type ClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }

/** Control messages the server sends to the browser as JSON text frames. */
export type ServerMessage =
  | { type: 'ready'; expiresAt: number }
  | { type: 'exit'; code: number; workspaceError?: string }
  | { type: 'ended'; message: string }
  | { type: 'error'; message: string }
