// src/scan/report.ts
//
// Human-readable output for `apix scan`. Machine output is the ScanResult
// itself, printed with --json.

import chalk from 'chalk';
import { Finding, ScanResult, Severity } from './types';

const LABEL: Record<Severity, string> = {
  blocker: chalk.red.bold('BLOCKER'),
  warning: chalk.yellow.bold('WARNING'),
  info: chalk.cyan('INFO   '),
};

function location(finding: Finding): string {
  if (!finding.file) return '';
  return chalk.gray(finding.line ? `${finding.file}:${finding.line}` : finding.file);
}

export function formatScan(result: ScanResult): string {
  const out: string[] = [];
  const { blocker, warning, info } = result.summary;
  out.push(chalk.bold(`\nAPIX scan · ${result.filesScanned} files${result.gitHistoryChecked ? ' + git history' : ''}`));

  if (result.findings.length === 0) {
    out.push(chalk.green('✔ No leaked keys or known Hedera mistakes found.'));
    return out.join('\n');
  }

  for (const finding of result.findings) {
    out.push('');
    out.push(`${LABEL[finding.severity]}  ${chalk.bold(finding.title)}  ${location(finding)}`);
    out.push(`  ${finding.message}`);
    if (finding.evidence) out.push(chalk.gray(`  > ${finding.evidence}`));
    out.push(chalk.green(`  Fix: ${finding.fix}`));
    out.push(chalk.gray(`  rule: ${finding.rule}`));
  }

  out.push('');
  const parts = [
    blocker ? chalk.red(`${blocker} blocker${blocker === 1 ? '' : 's'}`) : null,
    warning ? chalk.yellow(`${warning} warning${warning === 1 ? '' : 's'}`) : null,
    info ? chalk.cyan(`${info} info`) : null,
  ].filter(Boolean);
  out.push(chalk.bold(`Result: ${parts.join(' · ')}`));
  if (blocker) out.push(chalk.gray('Blockers must be fixed before mainnet. Silence a reviewed line with an "apix-ignore" comment.'));
  return out.join('\n');
}
