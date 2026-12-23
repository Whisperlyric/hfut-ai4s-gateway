import fs from 'node:fs';
import path from 'node:path';

export interface CookieStatus {
  hasCookie: boolean;
  ageMs: number | null;
  updatedAt: string | null;
}

export class CookieStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private ensureDir(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  getHeader(): string | null {
    try {
      const value = fs.readFileSync(this.file, 'utf8').trim();
      if (!value || /[\r\n]/.test(value)) return null;
      if (!value.includes('=')) return null;
      return value;
    } catch {
      return null;
    }
  }

  setHeader(cookieHeader: string): void {
    let value = cookieHeader.trim();
    if (value.toLowerCase().startsWith('cookie:')) value = value.slice(7).trim();
    value = value.replace(/[\r\n]+/g, '');
    if (!value || !value.includes('=')) {
      throw new Error('Cookie header must contain at least one name=value pair');
    }
    this.ensureDir();
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, value, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // Windows does not implement POSIX modes.
    }
  }

  clear(): void {
    try {
      fs.unlinkSync(this.file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }
  }

  status(): CookieStatus {
    try {
      const stat = fs.statSync(this.file);
      const hasCookie = Boolean(this.getHeader());
      return {
        hasCookie,
        ageMs: hasCookie ? Date.now() - stat.mtimeMs : null,
        updatedAt: hasCookie ? stat.mtime.toISOString() : null,
      };
    } catch {
      return { hasCookie: false, ageMs: null, updatedAt: null };
    }
  }
}
