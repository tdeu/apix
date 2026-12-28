/**
 * Print a launch cost plan for a sample list of operations (APIX-60). Not a CLI
 * command and not in the npm package: the engine is for `apix ready` (APIX-40).
 *
 *   npm run costs:estimate -- [--network testnet|mainnet] [--json]
 *
 * Read-only: asks the mirror node to price unsigned transactions; nothing is
 * signed or sent. Exits 1 when the plan is incomplete.
 */
import { estimateCosts } from '../src/adapters/hedera/fees';
import { CostItem, CostPlan } from '../src/chain/costs';

export const SAMPLE_ITEMS: CostItem[] = [
  { operation: 'token-create', count: 1 },
  { operation: 'token-mint', count: 1_000 },
  { operation: 'token-transfer', count: 5_000 },
  { operation: 'topic-create', count: 1 },
  { operation: 'topic-message-submit', count: 10_000, params: { messageBytes: 100 } },
];

const usd = (n: number) => `$${n.toFixed(n !== 0 && n < 0.01 ? 6 : 4)}`;
const hbar = (n: number) => `${n.toFixed(n !== 0 && n < 1 ? 6 : 4)} HBAR`;

function render(plan: CostPlan): string {
  const out: string[] = [];
  const rate = plan.exchangeRate;
  out.push(`Launch cost plan — ${plan.network}`);
  out.push(rate
    ? `Exchange rate: ${rate.centsPerHbar.toFixed(4)} cents/HBAR (${rate.centEquivalent}/${rate.hbarEquivalent}), published ${rate.asOf}, read ${rate.fetchedAt}`
    : 'Exchange rate: unavailable');
  out.push('');
  const rows = plan.lines.map(l => [l.operation, l.count.toLocaleString('en-US'), usd(l.unitUsd), usd(l.totalUsd), hbar(l.totalHbar), l.pricedBy]);
  const header = ['operation', 'count', 'unit USD', 'total USD', 'total HBAR', 'priced by'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === 5 ? c : i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  out.push(fmt(header), widths.map(w => '-'.repeat(w)).join('  '), ...rows.map(fmt));
  for (const line of plan.lines) {
    if (line.parts.length > 1) for (const part of line.parts) out.push(`    ${part.label} × ${part.count}: ${usd(part.unitUsd)} (${part.pricedBy})`);
  }
  out.push('');
  out.push(`Total: ${usd(plan.totals.usd)} (${hbar(plan.totals.hbar)})${plan.complete ? '' : ' — INCOMPLETE, lower bound'}`);
  for (const u of plan.unavailable) out.push(`Unavailable: ${u.item.operation} × ${u.item.count}: ${u.reason}`);
  return out.join('\n');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--network');
  const network = i === -1 ? 'testnet' : argv[i + 1];
  if (network !== 'testnet' && network !== 'mainnet') {
    console.error('Usage: npm run costs:estimate -- [--network testnet|mainnet] [--json]');
    process.exit(2);
  }
  const plan = await estimateCosts(SAMPLE_ITEMS, { network });
  console.log(argv.includes('--json') ? JSON.stringify(plan, null, 2) : render(plan));
  if (!plan.complete) process.exit(1);
}

if (require.main === module) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
