import { GatewayHttpError } from './errors.ts';

/** Anything that signs the user in to the WebVPN and stores the resulting ticket. */
export interface LoginDriver {
  login(): Promise<void>;
}

export interface LoginStatus {
  pending: boolean;
  lastError: string | null;
  /** Milliseconds left before another login attempt is allowed. */
  cooldownMs: number;
}

/**
 * Gates a login driver behind single-flight and a cooldown, so concurrent
 * requests share one login window and a failed login is not retried for every
 * request waiting in the queue.
 */
export class LoginCoordinator {
  private readonly driver: LoginDriver;
  private readonly cooldownMs: number;
  private readonly log: (message: string) => void;
  private pending: Promise<void> | null = null;
  private lastError: string | null = null;
  private failedAt = 0;

  constructor(
    driver: LoginDriver,
    options: { cooldownMs: number; log: (message: string) => void },
  ) {
    this.driver = driver;
    this.cooldownMs = Math.max(0, options.cooldownMs);
    this.log = options.log;
  }

  status(): LoginStatus {
    return {
      pending: this.pending !== null,
      lastError: this.lastError,
      cooldownMs: this.cooldownRemainingMs(),
    };
  }

  /** `force` skips the cooldown, for a login the user asked for explicitly. */
  login(options: { force?: boolean } = {}): Promise<void> {
    if (this.pending) return this.pending;
    const remaining = this.cooldownRemainingMs();
    if (!options.force && remaining > 0) {
      return Promise.reject(
        new GatewayHttpError(
          503,
          `WebVPN login is on cooldown for ${Math.ceil(remaining / 1000)}s; the last attempt failed: ${this.lastError}`,
          'webvpn_login_error',
        ),
      );
    }
    this.pending = this.attempt().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async attempt(): Promise<void> {
    try {
      await this.driver.login();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.failedAt = Date.now();
      this.log(`WebVPN login failed: ${this.lastError}`);
      throw new GatewayHttpError(
        503,
        `WebVPN login failed: ${this.lastError}`,
        'webvpn_login_error',
      );
    }
    this.lastError = null;
    this.failedAt = 0;
  }

  private cooldownRemainingMs(): number {
    return this.failedAt === 0 ? 0 : Math.max(0, this.failedAt + this.cooldownMs - Date.now());
  }
}
