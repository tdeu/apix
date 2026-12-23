/**
 * Adoption metrics from public signals (APIX-58). Not a CLI command and not
 * in the npm package: run it from a clone.
 *
 *   npm run metrics -- --since 2026-10-01 [--networks testnet[,mainnet]] [--out metrics]
 *
 * Read-only: GETs to the npm downloads API, the GitHub API and the Hedera
 * mirror node; no transaction. The GitHub token comes from GITHUB_TOKEN, else
 * `gh auth token`; it is never printed. Without one, adoption and retention are
 * reported as "not measured". Writes <out>/metrics-<date>.json (raw) and
 * <out>/metrics-<date>.md (the table). The logic is in src/metrics/.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FetchLike, MirrorClient } from '../src/adapters/hedera/mirror';
import { NETWORKS, NetworkName } from '../src/map/schema';
import { GitHubClient } from '../src/metrics/github';
import { collectMetrics, isoDay, renderMarkdown } from '../src/metrics/report';

function usage(message: string): never {
  console.error(`${message}\nUsage: npm run metrics -- --since <YYYY-MM-DD> [--networks testnet[,mainnet]] [--out <dir>]`);
  process.exit(2);
}

function parseArgs(argv: string[]): { since: string; networks: NetworkName[]; out: string } {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) usage(`${flag} needs a value.`);
    return v;
  };
  const known = new Set(['--since', '--networks', '--out']);
  for (let i = 0; i < argv.length; i += 2) if (!known.has(argv[i])) usage(`Unknown argument: ${argv[i]}`);

  const since = value('--since') ?? isoDay(new Date(Date.now() - 30 * 86400_000));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(since))) usage(`--since must be a date like 2026-10-01, not "${since}".`);
  if (since > isoDay(new Date())) usage(`--since ${since} is in the future.`);

  const networks = (value('--networks') ?? 'testnet').split(',').map(n => n.trim()).filter(Boolean);
  for (const n of networks) if (!(NETWORKS as readonly string[]).includes(n)) usage(`Unknown network "${n}" (testnet or mainnet).`);

  return { since, networks: networks as NetworkName[], out: value('--out') ?? 'metrics' };
}

/** GITHUB_TOKEN, else `gh auth token` (gh on PATH, then the default Windows install). Never printed. */
function githubToken(): { token: string | null; reason?: string } {
  const env = process.env.GITHUB_TOKEN?.trim();
  if (env) return { token: env };
  const candidates = ['gh', ...(process.platform === 'win32' ? ['C:\\Program Files\\GitHub CLI\\gh.exe'] : [])];
  for (const gh of candidates) {
    try {
      const token = execFileSync(gh, ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (token) return { token };
    } catch {
      // not installed or not logged in: try the next one
    }
  }
  return { token: null, reason: 'no GitHub token: GITHUB_TOKEN is not set and `gh auth token` gave none (run `gh auth login`)' };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { token, reason } = githubToken();
  const now = new Date();
  const fetchImpl: FetchLike = (url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>;

  console.log(`Collecting APIX metrics since ${args.since} (networks: ${args.networks.join(', ')}; GitHub token: ${token ? 'found' : 'none'})...`);
  const report = await collectMetrics({
    since: args.since,
    now,
    networks: args.networks,
    github: token ? new GitHubClient({ token }) : null,
    noTokenReason: reason,
    fetchImpl,
    mirrorFor: network => new MirrorClient({ network }),
  });

  let json = JSON.stringify(report, null, 2) + '\n';
  let markdown = renderMarkdown(report);
  if (token) {
    // Belt and braces: a token must never reach a file.
    json = json.split(token).join('[redacted]');
    markdown = markdown.split(token).join('[redacted]');
  }

  fs.mkdirSync(args.out, { recursive: true });
  const base = path.join(args.out, `metrics-${isoDay(now)}`);
  fs.writeFileSync(`${base}.json`, json);
  fs.writeFileSync(`${base}.md`, markdown);
  console.log(`\n${markdown}`);
  console.log(`Wrote ${base}.json and ${base}.md`);
}

main().catch(error => {
  console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
