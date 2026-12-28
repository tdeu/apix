// APIX-74: acceptances that cover exactly what was reviewed. `apix accept`
// pins an allow-list entry to a fingerprint; the finding stays silenced while
// the code or value is unchanged, and comes back ("previously accepted on ...")
// when it changes. Legacy entries (no fingerprint) keep working, with a notice.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runScan } from '..';
import { runAccept } from '../accept';
import { ALLOWLIST_PATH } from '../allowlist';
import { formatScan } from '../report';
import { DER_PRIVATE_PREFIXES } from '../rules/secrets';
import { validateMap } from '../../map';
import { formatMapValidate } from '../../map/report';
import { runCheck } from '../../check';
import { formatCheck } from '../../check/report';
import { runVerify, verifyArtifact, verifyJson } from '../../verify';
import { formatVerify } from '../../verify/report';
import { MAP, MAP_TWO_NETWORKS, matchingAdapter, mismatchAdapter, fakeFetch, OTHER_KEY } from '../../verify/__fixtures__/chain';
import { HederaAdapter } from '../../adapters/hedera';
import { renderComment } from '../../action/comment';
import { renderCombinedComment } from '../../action/combined';
import { mapStep } from '../../verify/steps';

/**
 * A fake ED25519 private key in DER hex, assembled from parts at runtime so no
 * key-shaped literal sits in this file (secret scanners read every commit).
 */
function makeFakeEd25519Der(): string {
  const der = ['302e', '0201', '00', '3005', '0603', '2b6570', '0422', '0420'].join('');
  return der + 'ab'.repeat(32);
}
const fixtureDer = makeFakeEd25519Der();

/** A public key as the mirror node returns it (ECDSA, compressed): public data, built the same way */
const mirrorPublic = (fill: string) => ({ _type: 'ECDSA_SECP256K1', key: ['02', fill.repeat(32)].join('') });
const BY = 'Ada Reviewer <ada@example.com>';
const NOW = () => new Date('2026-12-28T10:00:00.000Z');
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-accept-'));
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  return root;
}
function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
const allowlist = (root: string) => JSON.parse(fs.readFileSync(path.join(root, ALLOWLIST_PATH), 'utf8'));
const scan = (root: string) => runScan(root, { history: false });
const accept = (root: string, id: string, over: Partial<Parameters<typeof runAccept>[2]> = {}) =>
  runAccept(root, id, { reason: 'Public local-node key, documented in README', by: BY, history: false, now: NOW, ...over });

/** A TS line that assigns a string to a constant (the planted problem is the value, not the name) */
const assigning = (name: string, value: string) => `const ${name} = "${value}";\n`;
const VAR_ORIGINAL = ['k', 'ey'].join('');
const VAR_EDITED = ['signer', 'Key'].join('');
const nodeSource = (above = '') => `${above}${assigning(VAR_ORIGINAL, fixtureDer)}export default ${VAR_ORIGINAL};\n`;
const FROM_ENV = ['HEDERA', 'PRIVATE', ['K', 'EY'].join('')].join('_');
const editedSource = () => `export ${assigning(VAR_EDITED, fixtureDer)}`;

describe('the test fixture', () => {
  it('is a DER ED25519 private key shape, so the scan flags it', () => {
    expect(fixtureDer.startsWith(DER_PRIVATE_PREFIXES.ED25519)).toBe(true);
    expect(fixtureDer).toHaveLength(DER_PRIVATE_PREFIXES.ED25519.length + 64);
  });
});

