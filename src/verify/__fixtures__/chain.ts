// src/verify/__fixtures__/chain.ts
//
// Fixtures shared by the `apix verify` tests and the GitHub Action tests:
// sample repos (written to a temp folder) and recorded mirror-node responses
// served by a fake fetch. Nothing here touches the network.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HederaAdapter } from '../../adapters/hedera';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';

/** Writes a sample repo to a fresh temp folder and returns its path */
export function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-verify-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

export function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

/** Serves the first recorded body whose needle is in the URL, else a 404 */
export function fakeFetch(routes: Array<[string, unknown]>): FetchLike {
  return async (url: string) => {
    for (const [needle, body] of routes) if (url.includes(needle)) return respond(200, body);
    return respond(404, {});
  };
}

export const KEY = { _type: 'ECDSA_SECP256K1', key: '02' + 'ab'.repeat(32) };
/** A different key: the one an outsider holds */
export const OTHER_KEY = { _type: 'ECDSA_SECP256K1', key: '03' + 'cd'.repeat(32) };

/** The map: svc holds TKN's admin key; TKN has no supply key */
export const MAP = `apix: 1
project: shop
networks: [testnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.5 } }
tokens:
  TKN:
    id: { testnet: 0.0.100 }
    keys: { admin: svc, supply: none }
`;

/** The same map, declaring testnet and mainnet */
export const MAP_TWO_NETWORKS = `apix: 1
project: shop
networks: [testnet, mainnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.5, mainnet: 0.0.5 } }
tokens:
  TKN:
    id: { testnet: 0.0.100, mainnet: 0.0.100 }
    keys: { admin: svc, supply: none }
`;

const adapter = (fetchImpl: FetchLike, network: 'testnet' | 'mainnet' = 'testnet') =>
  new HederaAdapter({ network, sleep: async () => {}, fetchImpl });

/** A chain that matches MAP: admin is svc's key, no supply key */
export const matchingAdapter = (network: 'testnet' | 'mainnet' = 'testnet') => adapter(fakeFetch([
  ['/accounts/0.0.5', { account: '0.0.5', evm_address: '0xabc', key: KEY }],
  ['/tokens/0.0.100', { token_id: '0.0.100', admin_key: KEY, supply_key: null }],
]), network);

/**
 * A chain that disagrees with MAP: the admin key is someone else's, and a
 * supply key exists where the map says "none" (two blockers).
 */
export const mismatchAdapter = (network: 'testnet' | 'mainnet' = 'testnet') => adapter(fakeFetch([
  ['/accounts/0.0.5', { account: '0.0.5', evm_address: '0xabc', key: KEY }],
  ['/tokens/0.0.100', { token_id: '0.0.100', admin_key: OTHER_KEY, supply_key: OTHER_KEY }],
]), network);

/** A mirror node that answers 500 to every token read (no retries) */
export const breakingAdapter = () => new HederaAdapter({
  network: 'testnet', sleep: async () => {}, maxRetries: 0,
  fetchImpl: async (url: string) => (url.includes('/tokens/') ? respond(500, {}) : respond(200, { key: KEY })),
});

/** A mirror node that cannot be reached at all (every fetch throws) */
export const unreachableAdapter = () => new HederaAdapter({
  network: 'testnet', sleep: async () => {}, maxRetries: 0,
  fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND testnet.mirrornode.hedera.com'); },
});
