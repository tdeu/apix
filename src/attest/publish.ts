// src/attest/publish.ts
//
// Write to HCS: create a project's proof topic, submit a proof, register a
// topic in the APIX registry (APIX-45). The project signs with its own
// account; APIX never holds a project's key (APIX-97). Project topics get the
// operator's key as submit key and NO admin key: nobody can change or delete
// them. Every write is confirmed on the mirror node before it is reported;
// a write the mirror does not confirm is an error, never a success.
//
// SDK calls sit behind HcsTransport so the tests use a stub (no network).

import * as fs from 'fs';
import { parseDocument } from 'yaml';
import { MirrorClient } from '../adapters/hedera/mirror';
import { ChainAdapter } from '../chain/adapter';
import { confirmMainnetSpend, MainnetGuardOptions } from '../cli/mainnet-guard';
import { loadMap, parseMap, LoadedMap } from '../map/parse';
import { NetworkName } from '../map/schema';
import { EnvironmentValidator } from '../utils/environment-validator';
import { runVerify, VerifyResult } from '../verify';
import { buildProof, buildRegisterMessage, encodeProof, proofTopicMemo, ProofMessage, REGISTER_TRANSACTION_MEMO, REGISTRY_TOPIC_MEMO, validateProjectName } from './format';
import { committedFile, gitFacts, ProofError, publicRepoUrl } from './git';
import { listRegistry, readTopicInfo } from './read';

/** The SDK side, as small as the commands need */
export interface HcsTransport {
  readonly network: NetworkName;
  /** open: no submit key (anyone can post). Otherwise the operator's key is the submit key. Never an admin key. */
  createTopic(options: { memo: string; open: boolean }): Promise<{ topicId: string; transactionId: string }>;
  submitMessage(options: { topicId: string; message: string; transactionMemo?: string }): Promise<{ transactionId: string; sequenceNumber: number }>;
  close(): void;
}

export type TransportFactory = (network: NetworkName) => Promise<HcsTransport>;

/** The real transport: @hiero-ledger/sdk through hedera-operations, signed by HEDERA_ACCOUNT_ID / HEDERA_PRIVATE_KEY */
export const sdkTransport: TransportFactory = async network => {
  const { HederaOperationsService } = await import('../services/hedera-operations');
  const ops = new HederaOperationsService(network);
  await ops.initialize();
  return {
    network,
    async createTopic({ memo, open }) {
      const result = await ops.createTopic({ memo, openSubmit: open });
      if (!result.success || !result.tokenId || !result.transactionId) throw new Error(result.error ?? 'topic creation failed with no error message');
      return { topicId: result.tokenId, transactionId: result.transactionId };
    },
    async submitMessage({ topicId, message, transactionMemo }) {
      const result = await ops.submitTopicMessage({ topicId, message, transactionMemo });
      const sequence = Number(result.details?.sequenceNumber);
      if (!result.success || !result.transactionId || !Number.isInteger(sequence)) throw new Error(result.error ?? 'message submission failed with no error message');
      return { transactionId: result.transactionId, sequenceNumber: sequence };
    },
    close: () => ops.close(),
  };
};

/** What every write returns, once the mirror node has confirmed it */
export interface PublishReceipt {
  transactionId: string;
  consensusTimestamp: string;
  topicId: string;
  /** Null for a topic creation */
  sequenceNumber: number | null;
  /** HashScan page of the transaction */
  transactionUrl: string;
  topicUrl: string;
}

export function hashscanTopic(network: NetworkName, topicId: string): string {
  return `https://hashscan.io/${network}/topic/${topicId}`;
}

export function hashscanTransaction(network: NetworkName, consensusTimestamp: string): string {
  return `https://hashscan.io/${network}/transaction/${consensusTimestamp}`;
}

function notConfirmed(what: string, transactionId: string, detail: string): Error {
  return new Error(`${what} was sent (transaction ${transactionId}) but ${detail}. It is NOT confirmed: look the transaction up on HashScan before retrying, so nothing is published twice.`);
}

