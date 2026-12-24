/** A T3 client's preview stream or an OpenCode dev server's socket: Bun's ServerWebSocket, or a Worker's WebSocket. */
export interface ViewerSocket {
  send(data: string | Uint8Array): unknown;
  sendText?(data: string): unknown;
  close(code?: number, reason?: string): void;
}

/** One relayed stream. The runtime's socket reports to it. */
export interface Viewer {
  opened(socket: ViewerSocket): void;
  received(data: string | ArrayBuffer | Uint8Array): void;
  closed(): void;
}

/**
 * Accepts a stream's WebSocket upgrade for `viewer`. Returns the response to send, undefined when the runtime answers
 * the upgrade itself (Bun), or null when the request is not an upgrade.
 */
export type RelayUpgrade = (request: Request, viewer: Viewer) => Response | undefined | null;
