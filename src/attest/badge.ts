// src/attest/badge.ts
//
// The README badge for a project's latest proof (APIX-46): a static
// shields.io image (no server of ours), linked to the proof's message on
// HashScan. The badge says "verified" only when the latest proof is a pass
// that anyone can reproduce (trust reproducible, or attested later, APIX-97),
// and only for a network the proof's chain check ran on. A fail, a
// self-reported pass, a pass that did not check the badge's network, an
// invalid latest message or a topic a reader should not trust gets no badge,
// and the reason says why.
//
// The README block sits between two markers and is replaced in place, the
// rest of the file left byte-identical (same approach as the rules file in
// src/agent-rules/rules-file.ts).

import * as fs from 'fs';
import * as path from 'path';
import { MirrorClient } from '../adapters/hedera/mirror';
import { loadMap } from '../map/parse';
import { NetworkName } from '../map/schema';
import { ProofMessage, TrustLevel } from './format';
import { ProofError } from './git';
import { hashscanMessage } from './links';
import { listProofs, ListedProof, ProofList } from './read';
import { consensusDate } from './report';

export const BADGE_BEGIN = '<!-- apix:badge -->';
export const BADGE_END = '<!-- /apix:badge -->';

/** Trust levels a badge may say "verified" for */
const BADGE_TRUST: readonly TrustLevel[] = ['reproducible', 'attested'];

export interface Badge {
  /** The Markdown to paste: [![alt](image)](link) */
  markdown: string;
  image: string;
  /** HashScan page of the proof's message */
  link: string;
  alt: string;
  label: string;
  message: string;
}

export type BadgeResult =
  | { qualifies: true; badge: Badge }
  | { qualifies: false; reason: string };

/** The facts a badge is built from: one proof and where it sits on HCS */
export interface BadgeProof {
  proof: ProofMessage;
  sequence: number;
  consensusTimestamp: string;
  network: NetworkName;
}

/**
 * One shields.io static-badge path segment: "-" and "_" are separators there,
 * so they are doubled to show literally; then everything is percent-encoded
 * (spaces become %20, "·" becomes %C2%B7).
 */
export function shieldsSegment(text: string): string {
  return encodeURIComponent(text.replace(/-/g, '--').replace(/_/g, '__'));
}

export function shieldsBadgeUrl(label: string, message: string, color: string): string {
  return `https://img.shields.io/badge/${shieldsSegment(label)}-${shieldsSegment(message)}-${shieldsSegment(color)}`;
}

/** Markdown image alt text cannot hold an unescaped bracket */
function escapeAlt(text: string): string {
  return text.replace(/[\\[\]]/g, m => '\\' + m);
}

function blockers(proof: ProofMessage): number {
  return proof.summary.scan.blocker + proof.summary.map.blocker + Object.values(proof.summary.check).reduce((n, c) => n + (c?.blocker ?? 0), 0);
}

/** The badge for one proof, or why it gets none */
export function badgeFor({ proof, sequence, consensusTimestamp, network }: BadgeProof): BadgeResult {
  const date = consensusDate(consensusTimestamp).slice(0, 10);
  const which = `proof #${sequence} (${date})`;
  if (proof.result !== 'pass') {
    return { qualifies: false, reason: `the latest ${which} is a FAIL with ${blockers(proof)} blocker(s). A failing proof gets no badge: fix the blockers, commit, and publish again.` };
  }
  if (!proof.networks.includes(network)) {
    const checked = proof.networks.length ? `it checked ${proof.networks.join(', ')}` : 'it checked no network';
    return { qualifies: false, reason: `the latest ${which} passed, but the chain was not checked on ${network} (${checked}). A badge for ${network} needs a proof whose chain check ran on ${network}: publish again with \`apix proof publish --network ${network}\` and a map that declares ${network}.` };
  }
  if (!BADGE_TRUST.includes(proof.trust)) {
    return { qualifies: false, reason: `the latest ${which} is a pass but ${proof.trust}: it was published from uncommitted changes, so nobody else can reproduce it. Only a reproducible proof gets a badge: commit, and publish again from a clean tree.` };
  }
  const label = 'APIX';
  const message = `verified · ${network}`;
  const image = shieldsBadgeUrl(label, message, 'green');
  const link = hashscanMessage(network, consensusTimestamp);
  const alt = `APIX verified on ${network}, proof #${sequence} of ${date}`;
  return { qualifies: true, badge: { markdown: `[![${escapeAlt(alt)}](${image})](${link})`, image, link, alt, label, message } };
}