/** The transaction's consensus timestamp, once the mirror node shows it as SUCCESS */
async function confirmTransaction(mirror: MirrorClient, what: string, transactionId: string): Promise<string> {
  let tx: Awaited<ReturnType<MirrorClient['transaction']>>;
  try {
    tx = await mirror.transaction(transactionId);
  } catch (error) {
    throw notConfirmed(what, transactionId, `the mirror node could not be read (${(error as Error).message})`);
  }
  if (!tx) throw notConfirmed(what, transactionId, 'the mirror node has not shown it within 60 seconds');
  if (tx.result !== 'SUCCESS') throw new Error(`${what} failed on the network: transaction ${transactionId} has result ${tx.result}.`);
  return tx.consensus;
}

async function confirmTopic(mirror: MirrorClient, network: NetworkName, topicId: string, transactionId: string, expect: { memo: string; open: boolean }): Promise<PublishReceipt> {
  const what = `Topic ${topicId}`;
  const consensusTimestamp = await confirmTransaction(mirror, what, transactionId);
  const body = await mirror.poll<unknown>(`/topics/${topicId}`).catch(() => null);
  if (!body) throw notConfirmed(what, transactionId, 'the mirror node does not show the topic yet');
  const topic = await readTopicInfo(mirror, topicId);
  const problems: string[] = [];
  if (topic.memo !== expect.memo) problems.push(`memo is "${topic.memo}", expected "${expect.memo}"`);
  if (topic.adminKey.kind !== 'none') problems.push('it has an admin key');
  if (expect.open !== (topic.submitKey.kind === 'none')) problems.push(expect.open ? 'it has a submit key' : 'it has no submit key');
  if (problems.length) throw new Error(`${what} was created but is not as intended: ${problems.join('; ')}.`);
  return { transactionId, consensusTimestamp, topicId, sequenceNumber: null, transactionUrl: hashscanTransaction(network, consensusTimestamp), topicUrl: hashscanTopic(network, topicId) };
}

async function confirmMessage(mirror: MirrorClient, network: NetworkName, topicId: string, sent: { transactionId: string; sequenceNumber: number }, text: string): Promise<PublishReceipt> {
  const what = `Message ${sent.sequenceNumber} on topic ${topicId}`;
  const consensusTimestamp = await confirmTransaction(mirror, what, sent.transactionId);
  let body: { message?: string; consensus_timestamp?: string } | null;
  try {
    body = await mirror.poll<{ message?: string; consensus_timestamp?: string }>(`/topics/${topicId}/messages/${sent.sequenceNumber}`);
  } catch (error) {
    throw notConfirmed(what, sent.transactionId, `the mirror node could not be read (${(error as Error).message})`);
  }
  if (!body) throw notConfirmed(what, sent.transactionId, 'the mirror node does not show the message yet');
  const onChain = Buffer.from(body.message ?? '', 'base64').toString('utf8');
  if (onChain !== text) throw new Error(`${what}: the mirror node shows different content from what was sent.`);
  return { transactionId: sent.transactionId, consensusTimestamp, topicId, sequenceNumber: sent.sequenceNumber, transactionUrl: hashscanTransaction(network, consensusTimestamp), topicUrl: hashscanTopic(network, topicId) };
}

/** Create a project proof topic: submit key = the operator's key, no admin key. Confirmed on the mirror. */
export async function createProjectTopic(transport: HcsTransport, mirror: MirrorClient, project: string): Promise<PublishReceipt> {
  const memo = proofTopicMemo(project);
  const { topicId, transactionId } = await transport.createTopic({ memo, open: false });
  return confirmTopic(mirror, transport.network, topicId, transactionId, { memo, open: false });
}

/** Create an HCS-2 registry topic: no submit key, no admin key (scripts/create-proof-registry.ts) */
export async function createRegistryTopic(transport: HcsTransport, mirror: MirrorClient): Promise<PublishReceipt> {
  const { topicId, transactionId } = await transport.createTopic({ memo: REGISTRY_TOPIC_MEMO, open: true });
  return confirmTopic(mirror, transport.network, topicId, transactionId, { memo: REGISTRY_TOPIC_MEMO, open: true });
}

/** Submit an encoded proof to a project topic. Confirmed on the mirror, content compared. */
export async function submitProof(transport: HcsTransport, mirror: MirrorClient, topicId: string, text: string): Promise<PublishReceipt> {
  const sent = await transport.submitMessage({ topicId, message: text });
  return confirmMessage(mirror, transport.network, topicId, sent, text);
}

