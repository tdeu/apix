// src/verify/report.ts
//
// Human-readable output for `apix verify`: the findings grouped by step (Code,
// Map, Chain) in the same per-finding format the other commands use, then one
// verdict line. Machine output is verifyJson(result) (--json).

import chalk from 'chalk';
import { Finding, Severity } from '../scan/types';
import { acceptedBlockerLines, legacyNotice } from '../scan/allowlist';
import { ValidationError } from '../map/parse';
import { VerifyResult } from './index';

const LABEL: Record<Severity, string> = {
  blocker: chalk.red.bold('BLOCKER'),
  warning: chalk.yellow.bold('WARNING'),
  info: chalk.cyan('INFO   '),
};

function findingBlock(finding: Finding): string[] {
  const where = finding.file ? chalk.gray(finding.line ? `${finding.file}:${finding.line}` : finding.file) : '';
  const out = [`${LABEL[finding.severity]}  ${chalk.bold(finding.title)}  ${where}`.trimEnd(), `  ${finding.message}`];
  if (finding.evidence) out.push(chalk.gray(`  > ${finding.evidence}`));
  out.push(chalk.green(`  Fix: ${finding.fix}`));
  out.push(chalk.gray(`  rule: ${finding.rule} · id: ${finding.id}`));
  return out;
}

function errorBlock(error: ValidationError): string[] {
  const where = error.line ? chalk.gray(`apix.yaml:${error.line}${error.col ? `:${error.col}` : ''}`) : '';
  return [`${chalk.red.bold('INVALID')}  ${error.message}  ${where}`.trimEnd()];
}

function section(title: string, lines: string[], emptyNote: string): string[] {
  const out = [chalk.bold.underline(title)];
  out.push(...(lines.length ? lines : [chalk.green(`  ${emptyNote}`)]));
  return out;
}

export function formatVerify(result: VerifyResult): string {
  const out: string[] = [chalk.bold('\nAPIX verify')];

  // Code
  const codeLines = result.scan.findings.flatMap(findingBlock);
  out.push('', ...section('Code', codeLines, '✔ No leaked keys or known Hedera mistakes.'));

  // Map
  const mapLines: string[] = [];
  if (result.map.present) {
    const { result: m } = result.map;
    if (!m.valid) mapLines.push(...m.errors.flatMap(errorBlock));
    else mapLines.push(...m.findings.flatMap(findingBlock));
  } else {
    mapLines.push(...result.map.findings.flatMap(findingBlock));
  }
  out.push('', ...section('Map', mapLines, '✔ The map is coherent and raises no authority concerns.'));

  // Chain
  const chainLines: string[] = [];
  if (!result.check.ran) {
    chainLines.push(chalk.gray(`  Skipped: ${result.check.skipped}.`));
  } else if ('error' in result.check) {
    chainLines.push(`${LABEL.blocker}  ${chalk.bold('The chain check could not run')}`, `  ${result.check.error}`, chalk.green('  Fix: Try again; the mirror node may be busy.'));
  } else if (result.check.outcome.kind === 'checked') {
    chainLines.push(...result.check.outcome.result.findings.flatMap(findingBlock));
  }
  const chainEmpty = result.check.ran ? '✔ The chain matches the map.' : '';
  out.push('', ...section('Chain', chainLines, chainEmpty));

  // Verdict
  const { verdict } = result;
  const warnings = verdict.warnings ? ` · ${verdict.warnings} warning${verdict.warnings === 1 ? '' : 's'}` : '';
  out.push('');
  if (verdict.verified) {
    out.push(chalk.green.bold(`Verified: no blockers${warnings}`));
  } else {
    const b = verdict.blockers;
    out.push(chalk.red.bold(`Not verified: ${b.total} blocker${b.total === 1 ? '' : 's'} (${b.code} code, ${b.map} map, ${b.chain} chain)${warnings}`));
  }
  for (const line of acceptedBlockerLines(result.accepted ?? [])) out.push(chalk.yellow(line));
  const legacy = legacyNotice(result.scan.legacyAllowlistEntries ?? []);
  if (legacy) out.push(chalk.gray(legacy));
  return out.join('\n');
}
