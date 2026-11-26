// src/action/run.ts
//
// The entry the GitHub Action calls: runs scan + map validate + check (per
// requested network), posts ONE sticky comment covering all three, writes the
// gate outputs, and exits 0/1. Blockers from any of the three fail the check;
// an unreachable mirror node fails closed. Posting the comment never changes
// the verdict (reporting must not hide or invent a failure).
//
//   node dist/action/run.js [combined-output.json]
//
// Env: APIX_DIR, APIX_NETWORKS (comma list, default testnet), APIX_FAIL_ON
// (blocker|warning), APIX_SARIF (scan SARIF path), APIX_COMMENT (true|false).

import * as fs from 'fs';
import { runScan } from '../scan';
import { toSarif } from '../scan/sarif';
import { validateMap } from '../map';
import { findMapFile } from '../map/parse';
import { runCheck, CheckOutcome } from '../check';
import { NetworkName } from '../chain/adapter';
import { maskSecrets } from '../utils/secrets';
import { upsertComment } from './comment';
import { Combined, CheckRun, CI_MARKER, combinedVerdict, renderCombinedComment } from './combined';

function parseNetworks(raw: string | undefined): string[] {
  return (raw ?? 'testnet').split(',').map(s => s.trim()).filter(Boolean);
}

export async function buildCombined(dir: string, networks: string[], failOn: 'blocker' | 'warning', sarifPath?: string): Promise<Combined> {
  let scan: Combined['scan'];
  try {
    scan = runScan(dir);
    if (sarifPath && 'findings' in scan) fs.writeFileSync(sarifPath, JSON.stringify(toSarif(scan, 'action'), null, 2) + '\n');
  } catch (error) {
    scan = { error: maskSecrets((error as Error).message) };
  }

  const mapPresent = findMapFile(dir) !== null;
  const map = mapPresent ? validateMap(dir) : undefined;

  const checks: CheckRun[] = [];
  if (map?.valid) {
    for (const network of networks) {
      if (network !== 'testnet' && network !== 'mainnet') {
        checks.push({ network: network as NetworkName, error: `"${network}" is not testnet or mainnet` });
        continue;
      }
      try {
        const outcome: CheckOutcome = await runCheck(dir, network);
        checks.push({ network, outcome });
      } catch (error) {
        checks.push({ network, error: maskSecrets((error as Error).message) });
      }
    }
  }

  return { scan, mapPresent, map, checks, failOn };
}

async function main(): Promise<void> {
  const dir = process.env.APIX_DIR || '.';
  const networks = parseNetworks(process.env.APIX_NETWORKS);
  const failOn = process.env.APIX_FAIL_ON === 'warning' ? 'warning' : 'blocker';
  const sarifPath = process.env.APIX_SARIF || undefined;
  const outFile = process.argv[2];

  const combined = await buildCombined(dir, networks, failOn, sarifPath);
  const verdict = combinedVerdict(combined);
  const body = renderCombinedComment(combined, verdict);

  if (outFile) fs.writeFileSync(outFile, JSON.stringify(combined, null, 2) + '\n');

  if (process.env.APIX_COMMENT !== 'false') {
    const outcome = await upsertComment(body, CI_MARKER).catch(() => 'skipped' as const);
    if (outcome === 'skipped') {
      console.log('Could not post the PR comment (not a pull request, or no write access, e.g. a fork). Here it is:\n');
      console.log(body);
    } else {
      console.log(`APIX comment ${outcome}.`);
    }
  } else {
    console.log(body);
  }

  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body.replace(CI_MARKER, '') + '\n');
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `blockers=${verdict.totals.blocker}\nwarnings=${verdict.totals.warning}\ncode=${verdict.code}\n`);
  }

  if (verdict.code === 0) console.log('APIX: nothing blocks this merge.');
  else for (const reason of verdict.reasons) console.log(`APIX: ${reason}.`);
  process.exit(verdict.code);
}

if (require.main === module) {
  main().catch(error => {
    // An unexpected failure must fail closed, not pass silently.
    console.error(`APIX action failed: ${maskSecrets((error as Error).message)}`);
    process.exit(1);
  });
}