/** Register a project topic in the registry (HCS-2 register, transaction memo hcs-2:op:0:0) */
export async function submitRegister(transport: HcsTransport, mirror: MirrorClient, registryId: string, projectTopicId: string, project: string): Promise<PublishReceipt> {
  const text = buildRegisterMessage(projectTopicId, project);
  const sent = await transport.submitMessage({ topicId: registryId, message: text, transactionMemo: REGISTER_TRANSACTION_MEMO });
  return confirmMessage(mirror, transport.network, registryId, sent, text);
}

// --- the command flows ---

export interface WriteOptions extends Pick<MainnetGuardOptions, 'yes' | 'interactive' | 'ask'> {
  network: NetworkName;
  /** Injected for tests; default the SDK transport */
  transport?: TransportFactory;
  /** Injected for tests; default the network's public mirror node */
  mirror?: MirrorClient;
}

/** A valid map, or a ProofError saying what to do */
function requireValidMap(dir: string, command: string): LoadedMap & { map: NonNullable<LoadedMap['map']> } {
  const loaded = loadMap(dir);
  if (!loaded.found) throw new ProofError(`apix proof ${command} needs a valid apix.yaml (the project name and the proof topic live there). Write one first: \`apix map draft\` or \`apix map schema\`.`);
  if (!loaded.map || loaded.errors.length) {
    throw new ProofError(`${loaded.rel} is not valid (${loaded.errors.length} problem(s)): run \`apix map validate\` and fix it first. Nothing was sent.`);
  }
  return loaded as LoadedMap & { map: NonNullable<LoadedMap['map']> };
}

async function withTransport<T>(options: WriteOptions, use: (transport: HcsTransport) => Promise<T>): Promise<T> {
  const transport = await (options.transport ?? sdkTransport)(options.network);
  try {
    return await use(transport);
  } finally {
    transport.close();
  }
}

export interface PublishOptions extends WriteOptions {
  apixVersion: string;
  /** --repo: record origin's public URL */
  repo?: boolean;
  /** --allow-dirty: publish from uncommitted changes, as self-reported */
  allowDirty?: boolean;
  /** Injected for tests: the chain reads behind the verify step */
  adapter?: ChainAdapter;
}

export interface PublishOutcome {
  proof: ProofMessage;
  /** The exact bytes on HCS */
  text: string;
  receipt: PublishReceipt;
  verify: VerifyResult;
}

/**
 * apix proof publish: run the same checks as `apix verify`, build the proof,
 * submit it to the project's topic and confirm it on the mirror node. A failing
 * result is published too (the caller exits 1). Refuses, with a ProofError and
 * nothing sent: a dirty tree without --allow-dirty, a missing or invalid map, no
 * proof topic for the network, missing credentials, mainnet without a confirmation.
 */
export async function publishProof(dir: string, options: PublishOptions): Promise<PublishOutcome> {
  const { network } = options;
  const facts = gitFacts(dir);
  if (facts.dirty && !options.allowDirty) {
    throw new ProofError('The working tree has uncommitted changes (or untracked files), so the proof would not describe any commit. Commit them, or re-run with --allow-dirty to publish it as "self-reported". Nothing was sent.');
  }
  const loaded = requireValidMap(dir, 'publish');
  const topicId = loaded.map.proof?.topic?.[network];
  if (!topicId) throw new ProofError(`apix.yaml has no proof topic for ${network}: run \`apix proof init --network ${network}\` first. Nothing was sent.`);
  validateProjectName(loaded.map.project);
  const repo = options.repo ? publicRepoUrl(dir) : undefined;
  EnvironmentValidator.requireHederaCredentials();

  let verify: VerifyResult;
  try {
    verify = await runVerify(dir, { network, adapter: options.adapter });
  } catch (error) {
    throw new ProofError(`The checks could not run: ${(error as Error).message}. Nothing was sent.`);
  }
  // Clean tree: the committed bytes, which any checkout reproduces. Dirty: the bytes that were checked.
  const mapBytes = facts.dirty ? fs.readFileSync(loaded.file as string) : committedFile(dir, facts.commit, loaded.rel);
  const proof = buildProof(verify, { apixVersion: options.apixVersion, project: loaded.map.project, commit: facts.commit, dirty: facts.dirty, repo, mapBytes });
  const text = encodeProof(proof);

  await confirmMainnetSpend(network, options);
  const mirror = options.mirror ?? new MirrorClient({ network });
  const receipt = await withTransport(options, transport => submitProof(transport, mirror, topicId, text));
  return { proof, text, receipt, verify };
}