describe('apix accept: code findings', () => {
  it('pins the finding with a fingerprint, who and when, and the scan stops counting it', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const [finding] = scan(root).findings.filter(f => f.rule === 'secrets/private-key-in-source');
    const result = await accept(root, finding.id);

    expect(result).toMatchObject({ command: 'accept', step: 'scan', file: ALLOWLIST_PATH, replaced: [], covers: 'line 1 of src/node.ts' });
    expect(allowlist(root)).toEqual({
      schemaVersion: 1,
      accepted: [{
        id: finding.id, rule: 'secrets/private-key-in-source', file: 'src/node.ts', line: 1,
        reason: 'Public local-node key, documented in README', fingerprint: finding.fingerprint,
        locator: 'scan:secrets/private-key-in-source:src/node.ts', acceptedBy: BY, acceptedAt: '2026-12-28T10:00:00Z',
      }],
    });
    expect(finding.fingerprint).toMatch(/^[0-9a-f]{16}$/);

    const after = scan(root);
    expect(after.findings.filter(f => f.rule === 'secrets/private-key-in-source')).toEqual([]);
    expect(after.suppressed).toEqual([expect.objectContaining({ id: finding.id, by: 'allowlist', acceptedBy: BY, acceptedAt: '2026-12-28T10:00:00Z' })]);
    expect(after.staleAllowlistEntries).toEqual([]);
    expect(strip(formatScan(after))).toContain(`1 blocker accepted: ${finding.id}, "Public local-node key, documented in README", by ${BY}, 2026-12-28`);
  });

  it('stays silenced when unrelated lines move', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    await accept(root, scan(root).findings[0].id);
    write(root, 'src/node.ts', nodeSource('// a comment\nimport * as fs from "fs";\n\n'));
    const after = scan(root);
    expect(after.findings.filter(f => f.rule === 'secrets/private-key-in-source')).toEqual([]);
    expect(after.suppressed).toHaveLength(1);
  });

  it('expires when the flagged line changes: the finding comes back with who accepted it and when', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const original = scan(root).findings[0];
    await accept(root, original.id);
    write(root, 'src/node.ts', editedSource());

    const after = scan(root);
    const back = after.findings.find(f => f.rule === 'secrets/private-key-in-source')!;
    expect(back.id).not.toBe(original.id);
    expect(back.expiredAcceptance).toEqual({ id: original.id, reason: 'Public local-node key, documented in README', acceptedBy: BY, acceptedAt: '2026-12-28T10:00:00Z' });
    expect(back.message).toContain(`Previously accepted on 2026-12-28 by ${BY}: the code changed since.`);
    expect(back.fix).toContain(`apix accept ${back.id} --reason`);
    expect(after.suppressed).toEqual([]);
    expect(after.staleAllowlistEntries).toEqual([]); // reported through the finding, not as stale
    expect(after.summary.blocker).toBeGreaterThan(0);
  });

  it('accepting the new version replaces the expired entry', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const original = scan(root).findings[0];
    await accept(root, original.id);
    write(root, 'src/node.ts', editedSource());
    const back = scan(root).findings[0];
    const result = await accept(root, back.id, { reason: 'Still the public local-node key' });
    expect(result.replaced).toEqual([original.id]);
    expect(allowlist(root).accepted.map((e: { id: string }) => e.id)).toEqual([back.id]);
    expect(scan(root).findings.filter(f => f.rule === 'secrets/private-key-in-source')).toEqual([]);
  });

  it('a fixed finding leaves a stale entry, as before', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    await accept(root, id);
    write(root, 'src/node.ts', `export const ${VAR_ORIGINAL} = process.env.${FROM_ENV};\n`);
    expect(scan(root).staleAllowlistEntries).toEqual([id]);
  });

  it('a route rule covers the whole route file: a change elsewhere in the route expires it', async () => {
    const MINT = (extra: string) => `import { NextRequest, NextResponse } from 'next/server';
import { htsManager } from '../../../../lib/hedera/hts-operations';
export async function POST(request: NextRequest) {
  const body = await request.json();${extra}
  const result = await htsManager.mintToken({ tokenId: body.tokenId, amount: body.amount });
  return NextResponse.json({ result });
}
`;
    const root = project({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', '@hiero-ledger/sdk': '2.90.0' } }),
      'src/app/api/tokens/mint/route.ts': MINT(''),
    });
    const finding = scan(root).findings.find(f => f.rule === 'hedera/unprotected-operator-route')!;
    expect(finding).toBeDefined();
    const result = await accept(root, finding.id, { reason: 'Internal network only' });
    expect(result.covers).toBe('the whole file src/app/api/tokens/mint/route.ts');
    expect(scan(root).findings.find(f => f.rule === 'hedera/unprotected-operator-route')).toBeUndefined();

    write(root, 'src/app/api/tokens/mint/route.ts', MINT('\n  console.log(body.amount);'));
    const back = scan(root).findings.find(f => f.rule === 'hedera/unprotected-operator-route')!;
    expect(back.id).toBe(finding.id); // the flagged line is the same...
    expect(back.expiredAcceptance?.id).toBe(finding.id); // ...but the route changed
  });
});

