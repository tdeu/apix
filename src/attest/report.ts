// src/attest/report.ts
//
// Text output of `apix proof init | publish | list | badge`. Public data only: ids,
// hashes, counts and links; never a key.

import chalk from 'chalk';
import { NetworkName } from '../map/schema';
import type { BadgeResult, ReadmeAction } from './badge';
import { hashscanMessage } from './links';
import type { InitOutcome, PublishOutcome, PublishReceipt } from './publish';
import { ListedProof, ProofList, RegistryList } from './read';

/** 1791984298.930227104 -> 2026-10-04T12:04:58Z */
export function consensusDate(timestamp: string): string {
  const seconds = Number(timestamp.split('.')[0]);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') : timestamp;
}

function receiptLines(receipt: PublishReceipt): string[] {
  return [
    `  transaction ${receipt.transactionId}`,
    `  consensus   ${receipt.consensusTimestamp} (${consensusDate(receipt.consensusTimestamp)})`,
    `  HashScan    ${receipt.transactionUrl}`,
  ];
}

export function formatInit(out: InitOutcome, network: NetworkName): string {
  const lines: string[] = [];
  if (out.topic) {
    lines.push(chalk.green(`✅ Proof topic ${out.topicId} created on ${network} for "${out.project}" (confirmed on the mirror node)`));
    lines.push('  submit key  your operator key: only this project can post');
    lines.push('  admin key   none: nobody can change or delete this topic, ever');
    lines.push(...receiptLines(out.topic));
    lines.push(`  topic       ${out.topic.topicUrl}`);
  } else {
    lines.push(`Proof topic ${out.topicId} (already in apix.yaml) on ${network}`);
  }
  lines.push(chalk.green(`✅ Registered in the APIX registry ${out.registration.topicId} (message ${out.registration.sequenceNumber})`));
  lines.push(...receiptLines(out.registration));
  lines.push('');
  lines.push(`Saved in ${out.mapFile} under proof.topic.${network}. Commit it, then run \`apix proof publish --network ${network}\`.`);
  return lines.join('\n');
}

/** The badge part of `proof publish` and `proof badge`: the Markdown, or why there is none */
export function formatBadgeResult(result: BadgeResult): string {
  if (!result.qualifies) return chalk.yellow(`No badge: ${result.reason}`);
  return [
    'README badge (`apix proof badge --readme` writes it into README.md):',
    '',
    result.badge.markdown,
  ].join('\n');
}

export function formatBadge(list: ProofList, latest: ListedProof, result: BadgeResult, network: NetworkName, readme?: { file: string; action: ReadmeAction }): string {
  const lines = [
    `Latest proof on topic ${list.topic.topicId} (${network}): #${latest.sequence}, ${consensusDate(latest.consensusTimestamp)}`,
    `  HashScan    ${hashscanMessage(network, latest.consensusTimestamp)}`,
    '',
  ];
  if (!result.qualifies) {
    lines.push(formatBadgeResult(result));
    if (readme) {
      lines.push(readme.action === 'removed'
        ? chalk.yellow(`${readme.file}: badge block removed (markers included), since it no longer shows the latest verification. The rest of the file is unchanged.`)
        : `${readme.file} has no badge block: not changed.`);
    }
    return lines.join('\n');
  }
  lines.push(result.badge.markdown);
  if (readme) {
    const done = { added: 'added under the first heading', replaced: 'replaced', removed: 'removed', unchanged: 'already up to date, not changed' }[readme.action];
    lines.push('', chalk.green(`✅ ${readme.file}: badge block ${done}.`));
  }
  return lines.join('\n');
}

