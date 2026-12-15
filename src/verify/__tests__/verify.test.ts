// `apix verify`: scan + map validate + check in one verdict.

import { runVerify, verifyExitCode, verifyJson, verifyArtifact } from '..';
import { canonicalJson } from '../../check';
import { HederaAdapter } from '../../adapters/hedera';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';
import { project, respond, MAP, matchingAdapter, breakingAdapter } from '../__fixtures__/chain';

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
    const breaking = breakingAdapter();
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

describe('runVerify: whatever cannot be read is a blocker', () => {
  it('counts a failed mirror read as a chain blocker even when no finding came of it', async () => {
    // The token has no admin key on-chain (a warning), and svc's account read fails:
    // nothing compared it, but the chain was not fully read, so it is not verified.
    const adapter = new HederaAdapter({
      network: 'testnet', sleep: async () => {}, maxRetries: 0,
      fetchImpl: async (url: string) => (url.includes('/accounts/') ? respond(500, {}) : respond(200, { token_id: '0.0.100', admin_key: null, supply_key: null })),
    });
    const result = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter });
    if (result.check.ran && !('error' in result.check) && result.check.outcome.kind === 'checked') {
      expect(result.check.outcome.result.reads.failed).toBe(1);
      expect(result.check.outcome.result.summary.blocker).toBe(0);
    } else throw new Error('expected the check to run');
    expect(result.verdict.blockers.chain).toBe(1);
    expect(result.verdict.verified).toBe(false);
    expect(verifyExitCode(result)).toBe(1);
  });

  it('reports a check that throws as one masked chain blocker', async () => {
    const secret = 'sk-ant-' + 'x'.repeat(40);
    const adapter = Object.assign(matchingAdapter(), { getToken: async () => { throw new Error(`boom ${secret}`); } });
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = secret;
    try {
      const result = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter });
      expect(result.check.ran && 'error' in result.check).toBe(true);
      expect(JSON.stringify(verifyJson(result))).not.toContain(secret);
      expect(result.verdict.blockers.chain).toBe(1);
      expect(verifyExitCode(result)).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev;
    }
  });
});