describe('legacy entries (no fingerprint)', () => {
  it('keep working by id, and are reported once', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    write(root, ALLOWLIST_PATH, JSON.stringify({ schemaVersion: 1, accepted: [{ id, reason: 'Reviewed in 2025' }] }));
    write(root, 'src/node.ts', nodeSource('// moved\n')); // never expires: legacy entries are id-only, as before

    const after = scan(root);
    expect(after.findings.filter(f => f.rule === 'secrets/private-key-in-source')).toEqual([]);
    expect(after.suppressed).toEqual([expect.objectContaining({ id, by: 'allowlist', legacy: true })]);
    expect(after.legacyAllowlistEntries).toEqual([id]);
    const notice = `1 legacy acceptance, no fingerprint: run apix accept again to pin it (${id}).`;
    const text = strip(formatScan(after));
    expect(text.split(notice)).toHaveLength(2);
    expect(text).toContain(`1 blocker accepted: ${id}, "Reviewed in 2025", legacy entry with no fingerprint`);

    const verify = strip(formatVerify(await runVerify(root, { history: false })));
    expect(verify.split(notice)).toHaveLength(2);
  });

  it('do not apply to map findings (they never did)', () => {
    const root = project({ 'apix.yaml': AGENT_MAP('wallet') });
    const { id } = validateMap(root).findings.find(f => f.rule === 'map/agent-without-limits')!;
    write(root, ALLOWLIST_PATH, JSON.stringify({ schemaVersion: 1, accepted: [{ id, reason: 'old' }] }));
    expect(validateMap(root).findings.map(f => f.rule)).toContain('map/agent-without-limits');
  });
});

