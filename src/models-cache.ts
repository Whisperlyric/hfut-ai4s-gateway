import fs from 'node:fs';
import path from 'node:path';

/** The models the platform offered when this was written; served when it cannot be asked. */
export const KNOWN_MODELS = ['Qwen3.8-Flash', 'DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash'];

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The model ids in a stored or upstream model list, or null when this is not one. */
function modelIds(value: unknown): string[] | null {
  const parsed = typeof value === 'string' || Buffer.isBuffer(value) ? parse(value.toString()) : value;
  const data = (parsed as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const ids: string[] = [];
  for (const entry of data) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return null;
    ids.push(id);
  }
  return ids;
}

export function isModelList(value: unknown): boolean {
  return modelIds(value) !== null;
}

/**
 * The last model list the platform answered with, kept in the data directory so that it
 * survives a restart. `get` falls back to a built-in list, so that a client always has
 * models to show, even before the first successful request.
 */
export class ModelsCache {
  private readonly file: string;
  private body: Buffer | null = null;
  private loaded = false;

  constructor(file: string) {
    this.file = file;
  }

  get(): Buffer {
    if (!this.loaded) {
      this.loaded = true;
      try {
        const stored = parse(fs.readFileSync(this.file, 'utf8')) as { body?: unknown } | null;
        if (isModelList(stored?.body)) this.body = Buffer.from(JSON.stringify(stored?.body), 'utf8');
      } catch {
        // No usable cache yet; the built-in list will do.
      }
    }
    return this.body ?? listBody(KNOWN_MODELS);
  }

  set(body: Buffer): void {
    const parsed = parse(body.toString('utf8'));
    if (!isModelList(parsed)) return;
    this.body = body;
    this.loaded = true;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), body: parsed }), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      // A cache that cannot be written is served from memory all the same.
    }
  }
}

function listBody(ids: string[]): Buffer {
  const data = ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'hfut-ai4s-gateway' }));
  return Buffer.from(JSON.stringify({ object: 'list', data }), 'utf8');
}
