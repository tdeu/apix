// src/adapters/hedera/mirror.ts
//
// The Hedera mirror node REST client. Read-only, public, no keys. One place for
// the base URL (per network, overridable by env), request timeouts and retries
// with backoff on 429/5xx. Both the chain adapter and the testnet proof script
// read through this.

import { NetworkName } from '../../chain/adapter';

/** The slice of fetch we use, so tests can inject recorded responses */
export interface FetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchResponse>;

export type GetResult<T> =
  | { state: 'ok'; body: T }
  | { state: 'not-found' }
  | { state: 'error'; reason: string };

export interface MirrorOptions {
  network: NetworkName;
  /** Override the base URL (e.g. a local mirror); otherwise per-network default + env */
  baseUrl?: string;
  /** Injected for tests; defaults to the global fetch */
  fetchImpl?: FetchLike;
  /** Per-request timeout, ms (default 15000) */
  timeoutMs?: number;
  /** Retries on 429/5xx and network errors (default 3) */
  maxRetries?: number;
  /** Environment, for the base-URL override (default process.env) */
  env?: NodeJS.ProcessEnv;
  /** Sleep, injectable so tests don't wait (default real setTimeout) */
  sleep?: (ms: number) => Promise<void>;
}

/** The mirror REST base URL for a network, or an env override. No trailing slash. */
export function mirrorBaseUrl(network: NetworkName, env: NodeJS.ProcessEnv = process.env): string {
  const override = env[`APIX_MIRROR_URL_${network.toUpperCase()}`] ?? env.APIX_MIRROR_URL;
  const url = override && override.trim() ? override.trim() : `https://${network}.mirrornode.hedera.com/api/v1`;
  return url.replace(/\/+$/, '');
}

/** 0.0.123@1700000000.000000001 -> 0.0.123-1700000000-000000001 (mirror form) */
export function mirrorTxId(transactionId: string): string {
  const [account, time] = transactionId.split('@');
  return `${account}-${time.replace('.', '-')}`;
}

const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class MirrorClient {
  readonly network: NetworkName;
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: MirrorOptions) {
    this.network = options.network;
    this.baseUrl = (options.baseUrl ?? mirrorBaseUrl(options.network, options.env ?? process.env)).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as Promise<FetchResponse>);
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxRetries = options.maxRetries ?? 3;
    this.sleep = options.sleep ?? realSleep;
  }

  private async request(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** One GET, with retry/backoff on 429/5xx and transport errors. 404 -> not-found. */
  async get<T = unknown>(path: string): Promise<GetResult<T>> {
    let lastReason = 'unknown error';
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) await this.sleep(250 * 2 ** (attempt - 1));
      let response: FetchResponse;
      try {
        response = await this.request(path);
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error);
        continue; // transport error or timeout: retry
      }
      if (response.ok) {
        try {
          return { state: 'ok', body: (await response.json()) as T };
        } catch (error) {
          return { state: 'error', reason: `mirror ${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})` };
        }
      }
      if (response.status === 404) return { state: 'not-found' };
      lastReason = `mirror ${path}: HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) return { state: 'error', reason: lastReason }; // other 4xx: no retry
    }
    return { state: 'error', reason: `${lastReason} (after ${this.maxRetries + 1} attempts)` };
  }

  /** POST to the mirror (used by /contracts/call), with the same retry policy */
  async post<T = unknown>(path: string, payload: unknown): Promise<GetResult<T>> {
    let lastReason = 'unknown error';
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) await this.sleep(250 * 2 ** (attempt - 1));
      let response: FetchResponse;
      try {
        response = await this.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (response.ok) {
        try {
          return { state: 'ok', body: (await response.json()) as T };
        } catch (error) {
          return { state: 'error', reason: `mirror ${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})` };
        }
      }
      if (response.status === 404) return { state: 'not-found' };
      lastReason = `mirror ${path}: HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) return { state: 'error', reason: lastReason };
    }
    return { state: 'error', reason: `${lastReason} (after ${this.maxRetries + 1} attempts)` };
  }

  /**
   * Poll the mirror while it has not ingested a record yet (404 or not-ready).
   * Used by the testnet proof after submitting a transaction. Returns null if
   * the record never appears within `attempts`.
   */
  async poll<T = unknown>(path: string, ready: (body: T) => boolean = () => true, attempts = 20, sleepMs = 3000): Promise<T | null> {
    for (let i = 0; i < attempts; i++) {
      const result = await this.get<T>(path);
      if (result.state === 'ok' && ready(result.body)) return result.body;
      if (result.state === 'error') throw new Error(result.reason);
      await this.sleep(sleepMs);
    }
    return null;
  }

  /** Mirror record of a transaction: result, consensus timestamp and charged fee */
  async transaction(transactionId: string): Promise<{ result: string; consensus: string; chargedFee?: number } | null> {
    // A transaction id can have several records (nonce 0 is the user transaction;
    // children have nonce > 0 and may come first). Pick by nonce, not position.
    const isUserTransaction = (t: { nonce?: number }) => t.nonce === 0;
    const body = await this.poll<{ transactions?: Array<{ nonce?: number; result: string; consensus_timestamp: string; charged_tx_fee?: number }> }>(
      `/transactions/${mirrorTxId(transactionId)}`,
      b => (b.transactions ?? []).some(isUserTransaction),
    );
    const tx = body?.transactions?.find(isUserTransaction);
    return tx ? { result: tx.result, consensus: tx.consensus_timestamp, chargedFee: tx.charged_tx_fee } : null;
  }
}
