/**
 * Creates the APIX proof registry topic on testnet (APIX-45): an HCS-2
 * indexed registry (memo "hcs-2:0:86400") with NO submit key, so any project
 * can register its proof topic, and NO admin key, so nobody (the creating
 * account included) can ever change or delete it. Confirmed on the mirror node.
 *
 *   npm run proof:registry
 *
 * Signs and pays with HEDERA_ACCOUNT_ID / HEDERA_PRIVATE_KEY (from .env, or the
 * file in APIX_ENV_FILE). Costs a topic creation fee (about 0.01 HBAR on
 * testnet). Testnet only: the mainnet registry is out of scope. Never run by
 * the tests. Prints the topic id to put in src/attest/registry.ts.
 */
import dotenv from 'dotenv';
import { MirrorClient } from '../src/adapters/hedera/mirror';
import { createRegistryTopic, sdkTransport } from '../src/attest/publish';
import { REGISTRY_TOPIC_MEMO } from '../src/attest/format';
import { PROOF_REGISTRY } from '../src/attest/registry';
import { EnvironmentValidator } from '../src/utils/environment-validator';
import { maskSecrets } from '../src/utils/secrets';

dotenv.config({ path: process.env.APIX_ENV_FILE });

const NETWORK = 'testnet' as const;

async function main(): Promise<void> {
  if (process.argv.slice(2).some(arg => /mainnet/i.test(arg)) || process.env.HEDERA_NETWORK === 'mainnet') {
    throw new Error('The mainnet registry is out of scope: this script only creates the testnet registry.');
  }
  if (PROOF_REGISTRY[NETWORK]) {
    throw new Error(`src/attest/registry.ts already names a testnet registry (${PROOF_REGISTRY[NETWORK]}). Remove it first if you really mean to create another.`);
  }
  const { accountId } = EnvironmentValidator.requireHederaCredentials();
  console.log(`Creating the APIX proof registry on ${NETWORK}, paid by ${accountId}: memo "${REGISTRY_TOPIC_MEMO}", no submit key, no admin key.`);

  const transport = await sdkTransport(NETWORK);
  try {
    const receipt = await createRegistryTopic(transport, new MirrorClient({ network: NETWORK }));
    console.log('Confirmed on the mirror node:');
    console.log(`  topic id     ${receipt.topicId}`);
    console.log(`  transaction  ${receipt.transactionId}`);
    console.log(`  consensus    ${receipt.consensusTimestamp}`);
    console.log(`  HashScan     ${receipt.topicUrl}`);
    console.log(`               ${receipt.transactionUrl}`);
    console.log(`\nNext: set testnet: '${receipt.topicId}' in src/attest/registry.ts.`);
  } finally {
    transport.close();
  }
}

main().catch(error => {
  console.error(`❌ ${maskSecrets(error instanceof Error ? error.message : String(error))}`);
  process.exit(1);
});
