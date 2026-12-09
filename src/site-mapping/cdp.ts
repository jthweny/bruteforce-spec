export type CdpEvent = { method: string; params: unknown; sessionId?: string };

/** Ends one pending command with its result, or with the reason it failed. */
type Settle = (result: unknown, failure?: string) => void;

/**
 * A Chrome DevTools Protocol client over one WebSocket: commands, their replies and events.
 * The connect URL carries the provider key, so no error raised here quotes it.
 */
export class Cdp {
  private nextId = 0;
  private waiting = new Map<number, Settle>();
  private listeners = new Set<(event: CdpEvent) => void>();

  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", event => this.receive(String(event.data)));
    socket.addEventListener("close", () => this.failAll("The remote browser closed the connection."));
  }

  static connect(url: string, timeoutMs = 20_000): Promise<Cdp> {
    const { promise, resolve, reject } = Promise.withResolvers<Cdp>();
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("The remote browser did not accept the connection in time."));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(new Cdp(socket));
    }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to the remote browser."));
    }, { once: true });
    return promise;
  }

  /** Sends one command, to a page when `sessionId` is given, and resolves with its `result`. */
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 20_000): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The remote browser connection is closed."));
    }
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const id = ++this.nextId;
    const settle: Settle = (result, failure) => {
      this.waiting.delete(id);
      clearTimeout(timer);
      if (failure === undefined) resolve(result);
      else reject(new Error(failure));
    };
    const timer = setTimeout(() => settle(undefined, `The remote browser did not answer ${method} in time.`), timeoutMs);
    this.waiting.set(id, settle);
    try {
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    } catch {
      settle(undefined, "The remote browser connection is closed.");
    }
    return promise;
  }

  /** Calls `listener` for every event until the returned function is called. */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close(): void {
    this.failAll("The remote browser connection was closed.");
    this.socket.close();
  }

  private receive(text: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown; result?: unknown; error?: { message?: unknown } };
    try { message = JSON.parse(text); }
    catch { return; }
    if (typeof message.id === "number") {
      const settle = this.waiting.get(message.id);
      if (!settle) return;
      if (message.error) settle(undefined, `The remote browser refused a command: ${String(message.error.message ?? "unknown error").slice(0, 200)}`);
      else settle(message.result);
    } else if (typeof message.method === "string") {
      const event: CdpEvent = { method: message.method, params: message.params, ...(typeof message.sessionId === "string" ? { sessionId: message.sessionId } : {}) };
      for (const listener of this.listeners) listener(event);
    }
  }

  private failAll(reason: string): void {
    for (const settle of [...this.waiting.values()]) settle(undefined, reason);
  }
}
