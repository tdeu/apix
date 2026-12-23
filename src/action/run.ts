// src/action/run.ts
//
// The entry the GitHub Action calls: runs the same scan, map and chain steps
// as `apix verify` (src/verify/steps.ts), the chain step once per requested
// network, posts ONE sticky comment covering all three, writes the gate
// outputs, and exits 0/1. Blockers from any of the three fail the check;
// whatever the chain could not read fails closed. Posting the comment never
// changes the verdict (reporting must not hide or invent a failure).
//
//   node dist/action/run.js [combined-output.json]
//
// Env: APIX_DIR, APIX_NETWORKS (comma list, default testnet), APIX_CHAIN
// (true|false, default true), APIX_FAIL_ON (blocker|warning), APIX_SARIF
// (scan SARIF path), APIX_COMMENT (true|false).

import * as fs from 'fs';
import { toSarif } from '../scan/sarif';
import { ChainAdapter, NetworkName } from '../chain/adapter';
import { maskSecrets } from '../utils/secrets';
import { scanStep, mapStep, chainStep } from '../verify/steps';
import { upsertComment } from './comment';
import { Combined, CheckRun, CI_MARKER, CHAIN_SKIPPED, combinedVerdict, renderCombinedComment } from './combined';

/** The `networks` input. Like `apix verify --network`, anything but testnet/mainnet is refused before anything runs. */
export function parseNetworks(raw: string | undefined): NetworkName[] {
  const names = (raw ?? 'testnet').split(',').map(s => s.trim()).filter(Boolean);
  // An empty list would check no chain without saying so: skipping is chain: 'false', never an accident.
  if (names.length === 0) throw new Error(`the networks input lists no network. To skip the chain check on purpose, set chain: 'false'.`);
  for (const name of names) {
    if (name !== 'testnet' && name !== 'mainnet') throw new Error(`the networks input must list "testnet" and/or "mainnet", not "${name}".`);
  }
  return names as NetworkName[];
}

/** The `chain` input: true (default) runs the chain check, false skips it on purpose (and the comment says so). */
export function parseChain(raw: string | undefined): boolean {
  if (raw === undefined || raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`the chain input must be "true" or "false", not "${raw}".`);
}

export interface BuildOptions {
  sarifPath?: string;
  /** false: skip the chain step on purpose (chain: 'false'). Default true. */
  chain?: boolean;
  /** Injected for tests (recorded chain responses); the Action uses the real mirror node */
  adapter?: (network: NetworkName) => ChainAdapter;
}

export async function buildCombined(dir: string, networks: NetworkName[], failOn: 'blocker' | 'warning', options: BuildOptions = {}): Promise<Combined> {
  // Scan once, whatever the number of networks. A scan that cannot run is reported, not thrown.
  let scan: Combined['scan'];
  try {
    scan = scanStep(dir);
    if (options.sarifPath) fs.writeFileSync(options.sarifPath, JSON.stringify(toSarif(scan, 'action'), null, 2) + '\n');
  } catch (error) {
    scan = { error: maskSecrets((error as Error).message) };
  }

  const map = mapStep(dir);

  // Chain sections only when the map is valid (the comment's map section explains the rest)
  // and the chain step is not switched off by configuration.
  const chain = options.chain ?? true;
  const checks: CheckRun[] = [];
  if (chain && map.valid) {
    for (const network of networks) {
      checks.push({ network, step: await chainStep(dir, map, network, options.adapter?.(network)) });
    }
  }

  return { scan, map: map.step, checks, failOn, ...(chain ? {} : { chainSkippedByConfig: true }) };
}

async function main(): Promise<void> {
  const dir = process.env.APIX_DIR || '.';
  const chain = parseChain(process.env.APIX_CHAIN);
  // With chain: 'false' the networks input is not used.
  const networks = chain ? parseNetworks(process.env.APIX_NETWORKS) : [];
  const failOn = process.env.APIX_FAIL_ON === 'warning' ? 'warning' : 'blocker';
  const sarifPath = process.env.APIX_SARIF || undefined;
  const outFile = process.argv[2];

  const combined = await buildCombined(dir, networks, failOn, { sarifPath, chain });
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

  if (verdict.code === 0) console.log(combined.chainSkippedByConfig ? `APIX: no blockers. ${CHAIN_SKIPPED}: the chain was not verified.` : 'APIX: nothing blocks this merge.');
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