describe('apix accept: refusals', () => {
  it('refuses an unknown id with a clear message', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    await expect(accept(root, 'deadbeefdeadbeef')).rejects.toMatchObject({
      kind: 'unknown-id',
      message: expect.stringMatching(/^No finding with id "deadbeefdeadbeef" in apix scan\. For a chain finding, pass --network testnet or --network mainnet\./),
    });
    expect(fs.existsSync(path.join(root, ALLOWLIST_PATH))).toBe(false);
  });

  it('says so when the id is in the allow-list but matches nothing any more', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    await accept(root, id);
    write(root, 'src/node.ts', 'export {};\n');
    await expect(accept(root, id)).rejects.toThrow(/is in apix\.allowlist\.json, but nothing matches it any more/);
  });

  it('requires a reason and someone to accept, and refuses a reason holding a key', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    await expect(accept(root, id, { reason: '  ' })).rejects.toMatchObject({ kind: 'invalid', message: expect.stringMatching(/A reason is required/) });
    await expect(accept(root, id, { by: undefined, gitUser: () => null })).rejects.toThrow(/set git config user\.name and user\.email, or pass --by/);
    await expect(accept(root, id, { reason: `it is ${fixtureDer}` })).rejects.toThrow(/looks like it contains a private key/);
  });

  it('defaults the acceptor to the git user', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    const result = await accept(root, id, { by: undefined, gitUser: () => 'Git User <git@example.com>' });
    expect(result.entry.acceptedBy).toBe('Git User <git@example.com>');
  });

  it('refuses a failed chain read: it is never accepted', async () => {
    const root = project({ 'apix.yaml': MAP });
    const unreadable = new HederaAdapter({
      network: 'testnet', sleep: async () => {}, maxRetries: 0,
      fetchImpl: fakeFetch([['/tokens/0.0.100', { token_id: '0.0.100', admin_key: OTHER_KEY, supply_key: null }]]),
    });
    const outcome = await runCheck(root, 'testnet', unreadable);
    if (outcome.kind !== 'checked') throw new Error('map invalid');
    const failedRead = outcome.result.findings.find(f => /-unreadable$/.test(f.rule))!;
    expect(failedRead).toBeDefined();
    await expect(accept(root, failedRead.id, { network: 'testnet', adapter: unreadable })).rejects.toMatchObject({
      kind: 'refused', message: expect.stringMatching(/A failed read is never accepted/),
    });
  });

  it('never prints or stores the leaked key beyond 6 characters', async () => {
    const root = project({ 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings[0];
    const result = await accept(root, id);
    write(root, 'src/node.ts', editedSource()); // expired: the note is printed too
    const outputs = [
      JSON.stringify(result), fs.readFileSync(path.join(root, ALLOWLIST_PATH), 'utf8'),
      JSON.stringify(scan(root)), formatScan(scan(root)),
      JSON.stringify(verifyJson(await runVerify(root, { history: false }))),
    ].join('\n');
    const body = fixtureDer.slice(DER_PRIVATE_PREFIXES.ED25519.length);
    expect(outputs).not.toContain(fixtureDer.slice(0, 7));
    expect(outputs).not.toContain(body.slice(0, 7));
  });
});

const AGENT_MAP = (via: string, extraHolder = '') => `apix: 1
project: shop
networks: [testnet]
holders:${extraHolder}
  bot: { kind: agent, via: ${via}, limits: [] }
  wallet: { kind: service, account: { testnet: 0.0.5 } }
  other: { kind: service, account: { testnet: 0.0.6 } }
`;

describe('apix accept: map findings', () => {
  it('pins the map values: moving entries keeps it, changing the agent expires it', async () => {
    const root = project({ 'apix.yaml': AGENT_MAP('wallet') });
    const finding = validateMap(root).findings.find(f => f.rule === 'map/agent-without-limits')!;
    const result = await accept(root, finding.id, { reason: 'Testnet faucet bot' });
    expect(result).toMatchObject({ step: 'map', covers: 'the map values this finding is about' });
    expect(result.entry.locator).toBe('map:map/agent-without-limits:holders.bot');

    const silenced = validateMap(root);
    expect(silenced.findings.map(f => f.rule)).not.toContain('map/agent-without-limits');
    expect(silenced.suppressed).toEqual([expect.objectContaining({ id: finding.id, acceptedBy: BY })]);
    expect(strip(formatMapValidate(silenced))).toContain(`1 blocker accepted: ${finding.id}, "Testnet faucet bot", by ${BY}, 2026-12-28`);

    write(root, 'apix.yaml', AGENT_MAP('wallet', '\n  ops: { kind: person, account: { testnet: 0.0.9 } }'));
    expect(validateMap(root).findings.map(f => f.rule)).not.toContain('map/agent-without-limits');

    write(root, 'apix.yaml', AGENT_MAP('other'));
    const back = validateMap(root).findings.find(f => f.rule === 'map/agent-without-limits')!;
    expect(back.id).not.toBe(finding.id); // the flow-style line changed: paired by its place, holders.bot
    expect(back.expiredAcceptance?.id).toBe(finding.id);
    expect(back.message).toContain(`Previously accepted on 2026-12-28 by ${BY}: the map changed since.`);
  });
});

const MISMATCH_RULE = 'check/key-holder-mismatch';

