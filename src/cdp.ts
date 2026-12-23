interface PendingCommand {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpClient {
  private readonly socket: any;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private closed = false;

  private constructor(socket: any) {
    this.socket = socket;
  }

  static connect(webSocketUrl: string, timeoutMs = 5000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      let socket: any;
      try {
        socket = new (globalThis as any).WebSocket(webSocketUrl);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const timer = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(new Error('CDP WebSocket connect timeout'));
      }, timeoutMs);
      socket.onopen = () => {
        clearTimeout(timer);
        const client = new CdpClient(socket);
        socket.onmessage = (event: any) => client.onMessage(event);
        socket.onerror = () => client.failAll(new Error('CDP WebSocket error'));
        socket.onclose = () => client.failAll(new Error('CDP WebSocket closed'));
        resolve(client);
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket error'));
      };
    });
  }

  private onMessage(event: any): void {
    let message: any;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(message.error.message || 'CDP error'));
    } else {
      pending.resolve(message.result);
    }
  }

  private failAll(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const command of this.pending.values()) {
      clearTimeout(command.timer);
      command.reject(error);
    }
    this.pending.clear();
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      // ignore
    }
  }
}

export async function fetchJson<T = any>(url: string, timeoutMs = 5000): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.json()) as T;
}

export async function waitForCdp(port: number, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const version = await fetchJson<{ webSocketDebuggerUrl?: string }>(
        `http://127.0.0.1:${port}/json/version`,
        1000,
      );
      if (version.webSocketDebuggerUrl) return version.webSocketDebuggerUrl;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `CDP endpoint did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
}

export async function readBrowserCookies(webSocketUrl: string): Promise<CdpCookie[]> {
  const client = await CdpClient.connect(webSocketUrl, 5000);
  try {
    try {
      const result = await client.send('Storage.getCookies', {}, 5000);
      if (Array.isArray(result?.cookies)) return result.cookies as CdpCookie[];
    } catch {
      // Some Chromium builds expose cookies only via Network.getAllCookies.
    }
    const result = await client.send('Network.getAllCookies', {}, 5000);
    return Array.isArray(result?.cookies) ? (result.cookies as CdpCookie[]) : [];
  } finally {
    client.close();
  }
}