export interface InitOptions extends WriteOptions {
  /** The APIX registry topic for the network (src/attest/registry.ts); null when there is none yet */
  registryId: string | null;
}

export interface InitOutcome {
  project: string;
  topicId: string;
  /** Null when the topic already existed in apix.yaml and only the registration was done */
  topic: PublishReceipt | null;
  registration: PublishReceipt;
  mapFile: string;
}

/**
 * apix proof init: create the project's proof topic, save its id in apix.yaml
 * (proof.topic.<network>) and register it in the APIX registry. If apix.yaml
 * already names a topic that is not registered yet (an earlier init stopped
 * after creating it), only the registration is done.
 */
export async function initProject(dir: string, options: InitOptions): Promise<InitOutcome> {
  const { network } = options;
  if (network === 'mainnet') {
    throw new ProofError('apix proof init is not available on mainnet yet: there is no APIX registry there. Nothing was created.');
  }
  if (!options.registryId) {
    throw new ProofError(`There is no APIX registry on ${network} yet (src/attest/registry.ts), so a project topic could not be listed. Nothing was created.`);
  }
  const registryId = options.registryId;
  const loaded = requireValidMap(dir, 'init');
  const project = loaded.map.project;
  validateProjectName(project);
  EnvironmentValidator.requireHederaCredentials();
  const mirror = options.mirror ?? new MirrorClient({ network });

  const existing = loaded.map.proof?.topic?.[network];
  if (existing) {
    const registry = await listRegistry(mirror, registryId, { checkTopics: false });
    const entry = registry.entries.find(e => e.valid && e.topicId === existing);
    if (entry) throw new ProofError(`Already done: apix.yaml's ${network} proof topic ${existing} is registered (registry ${registryId}, message ${entry.sequence}).`);
  }

  await confirmMainnetSpend(network, options);
  return withTransport(options, async transport => {
    let topic: PublishReceipt | null = null;
    let topicId = existing;
    if (!topicId) {
      topic = await createProjectTopic(transport, mirror, project);
      topicId = topic.topicId;
      try {
        writeProofTopic(loaded.file as string, network, topicId);
      } catch (error) {
        throw new ProofError(`Topic ${topicId} was created, but saving it to ${loaded.rel} failed (${(error as Error).message}). Add it by hand under proof: { topic: { ${network}: ${topicId} } }, then re-run \`apix proof init --network ${network}\` to register it.`);
      }
    }
    let registration: PublishReceipt;
    try {
      registration = await submitRegister(transport, mirror, registryId, topicId, project);
    } catch (error) {
      if (!topic) throw error;
      throw new ProofError(`Topic ${topicId} was created and saved to ${loaded.rel}, but registering it failed: ${(error as Error).message} Re-run \`apix proof init --network ${network}\` to register it (the topic is not created again).`);
    }
    return { project, topicId, topic, registration, mapFile: loaded.file as string };
  });
}

/**
 * Set proof.topic.<network> in the map file, keeping its comments, layout and
 * line endings. The result must still be a valid map, or nothing is written.
 */
export function writeProofTopic(file: string, network: NetworkName, topicId: string): void {
  const text = fs.readFileSync(file, 'utf8');
  const doc = parseDocument(text);
  doc.setIn(['proof', 'topic', network], topicId);
  let out = doc.toString();
  if (text.includes('\r\n')) out = out.replace(/\r?\n/g, '\r\n');
  const parsed = parseMap(out);
  if (!parsed.map || parsed.errors.length || parsed.map.proof?.topic?.[network] !== topicId) {
    throw new Error(`the updated map would not be valid (${parsed.errors[0]?.message ?? 'topic not set'})`);
  }
  fs.writeFileSync(file, out);
}