describe('apix accept: chain findings', () => {
  const rotatedAdapter = () => new HederaAdapter({
    network: 'testnet', sleep: async () => {},
    fetchImpl: fakeFetch([
      ['/accounts/0.0.5', { account: '0.0.5', evm_address: '0xabc', key: mirrorPublic('ab') }],
      ['/tokens/0.0.100', { token_id: '0.0.100', admin_key: mirrorPublic('ef'), supply_key: OTHER_KEY }],
    ]),
  });
  const checked = async (root: string, adapter: HederaAdapter, network: 'testnet' | 'mainnet' = 'testnet') => {
    const outcome = await runCheck(root, network, adapter);
    if (outcome.kind !== 'checked') throw new Error('map invalid');
    return outcome.result;
  };

  it('needs --network, pins map and chain values per network, and expires when the chain changes', async () => {
    const root = project({ 'apix.yaml': MAP_TWO_NETWORKS });
    const mismatch = (await checked(root, mismatchAdapter())).findings.find(f => f.rule === 'check/key-holder-mismatch')!;
    await expect(accept(root, mismatch.id)).rejects.toThrow(/For a chain finding, pass --network/);
    const result = await accept(root, mismatch.id, { network: 'testnet', adapter: mismatchAdapter(), reason: 'Admin key moved to the HSM, map update pending' });
    expect(result.entry.locator).toBe(`check:testnet:${MISMATCH_RULE}:tokens.TKN.keys.admin`);

    const again = await checked(root, mismatchAdapter());
    expect(again.findings.map(f => f.rule)).not.toContain('check/key-holder-mismatch');
    expect(strip(formatCheck({ kind: 'checked', result: again }))).toContain(`1 blocker accepted: ${mismatch.id}`);

    // The same finding on mainnet is not covered
    const mainnet = await checked(root, mismatchAdapter('mainnet'), 'mainnet');
    expect(mainnet.findings.map(f => f.rule)).toContain('check/key-holder-mismatch');

    // The admin key changed again on-chain: the acceptance expires
    const rotated = await checked(root, rotatedAdapter());
    const back = rotated.findings.find(f => f.rule === 'check/key-holder-mismatch')!;
    expect(back.message).toContain(`Previously accepted on 2026-12-28 by ${BY}: the map or the chain changed since.`);
  });
});

describe('accepted blockers are listed for review', () => {
  it('in verify output, --json and the --write artifact', async () => {
    const root = project({ 'apix.yaml': MAP, 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings.find(f => f.rule === 'secrets/private-key-in-source')!;
    await accept(root, id);
    const result = await runVerify(root, { network: 'testnet', adapter: matchingAdapter(), history: false });
    expect(result.verdict.verified).toBe(true);
    expect(strip(formatVerify(result))).toContain(`1 blocker accepted: ${id}, "Public local-node key, documented in README", by ${BY}, 2026-12-28`);
    expect((verifyJson(result) as { accepted: unknown[] }).accepted).toEqual([expect.objectContaining({ id, acceptedBy: BY })]);
    expect((verifyArtifact(result) as { accepted: unknown }).accepted).toEqual([{ id, reason: 'Public local-node key, documented in README', by: BY, date: '2026-12-28T10:00:00Z' }]);
  });

  it('the artifact has no accepted key when nothing is accepted (old artifacts unchanged)', async () => {
    const result = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter(), history: false });
    expect('accepted' in verifyArtifact(result)).toBe(false);
  });

  it('in the scan PR comment and the combined PR comment', async () => {
    const root = project({ 'apix.yaml': MAP, 'src/node.ts': nodeSource() });
    const { id } = scan(root).findings.find(f => f.rule === 'secrets/private-key-in-source')!;
    await accept(root, id);
    const result = scan(root);
    const line = `⚠️ **1 blocker accepted:** ${id}, "Public local-node key, documented in README", by ${BY}, 2026-12-28`;
    expect(renderComment(result)).toContain(line);
    expect(renderComment(result)).toContain('apix accept <id> --reason');
    const combined = renderCombinedComment({ scan: result, map: mapStep(root).step, checks: [], failOn: 'blocker' });
    expect(combined).toContain(line);
  });
});

