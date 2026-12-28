// src/map/report.ts
//
// Human-readable output for `apix map validate`. Machine output is the
// MapValidateResult itself (--json).

import chalk from 'chalk';
import { Finding, Severity } from '../scan/types';
import { MapValidateResult } from './index';
import { ValidationError } from './parse';
import { acceptanceFooter } from '../scan/allowlist';

const LABEL: Record<Severity, string> = {
  blocker: chalk.red.bold('BLOCKER'),
  warning: chalk.yellow.bold('WARNING'),
  info: chalk.cyan('INFO   '),
};

function place(error: ValidationError, mapFile: string): string {
  if (!error.line) return '';
  return chalk.gray(` ${mapFile}:${error.line}${error.col ? `:${error.col}` : ''}`);
}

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

export function formatMapValidate(result: MapValidateResult): string {
  const out: string[] = [];
  if (!result.valid) {
    out.push(chalk.bold(`\nAPIX map · ${result.map}`));
    out.push(chalk.red(`✖ The map is not valid (${result.errors.length} problem${result.errors.length === 1 ? '' : 's'}):`));
    for (const error of result.errors) {
      out.push(`  ${chalk.red('•')} ${error.message}${place(error, result.map)}`);
    }
    out.push('');
    out.push(chalk.gray('Fix these and run `apix map validate` again. Nothing was checked against the chain.'));
    return out.join('\n');
  }

  const { blocker, warning, info } = result.summary;
  out.push(chalk.bold(`\nAPIX map · ${result.map} · valid`));
  const footer = acceptanceFooter(result.suppressed, result.staleAllowlistEntries).map(line => chalk.gray(line));
  if (result.findings.length === 0) {
    out.push(chalk.green('✔ No authority problems found in the map.'), ...footer);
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
  if (blocker) out.push(chalk.gray('Blockers must be fixed before mainnet. To accept one after review: apix accept <id> --reason "...".'));
  return out.join('\n');
}