export function formatPublish(out: PublishOutcome, network: NetworkName, badge?: BadgeResult): string {
  const { proof, receipt, verify } = out;
  const b = verify.verdict.blockers;
  const head = proof.result === 'pass'
    ? chalk.green(`✅ Proof published: PASS (${proof.trust})`) + acceptedNote(proof.accepted)
    : chalk.red(`❌ Proof published: FAIL, ${b.total} blocker(s) (code ${b.code}, map ${b.map}, chain ${b.chain}). The failing result is on HCS too.`);
  const lines = [
    head,
    `  project     ${proof.project}`,
    `  commit      ${proof.commit}${proof.dirty ? chalk.yellow(' + uncommitted changes (self-reported)') : ''}`,
    ...(proof.repo ? [`  repo        ${proof.repo}`] : []),
    `  networks    ${proof.networks.length ? proof.networks.join(', ') : `none (the chain was not checked: ${verify.check.ran ? '' : verify.check.skipped})`}`,
    `  map         ${proof.map ?? 'none'}`,
    `  findings    ${proof.findings}`,
    `  message     #${receipt.sequenceNumber} on topic ${receipt.topicId} (${Buffer.byteLength(out.text)} bytes, confirmed on the mirror node)`,
    ...receiptLines(receipt),
    `  topic       ${receipt.topicUrl}`,
    `  proof       ${hashscanMessage(network, receipt.consensusTimestamp)} (message #${receipt.sequenceNumber})`,
    '',
    proof.trust === 'reproducible'
      ? `Anyone can reproduce it: check out ${proof.commit.slice(0, 12)}, run \`apix verify --network ${network}\`, and compare (docs/proof.md).`
      : 'Self-reported: it describes files that are not in any commit, so nobody else can reproduce it.',
  ];
  if (badge) lines.push('', formatBadgeResult(badge));
  return lines.join('\n');
}

/** ", 1 blocker accepted" when a proof counts accepted blockers (APIX-74) */
export function acceptedNote(accepted: number | undefined): string {
  return accepted ? chalk.yellow(`, ${accepted} blocker${accepted === 1 ? '' : 's'} accepted`) : '';
}

export function formatProofList(list: ProofList, network: NetworkName): string {
  const lines = [`Proof topic ${list.topic.topicId} on ${network}, memo "${list.topic.memo}": ${list.proofs.length} message(s)`];
  for (const flag of list.flags) lines.push(chalk.yellow(`  ⚠️  ${flag}`));
  for (const p of list.proofs) {
    const at = consensusDate(p.consensusTimestamp);
    if (!p.parsed.valid) {
      lines.push(chalk.red(`  #${p.sequence}  ${at}  INVALID: ${p.parsed.reason}`) + chalk.gray(`  (paid by ${p.payer})`));
      continue;
    }
    const v = p.parsed.value;
    const result = (v.result === 'pass' ? chalk.green('PASS') : chalk.red('FAIL')) + acceptedNote(v.accepted);
    const blockers = v.summary.scan.blocker + v.summary.map.blocker + Object.values(v.summary.check).reduce((n, c) => n + (c?.blocker ?? 0), 0);
    lines.push(`  #${p.sequence}  ${at}  ${result}  ${v.trust}  ${v.project}@${v.commit.slice(0, 12)}  ${blockers} blocker(s)  networks: ${v.networks.join(', ') || 'none'}  apix ${v.apix}`);
  }
  if (list.truncated) lines.push(chalk.yellow('  … more messages than were read; use the mirror node for the full history.'));
  lines.push(`  ${'https://hashscan.io/' + network + '/topic/' + list.topic.topicId}`);
  return lines.join('\n');
}

export function formatRegistryList(list: RegistryList, network: NetworkName): string {
  const lines = [
    `APIX registry ${list.registryId} on ${network}: ${list.entries.length} entr${list.entries.length === 1 ? 'y' : 'ies'}`,
    chalk.gray('  Entries are self-claimed: anyone can register. Each one is checked against its topic below.'),
  ];
  for (const e of list.entries) {
    if (!e.valid) {
      lines.push(chalk.red(`  #${e.sequence}  INVALID: ${e.reason}`) + chalk.gray(`  (registered by ${e.payer})`));
      continue;
    }
    lines.push(`  #${e.sequence}  ${e.project}  topic ${e.topicId}  registered by ${e.payer}  ${consensusDate(e.consensusTimestamp)}`);
    for (const flag of e.flags) lines.push(chalk.yellow(`      ⚠️  ${flag}`));
  }
  if (list.truncated) lines.push(chalk.yellow('  … more entries than were read.'));
  lines.push(`  https://hashscan.io/${network}/topic/${list.registryId}`);
  return lines.join('\n');
}
