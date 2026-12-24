import fs from 'node:fs';

/**
 * Append-only log for a gateway that runs without a console window. Never
 * throws: losing a log line must not fail a request. Keeps one rotated file.
 */
export class FileLog {
  private readonly file: string;
  private readonly maxBytes: number;
  private size: number;

  constructor(file: string, maxBytes = 1024 * 1024) {
    this.file = file;
    this.maxBytes = Math.max(4096, maxBytes);
    try {
      this.size = fs.statSync(file).size;
    } catch {
      this.size = 0;
    }
  }

  write(line: string): void {
    const chunk = line.endsWith('\n') ? line : `${line}\n`;
    const bytes = Buffer.byteLength(chunk);
    try {
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        fs.renameSync(this.file, `${this.file}.1`);
        this.size = 0;
      }
      fs.appendFileSync(this.file, chunk);
      this.size += bytes;
    } catch {
      // A full disk or a locked file is not worth failing a request over.
    }
  }
}
