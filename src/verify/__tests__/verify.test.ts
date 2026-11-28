// `apix verify`: scan + map validate + check in one verdict.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runVerify, verifyExitCode, verifyJson, verifyArtifact } from '..';
import { canonicalJson } from '../../check';
import { HederaAdapter } from '../../adapters/hedera';
import { FetchLike, FetchResponse } from '../../adapters/hedera/mirror';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-verify-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function respond(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function fakeFetch(routes: Array<[string, unknown]>): FetchLike {
  return async (url: string) => {
    for (const [needle, body] of routes) if (url.includes(needle)) return respond(200, body);
    return respond(404, {});
  };
}

const KEY = { _type: 'ECDSA_SECP256K1', key: '02' + 'ab'.repeat(32) };
const MAP = `apix: 1
project: shop
networks: [testnet]
holders:
  svc: { kind: service, account: { testnet: 0.0.5 } }
tokens:
  TKN:
    id: { testnet: 0.0.100 }
    keys: { admin: svc, supply: none }
`;
// A chain that matches the map: admin is svc's key, no supply key.
const matchingAdapter = () => new HederaAdapter({
  network: 'testnet', sleep: async () => {},
  fetchImpl: fakeFetch([
    ['/accounts/0.0.5', { account: '0.0.5', evm_address: '0xabc', key: KEY }],
    ['/tokens/0.0.100', { token_id: '0.0.100', admin_key: KEY, supply_key: null }],
  ]),
});

describe('runVerify', () => {
  it('verifies a clean project with a valid map and matching chain', async () => {
    const result = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter() });
    expect(result.verdict.verified).toBe(true);
    expect(result.verdict.blockers.total).toBe(0);
    expect(verifyExitCode(result)).toBe(0);
    expect(result.check.ran).toBe(true);
  });

  it('counts a leaked key under code, and exits 1', async () => {
    const key = DER_PRIVATE_PREFIXES.ECDSA + 'cd'.repeat(32);
    const result = await runVerify(project({ 'apix.yaml': MAP, 'src/x.ts': `const k = "${key}";\n` }), { network: 'testnet', adapter: matchingAdapter() });
    expect(result.verdict.verified).toBe(false);
    expect(result.verdict.blockers.code).toBeGreaterThanOrEqual(1);
    expect(result.verdict.blockers.chain).toBe(0);
    expect(verifyExitCode(result)).toBe(1);
    expect(JSON.stringify(verifyJson(result))).not.toContain(key); // masked
  });

  it('exits 2 on an invalid map and skips the chain with a reason', async () => {
    const result = await runVerify(project({ 'apix.yaml': 'apix: 1\nproject: p\n' }), { network: 'testnet', adapter: matchingAdapter() });
    expect(verifyExitCode(result)).toBe(2);
    expect(result.check.ran).toBe(false);
    if (!result.check.ran) expect(result.check.skipped).toMatch(/map is invalid/);
  });

  it('warns (not blocks) when there is no map, skips the chain, and exits 0', async () => {
    const result = await runVerify(project({ 'src/x.ts': 'export const a = 1;\n' }), { network: 'testnet' });
    expect(result.map.present).toBe(false);
    if (!result.map.present) expect(result.map.findings[0].message).toMatch(/No production map: authority isn't verified/);
    expect(result.verdict.verified).toBe(true);
    expect(result.verdict.warnings).toBeGreaterThanOrEqual(1);
    expect(result.check.ran).toBe(false);
    expect(verifyExitCode(result)).toBe(0);
  });

  it('makes no network call when the map is absent (the adapter is never touched)', async () => {
    let fetches = 0;
    const counting = new HederaAdapter({ network: 'testnet', sleep: async () => {}, fetchImpl: async () => { fetches++; return respond(404, {}); } });
    await runVerify(project({ 'README.md': '# x\n' }), { network: 'testnet', adapter: counting });
    expect(fetches).toBe(0);
  });

  it('reports a chain read error as a blocker under chain, never a pass', async () => {
    const breaking = new HederaAdapter({ network: 'testnet', sleep: async () => {}, maxRetries: 0, fetchImpl: async (url: string) => (url.includes('/tokens/') ? respond(500, {}) : respond(200, { key: KEY })) });
    const result = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: breaking });
    expect(result.verdict.blockers.chain).toBeGreaterThanOrEqual(1);
    expect(result.verdict.verified).toBe(false);
    expect(verifyExitCode(result)).toBe(1);
  });

  it('exits 1 under --strict when there are only warnings', async () => {
    const result = await runVerify(project({ 'src/x.ts': 'export const a = 1;\n' }), { network: 'testnet' }); // no map → one warning
    expect(result.verdict.blockers.total).toBe(0);
    expect(verifyExitCode(result, false)).toBe(0);
    expect(verifyExitCode(result, true)).toBe(1);
  });

  it('has the documented --json shape', async () => {
    const json = verifyJson(await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter() })) as {
      schemaVersion: number; command: string; steps: { scan: unknown; map: unknown; check: unknown }; summary: unknown; verdict: unknown;
    };
    expect(json.schemaVersion).toBe(1);
    expect(json.command).toBe('verify');
    expect(json.steps.scan).toBeDefined();
    expect(json.steps.map).toBeDefined();
    expect(json.steps.check).toBeDefined();
    expect(json.summary).toBeDefined();
    expect(json.verdict).toBeDefined();
  });

  it('writes a byte-identical artifact across runs, with no absolute path', async () => {
    const dir = project({ 'apix.yaml': MAP });
    const a = canonicalJson(verifyArtifact(await runVerify(dir, { network: 'testnet', adapter: matchingAdapter() })));
    const b = canonicalJson(verifyArtifact(await runVerify(dir, { network: 'testnet', adapter: matchingAdapter() })));
    expect(a).toBe(b);
    expect(a).not.toContain(dir); // no absolute root path
    expect(a.endsWith('\n')).toBe(true);
  });
});