/**
 * The badge for a topic's latest message. That message must be a valid proof
 * (an invalid one is not skipped for an older pass), and the topic must carry
 * none of the flags a reader should know about (no submit key, admin key,
 * deleted, memo). A topic with no message at all is a ProofError (exit 2).
 */
export function latestBadge(list: ProofList, network: NetworkName): { latest: ListedProof; result: BadgeResult } {
  const latest = list.proofs[list.proofs.length - 1];
  if (!latest) {
    throw new ProofError(`Topic ${list.topic.topicId} on ${network} has no proof yet: run \`apix proof publish --network ${network}\` first.`);
  }
  if (list.truncated) {
    // The pages read are the oldest ones: the last of them is not the latest proof.
    throw new ProofError(`Topic ${list.topic.topicId} has more messages than were read, so its latest proof is unknown. Nothing was written.`);
  }
  if (list.flags.length) {
    return { latest, result: { qualifies: false, reason: `topic ${list.topic.topicId} cannot back a badge: ${list.flags.join('; ')}.` } };
  }
  if (!latest.parsed.valid) {
    return { latest, result: { qualifies: false, reason: `the latest message on topic ${list.topic.topicId} (#${latest.sequence}) is not a valid APIX proof (${latest.parsed.reason}).` } };
  }
  return { latest, result: badgeFor({ proof: latest.parsed.value, sequence: latest.sequence, consensusTimestamp: latest.consensusTimestamp, network }) };
}

// --- the command flow ---

export interface BadgeOptions {
  /** --network; default: the only network with a proof topic in apix.yaml */
  network?: NetworkName;
  /** --topic; default: proof.topic.<network> from apix.yaml */
  topic?: string;
  /** --readme: write the block into README.md in the directory */
  readme?: boolean;
  /** Injected for tests; default the network's public mirror node */
  mirror?: (network: NetworkName) => MirrorClient;
}

export interface BadgeOutcome {
  network: NetworkName;
  list: ProofList;
  latest: ListedProof;
  result: BadgeResult;
  /** Set with --readme: the block added, replaced or (no badge) removed */
  readme?: { file: string; action: ReadmeAction };
  /** 0 = badge; 1 = the latest proof gets no badge (the reason says why) */
  exitCode: 0 | 1;
}

/** The topic and network to read, from the options and apix.yaml */
function resolveTopic(dir: string, options: BadgeOptions): { network: NetworkName; topicId: string } {
  if (options.topic !== undefined && !/^\d+\.\d+\.\d+$/.test(options.topic)) {
    throw new ProofError(`--topic must be a topic id like 0.0.1234, not "${options.topic}".`);
  }
  if (options.topic && options.network) return { network: options.network, topicId: options.topic };
  if (options.topic) throw new ProofError('With --topic, also pass --network (testnet or mainnet).');
  const loaded = loadMap(dir);
  if (!loaded.found) throw new ProofError(`No apix.yaml in ${dir}, so there is no proof topic to read: pass --network and --topic.`);
  if (!loaded.map || loaded.errors.length) throw new ProofError(`${loaded.rel} is not valid: fix it (\`apix map validate\`), or pass --network and --topic.`);
  const topics = loaded.map.proof?.topic ?? {};
  let network = options.network;
  if (!network) {
    const named = (Object.keys(topics) as NetworkName[]).filter(n => topics[n]);
    if (named.length !== 1) {
      throw new ProofError(named.length ? `${loaded.rel} has proof topics for ${named.join(' and ')}: pass --network.` : `${loaded.rel} has no proof topic: run \`apix proof init --network testnet\`, or pass --network and --topic.`);
    }
    network = named[0];
  }
  const topicId = topics[network];
  if (!topicId) throw new ProofError(`${loaded.rel} has no proof topic for ${network}: run \`apix proof init --network ${network}\`, or pass --topic.`);
  return { network, topicId };
}

/**
 * apix proof badge: read the latest proof on the project's topic (public
 * mirror reads, no keys) and give its badge, or why there is none. With
 * readme, write the block into README.md when the badge qualifies, and remove
 * an existing block when it does not (an old badge would claim a verification
 * that is no longer the latest).
 */
