/** What is kept about one finished request: no headers, no bodies, no query string. */
export interface RequestRecord {
  at: string;
  method: string;
  path: string;
  /** The status sent to the client; 499 when the client went away first. */
  status: number;
  ms: number;
}

export interface StatsSnapshot {
  /** Requests under /v1 since the gateway started. */
  total: number;
  ok: number;
  clientErrors: number;
  failed: number;
  aborted: number;
  recent: RequestRecord[];
}

const RECENT_LIMIT = 50;

type Class = 'ok' | 'clientErrors' | 'failed' | 'aborted';

/** 499 is the usual marker for "the client closed the connection before the answer". */
function classOf(status: number): Class {
  if (status === 499) return 'aborted';
  if (status < 400) return 'ok';
  if (status < 500) return 'clientErrors';
  return 'failed';
}

/** Counts requests and remembers the latest ones, for the status page and `hfut-ai4s status`. */
export class RequestStats {
  private readonly recent: RequestRecord[] = [];
  private readonly byClass: Record<Class, number> = { ok: 0, clientErrors: 0, failed: 0, aborted: 0 };

  record(method: string, path: string, status: number, ms: number, at = new Date()): void {
    this.recent.push({ at: at.toISOString(), method, path, status, ms });
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
    this.byClass[classOf(status)] += 1;
  }

  snapshot(): StatsSnapshot {
    const { ok, clientErrors, failed, aborted } = this.byClass;
    return {
      total: ok + clientErrors + failed + aborted,
      ok,
      clientErrors,
      failed,
      aborted,
      recent: this.recent.map((entry) => ({ ...entry })),
    };
  }
}
