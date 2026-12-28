// src/scan/report.ts
//
// Human-readable output for `apix scan`. Machine output is the ScanResult
// itself (--json) or SARIF (--sarif).

import chalk from 'chalk';
import { Finding, ScanResult, Severity } from './types';
import { ALLOWLIST_PATH, acceptedBlockers, acceptedBlockerLines, legacyNotice } from './allowlist';

const LABEL: Record<Severity, string> = {
  blocker: chalk.red.bold('BLOCKER'),
  warning: chalk.yellow.bold('WARNING'),
  info: chalk.cyan('INFO   '),
};

function location(finding: Finding): string {
  if (!finding.file) return '';
  return chalk.gray(finding.line ? `${finding.file}:${finding.line}` : finding.file);
}

export function coverageLine(result: ScanResult): string {
  const { filesFound, filesScanned, skipped, truncated, limits } = result.coverage;
  const parts = [`scanned ${filesScanned} of ${filesFound} files`];
  const tooLarge = skipped.filter(s => s.reason === 'too-large').length;
  const unreadable = skipped.filter(s => s.reason === 'unreadable').length;
  if (tooLarge) parts.push(`${tooLarge} skipped (over ${Math.round(limits.maxFileBytes / 1024)} KB)`);
  if (unreadable) parts.push(`${unreadable} unreadable`);
  if (truncated) parts.push(`stopped at the ${limits.maxFiles}-file limit`);
  if (result.gitHistoryChecked) parts.push(result.gitHistoryShallow ? 'git history checked (shallow clone: recent commits only)' : 'git history checked');
  return parts.join(' · ');
}

export function formatScan(result: ScanResult): string {
  const out: string[] = [];
  const { blocker, warning, info } = result.summary;
  out.push(chalk.bold(`\nAPIX scan · ${coverageLine(result)}`));
  if (result.coverage.truncated || result.coverage.skipped.length) {
    out.push(chalk.yellow('This scan is partial: files it did not read can still hold problems (see coverage.skipped in --json).'));
  }

  if (result.findings.length === 0) {
    out.push(chalk.green('✔ No leaked keys or known Hedera mistakes found in the files scanned.'));
  }

  for (const finding of result.findings) {
    out.push('');
    out.push(`${LABEL[finding.severity]}  ${chalk.bold(finding.title)}  ${location(finding)}`);
    out.push(`  ${finding.message}`);
    if (finding.evidence) out.push(chalk.gray(`  > ${finding.evidence}`));
    out.push(chalk.green(`  Fix: ${finding.fix}`));
    out.push(chalk.gray(`  rule: ${finding.rule} · id: ${finding.id}`));
  }

  out.push('');
  if (result.findings.length) {
    const parts = [
      blocker ? chalk.red(`${blocker} blocker${blocker === 1 ? '' : 's'}`) : null,
      warning ? chalk.yellow(`${warning} warning${warning === 1 ? '' : 's'}`) : null,
      info ? chalk.cyan(`${info} info`) : null,
    ].filter(Boolean);
    out.push(chalk.bold(`Result: ${parts.join(' · ')}`));
  }
  const accepted = result.suppressed.filter(s => s.by === 'allowlist').length;
  const inline = result.suppressed.filter(s => s.by === 'inline').length;
  if (accepted || inline) {
    out.push(chalk.gray(`Not counted: ${accepted} accepted in ${ALLOWLIST_PATH}, ${inline} warning/info silenced with apix-ignore.`));
  }
  for (const line of acceptedBlockerLines(acceptedBlockers(result.suppressed))) out.push(chalk.yellow(line));
  const legacy = legacyNotice(result.legacyAllowlistEntries ?? []);
  if (legacy) out.push(chalk.gray(legacy));
  if (result.staleAllowlistEntries.length) {
    out.push(chalk.gray(`${result.staleAllowlistEntries.length} allow-list entr${result.staleAllowlistEntries.length === 1 ? 'y matches' : 'ies match'} nothing any more and can be removed.`));
  }
  if (blocker) {
    out.push(chalk.gray(`Blockers must be fixed before mainnet. To accept one after review: apix accept <id> --reason "...", then commit ${ALLOWLIST_PATH} in a reviewed pull request.`));
  }
  return out.join('\n');
}