export async function proofBadge(dir: string, options: BadgeOptions = {}): Promise<BadgeOutcome> {
  const { network, topicId } = resolveTopic(dir, options);
  const readmeFile = path.join(dir, 'README.md');
  if (options.readme && !fs.existsSync(readmeFile)) throw new ProofError(`--readme: there is no README.md in ${path.resolve(dir)}. Nothing was read or written.`);
  const mirror = (options.mirror ?? (n => new MirrorClient({ network: n })))(network);
  const list = await listProofs(mirror, topicId);
  const { latest, result } = latestBadge(list, network);
  let readme: BadgeOutcome['readme'];
  if (options.readme) {
    const existing = fs.readFileSync(readmeFile, 'utf8');
    const { content, action } = result.qualifies ? mergeBadgeBlock(existing, result.badge.markdown) : removeBadgeBlock(existing);
    if (action !== 'unchanged') fs.writeFileSync(readmeFile, content);
    readme = { file: 'README.md', action };
  }
  return { network, list, latest, result, readme, exitCode: result.qualifies ? 0 : 1 };
}

// --- README block ---

export type ReadmeAction = 'added' | 'replaced' | 'removed' | 'unchanged';

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;

/** Offset just past the line that ends the first heading (ATX or setext, outside code fences), or null */
function afterFirstHeading(text: string): number | null {
  let offset = 0;
  let fence: string | null = null;
  let previousIsText = false;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(offset, end).replace(/\r?\n$/, '');
    const opener = FENCE.exec(line);
    if (fence) {
      if (opener && opener[1][0] === fence[0] && opener[1].length >= fence.length) fence = null;
      previousIsText = false;
    } else if (opener) {
      fence = opener[1];
      previousIsText = false;
    } else if (ATX_HEADING.test(line) || (previousIsText && SETEXT_UNDERLINE.test(line))) {
      return end;
    } else {
      previousIsText = line.trim() !== '';
    }
    offset = end;
  }
  return null;
}

/** Where the badge block is, from its first marker to just past its last, or null; refuses a lone marker or two blocks */
function findBadgeBlock(readme: string): { begin: number; end: number } | null {
  const begin = readme.indexOf(BADGE_BEGIN);
  const end = readme.indexOf(BADGE_END);
  if (begin === -1 && end === -1) return null;
  if (begin === -1 || end === -1 || end < begin) {
    throw new ProofError(`README.md has one badge marker without the other (${BADGE_BEGIN} … ${BADGE_END}): fix or remove it by hand. Nothing was written.`);
  }
  if (readme.indexOf(BADGE_BEGIN, begin + 1) !== -1 || readme.indexOf(BADGE_END, end + 1) !== -1) {
    throw new ProofError('README.md has more than one badge block: keep one. Nothing was written.');
  }
  return { begin, end: end + BADGE_END.length };
}

/**
 * README text without the badge block: exactly the markers and what is
 * between them go, every other byte stays (the blank lines around it too).
 */
export function removeBadgeBlock(readme: string): { content: string; action: 'removed' | 'unchanged' } {
  const found = findBadgeBlock(readme);
  if (!found) return { content: readme, action: 'unchanged' };
  return { content: readme.slice(0, found.begin) + readme.slice(found.end), action: 'removed' };
}

/**
 * README text with the badge block added under the first heading (at the top
 * when there is none), or replaced in place when the markers are already
 * there. Every byte outside the block is kept; the file's line endings are
 * used for the lines added.
 */
export function mergeBadgeBlock(readme: string, markdown: string): { content: string; action: ReadmeAction } {
  const eol = readme.includes('\r\n') ? '\r\n' : '\n';
  const block = `${BADGE_BEGIN}${eol}${markdown}${eol}${BADGE_END}`;
  const found = findBadgeBlock(readme);
  if (found) {
    const content = readme.slice(0, found.begin) + block + readme.slice(found.end);
    return { content, action: content === readme ? 'unchanged' : 'replaced' };
  }
  const at = afterFirstHeading(readme);
  if (at === null) {
    return { content: readme === '' ? block + eol : block + eol + eol + readme, action: 'added' };
  }
  const head = readme.slice(0, at);
  const rest = readme.slice(at);
  const lead = head.endsWith('\n') ? eol : eol + eol;
  const tail = rest === '' || rest.startsWith('\n') || rest.startsWith('\r\n') ? eol : eol + eol;
  return { content: head + lead + block + tail + rest, action: 'added' };
}
