import fs from 'node:fs';
import { DPoPKey, InvalidGrantError, refreshAccessToken, REQUEST_TIMEOUT_MS, USER_AGENT_API, type LoginOptions } from './auth.js';
import { writeFileAtomic } from './files.js';
import type { RawApparatus, RawApparatusDetail, StoredCredentials } from './types.js';

const API_BASE = 'https://app.mobilelinkgen.com/api/v5';

// ---------------------------------------------------------------------------
// Credentials on disk
// ---------------------------------------------------------------------------

export function readCredentials(file: string): StoredCredentials | null {
  if (!fs.existsSync(file)) {
    return null;
  }
  const c = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredCredentials>;
  if (!c.refresh_token || !c.dpop_private_key_pem) {
    return null;
  }
  return c as StoredCredentials;
}

/** Atomic (temp file plus rename), mode 600. See SPEC section 4.4. */
export function writeCredentials(file: string, creds: StoredCredentials): void {
  writeFileAtomic(file, JSON.stringify(creds, null, 2) + '\n', 0o600);
}

/**
 * Where a client finds the newest refresh token of its sign-in, and where it puts the replacement when Mobile
 * Link rotates it (SPEC section 4.2).
 */
export interface RefreshTokenStore {
  /** The stored refresh token, or null when there is none for this sign-in. Never throws. */
  read(): string | null;
  /** Replaces the stored refresh token. Throws when it cannot be written. */
  save(refreshToken: string): void;
}

/**
 * The credentials file as a token store. Every sign-in makes its own DPoP key, so the key says whether the file
 * still belongs to this client. When it does not (a new sign-in) or is gone (Disconnect), `read()` returns null and
 * `save()` does nothing: a late answer never overwrites a newer sign-in or brings back a removed one. Only the
 * refresh token changes; `created_at` stays the time of the sign-in.
 */
export function credentialsTokenStore(file: string, creds: StoredCredentials): RefreshTokenStore {
  const ours = (): StoredCredentials | null => {
    const now = readCredentials(file);
    return now?.dpop_private_key_pem === creds.dpop_private_key_pem ? now : null;
  };
  return {
    read: () => {
      try {
        return ours()?.refresh_token ?? null;
      } catch {
        return null;
      }
    },
    save: (refreshToken) => {
      const now = ours();
      if (now) {
        // Through a symlink (credentialsPath), so the rename replaces the file and not the link.
        writeCredentials(fs.realpathSync(file), { ...now, refresh_token: refreshToken });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly endpoint: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ClientOptions {
  log?: LoginOptions['log'];
  /** Refresh this many seconds before the access token actually expires. */
  refreshSkewSeconds?: number;
  /** Longest wait for one API answer. */
  requestTimeoutMs?: number;
  /** Where rotated refresh tokens are kept. Without one they live only as long as the client. */
  store?: RefreshTokenStore;
  /** Called when a rotated refresh token could not be saved. The client keeps it in memory and tries again on its next request. */
  onSaveFailed?: (err: Error) => void;
}

/**
 * Holds one access token and refreshes it only when needed. The original
 * plugin re-logged-in on every poll; Generac has publicly complained about
 * exactly that traffic, so this client is deliberately frugal.
 *
 * Mobile Link can answer a refresh with a replacement refresh token, after which
 * the one just used is dead and using it again can end the whole sign-in. The
 * replacement is therefore saved before anything else happens with the answer,
 * and the newest token on disk is the one spent (SPEC section 4.2).
 */
export class MobileLinkClient {
  private accessToken: string | null = null;
  private expiresAt = 0;
  private refreshing: Promise<string> | null = null;
  /** The refresh token in memory is newer than the stored one, because saving it failed. */
  private unsaved = false;

  constructor(
    private readonly key: DPoPKey,
    private refreshToken: string,
    private readonly opts: ClientOptions = {},
  ) {}

  static fromCredentials(creds: StoredCredentials, opts?: ClientOptions): MobileLinkClient {
    return new MobileLinkClient(DPoPKey.fromPem(creds.dpop_private_key_pem), creds.refresh_token, opts);
  }

  private async token(): Promise<string> {
    if (this.unsaved) {
      this.saveRefreshToken();
    }
    const skew = (this.opts.refreshSkewSeconds ?? 120) * 1000;
    if (this.accessToken && Date.now() < this.expiresAt - skew) {
      return this.accessToken;
    }
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    if (!this.unsaved) {
      // `homebridge-generac status` shares the file and may have rotated the token since the last refresh.
      this.refreshToken = this.opts.store?.read() ?? this.refreshToken;
    }
    const t = await refreshAccessToken(this.key, this.refreshToken, this.opts.log);
    if (t.refresh_token && t.refresh_token !== this.refreshToken) {
      this.refreshToken = t.refresh_token;
      this.opts.log?.('token', 'Mobile Link replaced the refresh token');
      this.saveRefreshToken();
    }
    this.accessToken = t.access_token;
    this.expiresAt = Date.now() + t.expires_in * 1000;
    return t.access_token;
  }

  private saveRefreshToken(): void {
    if (!this.opts.store) {
      return;
    }
    try {
      this.opts.store.save(this.refreshToken);
      this.unsaved = false;
    } catch (err) {
      this.unsaved = true;
      this.opts.onSaveFailed?.(err as Error);
    }
  }

  /**
   * NOTE: Bearer, not DPoP. The token is DPoP-bound (cnf.jkt) but Generac's
   * resource server does not implement DPoP and returns 401 to the
   * `Authorization: DPoP` scheme. Probed by the ha-generac maintainers on
   * June 25, 2026. Do not "fix" this by sending a proof here.
   */
  private async get<T>(endpoint: string): Promise<T | null> {
    const token = await this.token();
    const timeoutMs = this.opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    // Messages reach the Homebridge log: no apparatus id and nothing from the answer's body (SPEC section 12).
    const what = `GET ${endpoint.replace(/\/\d+$/, '')}`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${API_BASE}${endpoint}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT_API },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 204) {
        return null;
      }
      text = await res.text();
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') {
        throw new Error(`${what}: no answer within ${Math.round(timeoutMs / 1000)} s`, { cause: err });
      }
      throw err;
    }
    if (res.status === 401) {
      // Token was rejected mid-lifetime. Drop it so the next call refreshes.
      this.accessToken = null;
      throw new ApiError(`${what}: unauthorized`, 401, endpoint);
    }
    if (res.status !== 200) {
      throw new ApiError(`${what}: HTTP ${res.status}`, res.status, endpoint);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(`${what}: non-JSON body`, res.status, endpoint);
    }
  }

  async listApparatus(): Promise<RawApparatus[]> {
    const list = await this.get<RawApparatus[]>('/Apparatus/list');
    if (!Array.isArray(list)) {
      throw new ApiError('/Apparatus/list: expected an array', 200, '/Apparatus/list');
    }
    return list;
  }

  async apparatusDetails(id: number): Promise<RawApparatusDetail | null> {
    return this.get<RawApparatusDetail>(`/Apparatus/details/${id}`);
  }
}

export { InvalidGrantError };

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

/** Exponential backoff with jitter, capped. Returns milliseconds to wait. */
export function backoffMs(consecutiveFailures: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, consecutiveFailures - 1));
  const jitter = exp * (0.8 + Math.random() * 0.4);
  return Math.round(Math.min(maxMs, jitter));
}
