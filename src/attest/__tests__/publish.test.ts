// Publishing proofs and initialising a project topic, against a stub transport
// and an in-memory ledger served by a fake mirror node (no network).

jest.mock('inquirer', () => ({ __esModule: true, default: { prompt: jest.fn() } }));

import * as fs from 'fs';
import * as path from 'path';
import { MAP, matchingAdapter, mismatchAdapter } from '../../verify/__fixtures__/chain';
import { HEDERA_CREDENTIALS_HELP } from '../../utils/environment-validator';
import { parseProof } from '../format';
import { ProofError } from '../git';
import { publishProof, initProject, createRegistryTopic, writeProofTopic, PublishOptions } from '../publish';
import { Ledger, stubTransport, gitRepo, git } from '../__fixtures__/ledger';
import { createHash } from 'crypto';

const sha = (b: Buffer | string) => 'sha256:' + createHash('sha256').update(b).digest('hex');
const ENV_KEYS = ['HEDERA_ACCOUNT_ID', 'HEDERA_PRIVATE_KEY', 'HEDERA_NETWORK'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HEDERA_ACCOUNT_ID = '0.0.5';
  process.env.HEDERA_PRIVATE_KEY = 'x'.repeat(64); // format-valid, never used: the transport is a stub
  delete process.env.HEDERA_NETWORK;
});
afterEach(() => {
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

const MAP_WITH_TOPIC = (topic: string, network = 'testnet') => `${MAP}proof:\n  topic: { ${network}: ${topic} }\n`;

/** A committed repo whose map points at a proof topic that exists in the ledger */
function setup(mapText?: (topic: string) => string) {
  const ledger = new Ledger();
  const { topicId } = ledger.createTopic('apix-proof:v1:shop', false);
  const dir = gitRepo({ 'apix.yaml': (mapText ?? MAP_WITH_TOPIC)(topicId), 'src/index.ts': 'export const a = 1;\n' });
  const transport = stubTransport(ledger);
  const options: PublishOptions = { network: 'testnet', apixVersion: '2.3.0', transport, mirror: ledger.mirror(), adapter: matchingAdapter(), interactive: false };
  return { ledger, topicId, dir, transport, options };
}

describe('publishProof', () => {
  it('publishes a passing proof, confirmed on the mirror, with the committed map hash', async () => {
    const { ledger, topicId, dir, options } = setup();
    const out = await publishProof(dir, options);
    expect(out.proof.result).toBe('pass');
    expect(out.proof.trust).toBe('reproducible');
    expect(out.proof.commit).toBe(git(dir, 'rev-parse', 'HEAD').trim());
    expect(out.proof.map).toBe(sha(fs.readFileSync(path.join(dir, 'apix.yaml'))));
    expect(out.receipt).toMatchObject({ topicId, sequenceNumber: 1 });
    expect(out.receipt.consensusTimestamp).toMatch(/^\d+\.\d+$/);
    expect(out.receipt.transactionUrl).toBe(`https://hashscan.io/testnet/transaction/${out.receipt.consensusTimestamp}`);
    // The exact bytes are on the topic, and read back as a valid proof
    const onLedger = ledger.topics.get(topicId)!.messages[0].text;
    expect(onLedger).toBe(out.text);
    expect(parseProof(onLedger).valid).toBe(true);
  });

  it('publishes a failing result too (the CLI exits 1 on it)', async () => {
    const { dir, options } = setup();
    const out = await publishProof(dir, { ...options, adapter: mismatchAdapter() });
    expect(out.proof.result).toBe('fail');
    expect(out.receipt.sequenceNumber).toBe(1);
  });

  it('refuses a dirty tree and sends nothing', async () => {
    const { dir, options, transport } = setup();
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const a = 2;\n');
    await expect(publishProof(dir, options)).rejects.toThrow(/uncommitted changes.*--allow-dirty/s);
    expect(transport.opened).toBe(0);
  });

  it('counts an untracked file as dirty', async () => {
    const { dir, options, transport } = setup();
    fs.writeFileSync(path.join(dir, 'new.ts'), 'export {};\n');
    await expect(publishProof(dir, options)).rejects.toThrow(ProofError);
    expect(transport.opened).toBe(0);
  });

  it('with --allow-dirty publishes a self-reported proof of the bytes that were checked', async () => {
    const { dir, options } = setup();
    const mapFile = path.join(dir, 'apix.yaml');
    fs.appendFileSync(mapFile, '# edited\n');
    const out = await publishProof(dir, { ...options, allowDirty: true });
    expect(out.proof).toMatchObject({ dirty: true, trust: 'self-reported', map: sha(fs.readFileSync(mapFile)) });
  });

  it('--allow-dirty on a clean tree is still reproducible (trust follows the tree, not the flag)', async () => {
    const { dir, options } = setup();
    const out = await publishProof(dir, { ...options, allowDirty: true });
    expect(out.proof.trust).toBe('reproducible');
    expect('dirty' in out.proof).toBe(false);
  });

  it('refuses mainnet without --yes when there is no terminal, and sends nothing', async () => {
    const { dir, options, transport } = setup(t => MAP_WITH_TOPIC(t, 'mainnet'));
    await expect(publishProof(dir, { ...options, network: 'mainnet' })).rejects.toThrow(/re-run with --yes/);
    expect(transport.opened).toBe(0);
  });

  it('asks on mainnet and stops when declined', async () => {
    const { dir, options, transport } = setup(t => MAP_WITH_TOPIC(t, 'mainnet'));
    const ask = jest.fn(async () => false);
    await expect(publishProof(dir, { ...options, network: 'mainnet', interactive: true, ask })).rejects.toThrow(/Cancelled/);
    expect(ask).toHaveBeenCalled();
    expect(transport.opened).toBe(0);
  });

  it('gives the standard credentials error without HEDERA_* and sends nothing', async () => {
    const { dir, options, transport } = setup();
    delete process.env.HEDERA_PRIVATE_KEY;
    await expect(publishProof(dir, options)).rejects.toThrow('Hedera credentials are not configured.\n' + HEDERA_CREDENTIALS_HELP);
    expect(transport.opened).toBe(0);
  });

  it('refuses without a proof topic for the network', async () => {
    const { dir, options } = setup(() => MAP);
    await expect(publishProof(dir, options)).rejects.toThrow(/apix proof init --network testnet/);
  });

  it('refuses an invalid map', async () => {
    const { dir, options, transport } = setup(() => 'apix: 1\nproject: p\n');
    await expect(publishProof(dir, options)).rejects.toThrow(/not valid/);
    expect(transport.opened).toBe(0);
  });

  it('refuses outside a git repository', async () => {
    const { options } = setup();
    const { project } = await import('../../verify/__fixtures__/chain');
    const dir = project({ 'apix.yaml': MAP });
    // The temp folder may sit inside some other repository (a home folder under git): stop git looking above it.
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    try {
      await expect(publishProof(dir, options)).rejects.toThrow(/not inside a git repository/);
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    }
  });

  it('records --repo without credentials', async () => {
    const { dir, options } = setup();
    git(dir, 'remote', 'add', 'origin', 'https://someone:ghp_notarealtoken@github.com/tdeu/rewards-shop-demo.git');
    const out = await publishProof(dir, { ...options, repo: true });
    expect(out.proof.repo).toBe('https://github.com/tdeu/rewards-shop-demo');
    expect(out.text).not.toContain('ghp_');
  });

  it('never reports success when the mirror does not show the transaction', async () => {
    const { dir, options, ledger } = setup();
    ledger.hideTransactions = true;
    await expect(publishProof(dir, options)).rejects.toThrow(/NOT confirmed/);
  });

  it('fails when the mirror shows different content from what was sent', async () => {
    const { dir, options, ledger } = setup();
    ledger.tamper = true;
    await expect(publishProof(dir, options)).rejects.toThrow(/different content/);
  });
});

describe('initProject', () => {
  function initSetup(mapText = `# the production map\n${MAP}`) {
    const ledger = new Ledger();
    const registry = ledger.createTopic('hcs-2:0:86400', true).topicId;
    const dir = gitRepo({ 'apix.yaml': mapText });
    const transport = stubTransport(ledger);
    return { ledger, registry, dir, transport, options: { network: 'testnet' as const, registryId: registry, transport, mirror: ledger.mirror(), interactive: false } };
  }

  it('creates an immutable topic (operator submit key, no admin key), saves it in apix.yaml and registers it', async () => {
    const { ledger, registry, dir, transport, options } = initSetup();
    const out = await initProject(dir, options);
    expect(transport.calls[0]).toEqual({ op: 'createTopic', args: { memo: 'apix-proof:v1:shop', open: false } });
    expect(transport.calls[1]).toEqual({ op: 'submitMessage', args: { topicId: registry, message: `{"m":"apix:shop","op":"register","p":"hcs-2","t_id":"${out.topicId}"}`, transactionMemo: 'hcs-2:op:0:0' } });
    expect(out.topic).toMatchObject({ topicId: out.topicId, sequenceNumber: null });
    expect(out.registration).toMatchObject({ topicId: registry, sequenceNumber: 1 });
    const text = fs.readFileSync(path.join(dir, 'apix.yaml'), 'utf8');
    expect(text).toContain('# the production map');
    expect(text).toMatch(new RegExp(`proof:\\s+topic:\\s+testnet: ${out.topicId.replace(/\./g, '\\.')}`));
    expect(ledger.topics.get(out.topicId)).toMatchObject({ memo: 'apix-proof:v1:shop', open: false });
  });

  it('refuses mainnet for now, before anything else', async () => {
    const { dir, options, transport } = initSetup();
    await expect(initProject(dir, { ...options, network: 'mainnet', yes: true })).rejects.toThrow(/not available on mainnet/);
    expect(transport.opened).toBe(0);
  });

  it('refuses when there is no registry on the network yet', async () => {
    const { dir, options } = initSetup();
    await expect(initProject(dir, { ...options, registryId: null })).rejects.toThrow(/no APIX registry on testnet/);
  });

  it('refuses without a valid map', async () => {
    const { options } = initSetup();
    const noMap = gitRepo({ 'package.json': '{"name":"x"}\n' });
    await expect(initProject(noMap, options)).rejects.toThrow(/needs a valid apix.yaml/);
    const bad = gitRepo({ 'apix.yaml': 'apix: 1\n' });
    await expect(initProject(bad, options)).rejects.toThrow(/not valid/);
  });

  it('refuses a project name over 86 bytes', async () => {
    const { options } = initSetup();
    const dir = gitRepo({ 'apix.yaml': MAP.replace('project: shop', `project: ${'p'.repeat(87)}`) });
    await expect(initProject(dir, options)).rejects.toThrow(/at most 86/);
  });

  it('gives the standard credentials error and creates nothing', async () => {
    const { dir, options, transport } = initSetup();
    delete process.env.HEDERA_ACCOUNT_ID;
    await expect(initProject(dir, options)).rejects.toThrow(HEDERA_CREDENTIALS_HELP);
    expect(transport.opened).toBe(0);
  });

  it('only registers when apix.yaml already names an unregistered topic, and refuses once registered', async () => {
    const { ledger, dir, transport, options } = initSetup();
    const { topicId } = ledger.createTopic('apix-proof:v1:shop', false);
    writeProofTopic(path.join(dir, 'apix.yaml'), 'testnet', topicId);
    const out = await initProject(dir, options);
    expect(out.topic).toBeNull();
    expect(transport.calls.map(c => c.op)).toEqual(['submitMessage']);
    await expect(initProject(dir, options)).rejects.toThrow(/Already done/);
  });

  it('says the topic was saved when the registration fails', async () => {
    const { dir, options } = initSetup();
    await expect(initProject(dir, { ...options, registryId: '0.0.1' })).rejects.toThrow(/was created and saved to apix.yaml, but registering it failed/);
    expect(fs.readFileSync(path.join(dir, 'apix.yaml'), 'utf8')).toMatch(/proof:/);
  });
});

describe('createRegistryTopic', () => {
  it('creates an open HCS-2 topic with no admin key', async () => {
    const ledger = new Ledger();
    const transport = await stubTransport(ledger)('testnet');
    const receipt = await createRegistryTopic(transport, ledger.mirror());
    expect(ledger.topics.get(receipt.topicId)).toMatchObject({ memo: 'hcs-2:0:86400', open: true });
  });
});

describe('writeProofTopic', () => {
  it('keeps comments and CRLF line endings, and refuses a result that is not a valid map', () => {
    const dir = gitRepo({ 'apix.yaml': `# keep me\r\n${MAP.replace(/\n/g, '\r\n')}` });
    const file = path.join(dir, 'apix.yaml');
    writeProofTopic(file, 'testnet', '0.0.42');
    const text = fs.readFileSync(file, 'utf8');
    expect(text.startsWith('# keep me\r\n')).toBe(true);
    expect(text).not.toMatch(/[^\r]\n/);
    expect(text).toMatch(/testnet: 0\.0\.42/);
    expect(() => writeProofTopic(file, 'testnet', 'not-an-id')).toThrow(/would not be valid/);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });
});
