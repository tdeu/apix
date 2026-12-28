// src/adapters/hedera/verification.ts
//
// Is a contract's source verified? (APIX-55) HashScan's Smart Contract
// Verification service is Sourcify: server-verify.hashscan.io redirects to
// https://sourcify.dev/server, which covers Hedera mainnet (chain id 295) and
// testnet (296). Its v2 lookup needs no key:
//
//   GET /v2/contract/{chainId}/{evmAddress}
//   200 { match: "exact_match" | "match", ... }   verified
//   404 { match: null, ... }                      not verified
//
// (checked 2026-12-28; responses recorded in __fixtures__/sourcify-*.json).
// Read-only. Anything else (other status, bad body, timeout) is an "error"
// with a reason, never read as verified or unverified.

import { ContractInfo, ContractVerification, ContractVerifier, NetworkName } from '../../chain/adapter';
import { FetchLike, FetchResponse } from './mirror';

const CHAIN_IDS: Record<NetworkName, number> = { mainnet: 295, testnet: 296 };
const DEFAULT_BASE_URL = 'https://sourcify.dev/server';
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface SourcifyOptions {
  network: NetworkName;
  /** Override the service URL; otherwise APIX_SOURCIFY_URL or https://sourcify.dev/server */
  baseUrl?: string;
  /** Injected for tests; defaults to the global fetch */
  fetchImpl?: FetchLike;
  /** Per-request timeout, ms (default 15000) */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** The Sourcify base URL, or an env override. No trailing slash. */
export function sourcifyBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.APIX_SOURCIFY_URL;
  return (override && override.trim() ? override.trim() : DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export class SourcifyVerifier implements ContractVerifier {
  readonly network: NetworkName;
  readonly serviceName = 'HashScan (Sourcify)';
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: SourcifyOptions) {
    this.network = options.network;
    this.baseUrl = (options.baseUrl ?? sourcifyBaseUrl(options.env ?? process.env)).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as Promise<FetchResponse>);
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  async verification(contract: ContractInfo): Promise<ContractVerification> {
    const address = contract.evmAddress;
    if (!address || !EVM_ADDRESS.test(address)) {
      return { state: 'error', reason: `the mirror node gave no EVM address for ${contract.contractId}` };
    }
    const url = `${this.baseUrl}/v2/contract/${CHAIN_IDS[this.network]}/${address.toLowerCase()}`;

    let response: FetchResponse;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      response = await this.fetchImpl(url, { headers: { accept: 'application/json' }, signal: controller.signal });
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError';
      return { state: 'error', reason: aborted ? `no answer within ${this.timeoutMs / 1000} s` : `request failed (${(error as Error)?.message ?? String(error)})` };
    } finally {
      clearTimeout(timer);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { state: 'error', reason: `HTTP ${response.status} with a body that is not JSON` };
    }
    const match = (body as { match?: unknown } | null)?.match;

    if (response.status === 200 && typeof match === 'string' && match.length > 0) return { state: 'verified', match };
    // A 404 for a well-formed lookup with "match": null is the service's "no match"
    if ((response.status === 404 || response.status === 200) && match === null) return { state: 'unverified' };
    return { state: 'error', reason: `unexpected answer (HTTP ${response.status})` };
  }
}
