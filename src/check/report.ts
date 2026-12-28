// src/check/report.ts
//
// Human-readable output for `apix check`. Machine output is the CheckResult
// (--json) or the canonical artifact (--write).

import chalk from 'chalk';
import { Finding, Severity } from '../scan/types';
import { CheckOutcome } from './index';
import { acceptanceFooter } from '../scan/allowlist';

const LABEL: Record<Severity, string> = {
  blocker: chalk.red.bold('BLOCKER'),
  warning: chalk.yellow.bold('WARNING'),
  info: chalk.cyan('INFO   '),
};

function finding(f: Finding): string[] {
  const loc = f.line ? chalk.gray(`${f.file}:${f.line}`) : '';
  return [
    '',
    `${LABEL[f.severity]}  ${chalk.bold(f.title)}  ${loc}`,
    `  ${f.message}`,
    chalk.green(`  Fix: ${f.fix}`),
    chalk.gray(`  rule: ${f.rule} · id: ${f.id}`),
  ];
}

export function formatCheck(outcome: CheckOutcome): string {
  if (outcome.kind === 'invalid-map') {
    const out = [chalk.bold(`\nAPIX check · ${outcome.map}`), chalk.red(`✖ The map is not valid, so nothing was checked against the chain (${outcome.errors.length} problem${outcome.errors.length === 1 ? '' : 's'}):`)];
    for (const error of outcome.errors) out.push(`  ${chalk.red('•')} ${error.message}${error.line ? chalk.gray(` ${outcome.map}:${error.line}`) : ''}`);
    out.push('', chalk.gray('Run `apix map validate` to fix the map first.'));
    return out.join('\n');
  }

  const { result } = outcome;
  const { blocker, warning, info } = result.summary;
  const out: string[] = [];
  const coverage = `${result.checked.tokens} token${result.checked.tokens === 1 ? '' : 's'}, ${result.checked.contracts} contract${result.checked.contracts === 1 ? '' : 's'} on ${result.network}`;
  out.push(chalk.bold(`\nAPIX check · ${result.map} · ${coverage}`));
  if (result.reads.failed > 0) out.push(chalk.yellow(`${result.reads.failed} chain read${result.reads.failed === 1 ? '' : 's'} failed: those keys could not be verified (reported below).`));
  if (result.notOnNetwork.length) out.push(chalk.gray(`Not on ${result.network} (not checked): ${result.notOnNetwork.join(', ')}.`));

  const footer = acceptanceFooter(result.suppressed, result.staleAllowlistEntries).map(line => chalk.gray(line));
  if (result.findings.length === 0) {
    out.push(chalk.green(`✔ The chain matches the map on ${result.network}.`), ...footer);
    return out.join('\n');
  }
  for (const f of result.findings) out.push(...finding(f));

  out.push('');
  const parts = [
    blocker ? chalk.red(`${blocker} blocker${blocker === 1 ? '' : 's'}`) : null,
    warning ? chalk.yellow(`${warning} warning${warning === 1 ? '' : 's'}`) : null,
    info ? chalk.cyan(`${info} info`) : null,
  ].filter(Boolean);
  out.push(chalk.bold(`Result: ${parts.join(' · ')}`));
  out.push(...footer);
  if (blocker) out.push(chalk.gray('Blockers mean the chain does not match the map. Fix the chain or the map before mainnet.'));
  return out.join('\n');
}
