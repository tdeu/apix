// Text output of the proof commands, and the registry constant.

jest.mock('inquirer', () => ({ __esModule: true, default: { prompt: jest.fn() } }));

import { MAP, matchingAdapter, mismatchAdapter } from '../../verify/__fixtures__/chain';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';
import { publishProof, initProject } from '../publish';
import { formatPublish, formatInit, formatProofList, formatRegistryList, consensusDate } from '../report';
import { listProofs, listRegistry } from '../read';
import { badgeFor } from '../badge';
import { PROOF_REGISTRY, registryFor } from '../registry';
import { Ledger, stubTransport, gitRepo } from '../__fixtures__/ledger';

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex

beforeEach(() => {
  process.env.HEDERA_ACCOUNT_ID = '0.0.5';
  process.env.HEDERA_PRIVATE_KEY = 'x'.repeat(64);
});
afterEach(() => {
  delete process.env.HEDERA_ACCOUNT_ID;
  delete process.env.HEDERA_PRIVATE_KEY;
});

function published(files: Record<string, string>, adapter = matchingAdapter()) {
  const ledger = new Ledger();
  const { topicId } = ledger.createTopic('apix-proof:v1:shop', false);
  const dir = gitRepo({ 'apix.yaml': `${MAP}proof:\n  topic: { testnet: ${topicId} }\n`, ...files });
  return { ledger, topicId, run: () => publishProof(dir, { network: 'testnet', apixVersion: '2.3.0', transport: stubTransport(ledger), mirror: ledger.mirror(), adapter, interactive: false }) };
}

describe('report', () => {
  it('consensusDate turns a consensus timestamp into UTC', () => {
    expect(consensusDate('1791984298.930227104')).toBe('2026-10-14T13:24:58Z');
  });

  it('a passing publish shows the links and how to reproduce, and no finding text', async () => {
    const key = DER_PRIVATE_PREFIXES.ECDSA + 'cd'.repeat(32);
    const { run } = published({ 'src/hidden-dir/k.ts': `export const k = "${key}";\n` });
    const out = await run();
    const text = strip(formatPublish(out, 'testnet'));
    expect(text).toMatch(/Proof published: FAIL/); // the leaked key is a blocker
    expect(text).toContain(out.receipt.transactionUrl);
    expect(text).toContain(out.receipt.topicUrl);
    expect(text).not.toContain('hidden-dir');
    expect(text).not.toContain(key.slice(-16));
  });

  it('a clean pass says how to reproduce it', async () => {
    const out = await published({}).run();
    const text = strip(formatPublish(out, 'testnet'));
    expect(text).toMatch(/Proof published: PASS \(reproducible\)/);
    expect(text).toMatch(/apix verify --network testnet/);
  });

  it('a failing publish says the failing result is on HCS too', async () => {
    const out = await published({}, mismatchAdapter()).run();
    expect(strip(formatPublish(out, 'testnet'))).toMatch(/FAIL, 2 blocker\(s\).*on HCS too/);
  });

  it('a clean pass ends with the badge Markdown, linked to the message on HashScan (APIX-46)', async () => {
    const out = await published({}).run();
    const badge = badgeFor({ proof: out.proof, sequence: out.receipt.sequenceNumber as number, consensusTimestamp: out.receipt.consensusTimestamp, network: 'testnet' });
    expect(badge.qualifies).toBe(true);
    const text = strip(formatPublish(out, 'testnet', badge));
    const link = `https://hashscan.io/testnet/transaction/${out.receipt.consensusTimestamp}/message`;
    expect(text).toContain(`proof       ${link} (message #1)`);
    expect(text.trimEnd().endsWith(`(https://img.shields.io/badge/APIX-verified%20%C2%B7%20testnet-green)](${link})`)).toBe(true);
  });

  it('a failing publish prints no badge, and why', async () => {
    const out = await published({}, mismatchAdapter()).run();
    const badge = badgeFor({ proof: out.proof, sequence: out.receipt.sequenceNumber as number, consensusTimestamp: out.receipt.consensusTimestamp, network: 'testnet' });
    const text = strip(formatPublish(out, 'testnet', badge));
    expect(text).toMatch(/No badge: the latest proof #1 .* is a FAIL with 2 blocker\(s\)/);
    expect(text).not.toContain('img.shields.io');
  });

  it('lists proofs and registry entries, invalid ones included', async () => {
    const { ledger, topicId, run } = published({});
    const out = await run();
    ledger.submit(topicId, 'not a proof');
    const list = strip(formatProofList(await listProofs(ledger.mirror(), topicId), 'testnet'));
    expect(list).toMatch(/#1 .* PASS +reproducible +shop@/);
    expect(list).toMatch(/#2 .* INVALID: not JSON/);

    // A proof with accepted blockers (APIX-74) says so
    ledger.submit(topicId, JSON.stringify({ ...out.proof, accepted: 1 }));
    const withAccepted = strip(formatProofList(await listProofs(ledger.mirror(), topicId), "testnet"));
    expect(withAccepted).toMatch(/#3 .* PASS, 1 blocker accepted +reproducible +shop@/);
    expect(withAccepted).not.toMatch(/#1 .* accepted/);

    const registry = ledger.createTopic('hcs-2:0:86400', true).topicId;
    const dir = gitRepo({ 'apix.yaml': MAP });
    const init = await initProject(dir, { network: 'testnet', registryId: registry, transport: stubTransport(ledger), mirror: ledger.mirror(), interactive: false });
    expect(strip(formatInit(init, 'testnet'))).toMatch(/admin key +none: nobody can change or delete this topic/);
    const reg = strip(formatRegistryList(await listRegistry(ledger.mirror(), registry), 'testnet'));
    expect(reg).toMatch(/self-claimed/);
    expect(reg).toMatch(new RegExp(`#1 +shop +topic ${init.topicId.replace(/\./g, '\\.')} +registered by 0\\.0\\.5`));
  });
});

describe('registry constant', () => {
  it('has no mainnet registry (out of scope), so init refuses mainnet', () => {
    expect(PROOF_REGISTRY.mainnet).toBeNull();
    expect(registryFor('mainnet')).toBeNull();
  });
  it('holds topic ids or null', () => {
    for (const id of Object.values(PROOF_REGISTRY)) expect(id === null || /^\d+\.\d+\.\d+$/.test(id)).toBe(true);
  });
});
