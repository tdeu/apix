// src/attest/format.ts
//
// The messages APIX writes to HCS (APIX-45, trust levels from APIX-97):
// - the proof message, one per verification, on the project's own topic;
// - the HCS-2 register message that lists a project topic in the registry.
// Built from the `apix verify` result plus git and map facts, as compact
// canonical JSON (sorted keys, no whitespace) so the same input gives the same
// bytes. A proof never carries paths, messages or code: only counts and hashes.

import { createHash } from 'crypto';
import { z } from 'zod';
import { canonicalJsonCompact } from '../check/artifact';
import { NETWORKS, NetworkName } from '../map/schema';
import { ScanSummary } from '../scan/types';
import { chainSummary, mapSummary } from '../verify/steps';
import type { VerifyResult } from '../verify';
import { ProofError } from './git';

export const PROOF_PROTOCOL = 'apix-proof';
export const PROOF_VERSION = 1;
/** One HCS message, unchunked */
export const MAX_PROOF_BYTES = 1024;
/** The topic memo "apix-proof:v1:<project>" must fit Hedera's 100-byte memo */
export const PROOF_MEMO_PREFIX = `${PROOF_PROTOCOL}:v${PROOF_VERSION}:`;
export const MAX_PROJECT_BYTES = 100 - PROOF_MEMO_PREFIX.length; // 86
/**
 * reproducible: clean tree, commit and hashes pinned: anyone can re-run it.
 * self-reported: published from a dirty tree; the hashes describe files nobody else has.
 * attested: reserved for the APIX GitHub Action with artifact attestations (not built).
 */
export const TRUST_LEVELS = ['reproducible', 'self-reported', 'attested'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

// HCS-2 (indexed registry): topic memo hcs-2:<indexed=0>:<ttl>, register op 0 on an indexed topic
export const REGISTRY_TOPIC_MEMO = 'hcs-2:0:86400';
export const REGISTER_TRANSACTION_MEMO = 'hcs-2:op:0:0';
export const REGISTRY_ENTRY_PREFIX = 'apix:';
export const HCS2_MEMO_MAX = 500;

const ENTITY_ID = /^\d+\.\d+\.\d+$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

const Counts = z.strictObject({
  blocker: z.number().int().nonnegative(),
  warning: z.number().int().nonnegative(),
  info: z.number().int().nonnegative(),
});

export const ProofMessageSchema = z
  .strictObject({
    p: z.literal(PROOF_PROTOCOL),
    v: z.literal(PROOF_VERSION),
    apix: z.string().min(1).max(32),
    project: z.string().min(1).refine(p => Buffer.byteLength(p, 'utf8') <= MAX_PROJECT_BYTES, `at most ${MAX_PROJECT_BYTES} bytes`),
    repo: z.string().regex(/^https:\/\/[^\s@]+$/, 'a public https URL without credentials').optional(),
    commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'a full git commit hash'),
    networks: z.array(z.enum(NETWORKS)),
    map: z.string().regex(SHA256, 'sha256:<64 hex>').nullable(),
    result: z.enum(['pass', 'fail']),
    summary: z.strictObject({
      scan: Counts,
      map: Counts,
      check: z.partialRecord(z.enum(NETWORKS), Counts),
    }),
    findings: z.string().regex(SHA256, 'sha256:<64 hex>'),
    /** Blockers accepted in apix.allowlist.json (APIX-74). Absent when none, so older proofs read the same. */
    accepted: z.number().int().positive().optional(),
    dirty: z.literal(true).optional(),
    trust: z.enum(TRUST_LEVELS),
  })
  .refine(m => [...m.networks].sort().join() === Object.keys(m.summary.check).sort().join(), {
    message: 'summary.check must have one entry per network checked',
  })
  .refine(m => (m.result === 'pass') === (blockers(m.summary) === 0), {
    message: 'result does not match the blocker counts',
  })
  .refine(m => (m.dirty === true ? m.trust === 'self-reported' : m.trust !== 'self-reported'), {
    message: 'trust "self-reported" goes with dirty: true, and only with it',
  });

export type ProofMessage = z.infer<typeof ProofMessageSchema>;

export const RegisterMessageSchema = z.object({
  p: z.literal('hcs-2'),
  op: z.literal('register'),
  t_id: z.string().regex(ENTITY_ID, 'a topic id like 0.0.1234'),
  m: z.string().max(HCS2_MEMO_MAX).optional(),
  metadata: z.string().optional(),
});
export type RegisterMessage = z.infer<typeof RegisterMessageSchema>;

function blockers(summary: { scan: ScanSummary; map: ScanSummary; check: Partial<Record<NetworkName, ScanSummary>> }): number {
  return summary.scan.blocker + summary.map.blocker + Object.values(summary.check).reduce((n, c) => n + (c?.blocker ?? 0), 0);
}

const sha256 = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex');

