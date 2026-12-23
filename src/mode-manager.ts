import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { GatewayConfig, Mode } from './config.ts';

export type EffectiveMode = 'direct' | 'webvpn';

export interface ModeStatus {
  mode: Mode;
  effectiveMode: EffectiveMode | null;
  directReachable: boolean | null;
  lastProbeAt: string | null;
}

export class ModeManager {
  private readonly config: GatewayConfig;
  private mode: Mode;
  private directReachable: boolean | null = null;
  private lastProbeAt = 0;
  private probePromise: Promise<boolean> | null = null;
  private readonly cacheMs = 30_000;

  constructor(config: GatewayConfig) {
    this.config = config;
    this.mode = config.mode;
  }

  getMode(): Mode {
    return this.mode;
  }

  setMode(mode: Mode): void {
    this.mode = mode;
    if (mode !== 'auto') {
      this.directReachable = mode === 'direct';
      this.lastProbeAt = Date.now();
    } else {
      this.directReachable = null;
      this.lastProbeAt = 0;
    }
    try {
      fs.mkdirSync(path.dirname(this.config.stateFile), { recursive: true });
      fs.writeFileSync(
        this.config.stateFile,
        JSON.stringify({ mode }, null, 2) + '\n',
        'utf8',
      );
    } catch {
      // Runtime mode still works even if persistence fails.
    }
  }

  async effectiveMode(): Promise<EffectiveMode> {
    if (this.mode === 'direct' || this.mode === 'webvpn') return this.mode;
    const reachable = await this.isDirectReachable();
    return reachable ? 'direct' : 'webvpn';
  }

  private async isDirectReachable(): Promise<boolean> {
    if (this.directReachable !== null && Date.now() - this.lastProbeAt < this.cacheMs) {
      return this.directReachable;
    }
    if (this.probePromise) return this.probePromise;
    this.probePromise = this.probeDirect()
      .then((result) => {
        this.directReachable = result;
        this.lastProbeAt = Date.now();
        return result;
      })
      .finally(() => {
        this.probePromise = null;
      });
    return this.probePromise;
  }

  private probeDirect(): Promise<boolean> {
    return new Promise((resolve) => {
      let url: URL;
      try {
        url = new URL(this.config.directBase);
      } catch {
        resolve(false);
        return;
      }
      const host = url.hostname;
      const port = url.port
        ? Number.parseInt(url.port, 10)
        : url.protocol === 'https:'
          ? 443
          : 80;
      const socket = net.connect({ host, port });
      let settled = false;
      const finish = (result: boolean): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(this.config.directProbeTimeoutMs, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  }

  invalidateProbe(): void {
    this.directReachable = null;
    this.lastProbeAt = 0;
  }

  async status(): Promise<ModeStatus> {
    let effectiveMode: EffectiveMode | null = null;
    if (this.mode === 'direct' || this.mode === 'webvpn') {
      effectiveMode = this.mode;
    } else {
      effectiveMode = await this.effectiveMode();
    }
    return {
      mode: this.mode,
      effectiveMode,
      directReachable: this.directReachable,
      lastProbeAt: this.lastProbeAt ? new Date(this.lastProbeAt).toISOString() : null,
    };
  }
}
