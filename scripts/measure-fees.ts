/**
 * Re-record the fee fixtures of the launch cost engine (APIX-60). Not a CLI
 * command and not in the npm package: run it from a clone when prices change.
 *
 *   npx ts-node --transpile-only scripts/measure-fees.ts [--networks testnet,mainnet] [--dry-run]
 *
 * Read-only and never signs: builds the engine's own unsigned, frozen
 * transactions (placeholder ids, see costComponents in src/adapters/hedera/fees.ts),
 * POSTs each to the mirror's /network/fees, and GETs the exchange rate and the
 * gas prices. Writes src/adapters/hedera/__fixtures__/fee-<network>-<key>.json
 * (public data only) unless --dry-run, and prints a table.
 */
import * as fs from 'fs';
import * as path from 'path';
import { costComponents, PricedTransaction } from '../src/adapters/hedera/fees';
import { mirrorBaseUrl } from '../src/adapters/hedera/mirror';
import { CostItem } from '../src/chain/costs';

const FIXTURES = path.join(__dirname, '..', 'src', 'adapters', 'hedera', '__fixtures__');

/** Every transaction the engine tests price, one item each */
export const MEASURED_ITEMS: CostItem[] = [
  { operation: 'token-create', count: 1 },
  { operation: 'nft-create', count: 1 },
  { operation: 'token-mint', count: 1 },
  { operation: 'nft-mint', count: 1, params: { nftsPerMint: 1, nftMetadataBytes: 100 } },
  { operation: 'nft-mint', count: 1, params: { nftsPerMint: 10, nftMetadataBytes: 100 } },
  { operation: 'token-associate', count: 1 },
  { operation: 'hbar-transfer', count: 1 },
  { operation: 'token-transfer', count: 1 },
  { operation: 'account-create', count: 1 },
  { operation: 'topic-create', count: 1 },
  { operation: 'topic-message-submit', count: 1, params: { messageBytes: 100 } },
  { operation: 'topic-message-submit', count: 1, params: { messageBytes: 1000 } },
  { operation: 'schedule-create', count: 1 },
  // 4,000 B of bytecode = 8,000 B of hex: FileCreate 2048 + FileAppend 4096 + FileAppend 1856
  { operation: 'contract-create', count: 1, params: { bytecodeBytes: 4000, gas: 100000 } },
  { operation: 'contract-execute', count: 1, params: { gas: 100000 } },
];

function parseNetworks(argv: string[]): ('testnet' | 'mainnet')[] {
  const i = argv.indexOf('--networks');
  const list = i === -1 ? ['testnet', 'mainnet'] : (argv[i + 1] ?? '').split(',');
  for (const n of list) if (n !== 'testnet' && n !== 'mainnet') { console.error(`Unknown network "${n}" (testnet, mainnet)`); process.exit(2); }
  return list as ('testnet' | 'mainnet')[];
}

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${init?.method ?? 'GET'} ${url}: HTTP ${response.status} ${JSON.stringify(body)}`);
  return body;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const transactions = new Map<string, PricedTransaction>();
  for (const item of MEASURED_ITEMS) {
    const plan = costComponents(item);
    if ('reason' in plan) throw new Error(`${item.operation}: ${plan.reason}`);
    for (const c of plan.components) if (c.kind === 'transaction') transactions.set(c.key, c);
  }
  const write = (name: string, body: unknown) => {
    if (!dryRun) fs.writeFileSync(path.join(FIXTURES, name), JSON.stringify(body, null, 2) + '\n');
  };

  let failures = 0;
  for (const network of parseNetworks(argv)) {
    const base = mirrorBaseUrl(network);
    const rate = (await getJson(`${base}/network/exchangerate`)) as { current_rate: { cent_equivalent: number; hbar_equivalent: number } };
    write(`fee-${network}-exchangerate.json`, rate);
    write(`fee-${network}-gasprices.json`, await getJson(`${base}/network/fees`));
    const centsPerHbar = rate.current_rate.cent_equivalent / rate.current_rate.hbar_equivalent;
    console.log(`\n${network} — ${new Date().toISOString()} — ${centsPerHbar.toFixed(4)} cents/HBAR`);
    for (const [key, component] of transactions) {
      try {
        const body = (await getJson(`${base}/network/fees?mode=INTRINSIC`, {
          method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: component.build(),
        })) as { total: number };
        write(`fee-${network}-${key}.json`, body);
        console.log(`  ${key.padEnd(28)} $${(body.total / 1e10).toFixed(6)}  ${(body.total / 1e8 / centsPerHbar).toFixed(6)} HBAR`);
      } catch (error) {
        failures++;
        console.log(`  ${key.padEnd(28)} not priced: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (dryRun) console.log('\n(--dry-run: no fixture written)');
  if (failures > 0) process.exit(1);
}

if (require.main === module) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