/** Refuses a project name that would not fit the topic memo */
export function validateProjectName(project: string): void {
  if (!project || !project.trim()) throw new ProofError('The project name is empty: set `project:` in apix.yaml.');
  const bytes = Buffer.byteLength(project, 'utf8');
  if (bytes > MAX_PROJECT_BYTES) {
    throw new ProofError(`The project name is ${bytes} bytes; a proof topic memo ("${PROOF_MEMO_PREFIX}<project>") allows at most ${MAX_PROJECT_BYTES}. Shorten \`project:\` in apix.yaml.`);
  }
}

export function proofTopicMemo(project: string): string {
  validateProjectName(project);
  return PROOF_MEMO_PREFIX + project;
}

/** The ids of every finding that counted (scan, map, chain), sorted */
export function countedFindingIds(verify: VerifyResult): string[] {
  const ids = verify.scan.findings.map(f => f.id);
  ids.push(...(verify.map.present ? verify.map.result.findings : verify.map.findings).map(f => f.id));
  const check = verify.check;
  if (check.ran && !('error' in check) && check.outcome.kind === 'checked') ids.push(...check.outcome.result.findings.map(f => f.id));
  return ids.sort();
}

/** "sha256:" + hash of the sorted id list as compact JSON, e.g. ["a1","b2"] */
export function findingsHash(ids: string[]): string {
  return sha256(JSON.stringify([...ids].sort()));
}

export interface ProofFacts {
  apixVersion: string;
  project: string;
  commit: string;
  dirty: boolean;
  /** Only with --repo, already made public (sanitizeRemote) */
  repo?: string;
  /** The map's bytes (committed bytes on a clean tree), or null without a map */
  mapBytes: Buffer | null;
}

/**
 * The proof for a verify result. Refuses (ProofError) an invalid map: verify
 * would exit 2 there, and an invalid map has no findings to count, so it must
 * never be published as a pass.
 */
export function buildProof(verify: VerifyResult, facts: ProofFacts): ProofMessage {
  if (verify.map.present && !verify.map.result.valid) {
    throw new ProofError(`apix.yaml is not valid (${verify.map.result.errors.length} problem(s)): run \`apix map validate\`, fix it, then publish. Nothing was published.`);
  }
  if (verify.map.present && !facts.mapBytes) throw new ProofError('apix.yaml was checked but its bytes could not be read for the hash. Nothing was published.');
  validateProjectName(facts.project);

  const check: Partial<Record<NetworkName, ScanSummary>> = {};
  const networks: NetworkName[] = [];
  if (verify.check.ran && verify.network) {
    networks.push(verify.network);
    check[verify.network] = chainSummary(verify.check);
  }

  const message: ProofMessage = {
    p: PROOF_PROTOCOL,
    v: PROOF_VERSION,
    apix: facts.apixVersion,
    project: facts.project,
    ...(facts.repo ? { repo: facts.repo } : {}),
    commit: facts.commit,
    networks,
    map: facts.mapBytes ? sha256(facts.mapBytes) : null,
    result: verify.verdict.verified ? 'pass' : 'fail',
    summary: { scan: verify.scan.summary, map: mapSummary(verify.map), check },
    findings: findingsHash(countedFindingIds(verify)),
    ...(verify.accepted?.length ? { accepted: verify.accepted.length } : {}),
    ...(facts.dirty ? { dirty: true as const } : {}),
    trust: facts.dirty ? 'self-reported' : 'reproducible',
  };
  // Our own output must pass our own reader.
  const checked = ProofMessageSchema.safeParse(message);
  if (!checked.success) throw new ProofError(`internal: the proof does not validate (${describeIssue(checked.error)}). Nothing was published.`);
  return checked.data;
}

/** The bytes sent to HCS. Throws a ProofError over 1,024 bytes. */
export function encodeProof(message: ProofMessage): string {
  const text = canonicalJsonCompact(message);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_PROOF_BYTES) {
    throw new ProofError(`The proof message is ${bytes} bytes; one HCS message holds at most ${MAX_PROOF_BYTES}. Drop --repo or shorten the project name. Nothing was published.`);
  }
  return text;
}

export function buildRegisterMessage(topicId: string, project: string): string {
  validateProjectName(project);
  const message: RegisterMessage = { p: 'hcs-2', op: 'register', t_id: topicId, m: REGISTRY_ENTRY_PREFIX + project };
  return canonicalJsonCompact(RegisterMessageSchema.parse(message));
}

export type Parsed<T> = { valid: true; value: T } | { valid: false; reason: string };

function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.length ? issue.path.join('.') + ': ' : ''}${issue.message}` : 'invalid';
}

function parseWith<T>(schema: z.ZodType<T>, text: string): Parsed<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { valid: false, reason: 'not JSON' };
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? { valid: true, value: parsed.data } : { valid: false, reason: describeIssue(parsed.error) };
}

/** Parse and validate a proof read back from a topic */
export function parseProof(text: string): Parsed<ProofMessage> {
  return parseWith(ProofMessageSchema, text);
}

/** Parse and validate an HCS-2 register message read back from the registry */
export function parseRegister(text: string): Parsed<RegisterMessage> {
  return parseWith(RegisterMessageSchema, text);
}
