// src/generation/__tests__/next-steps.test.ts
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { IntegrationGenerator } from '../integration-generator';
import { IntegrationPlanner } from '../../planning/integration-planner';
import { PackageManager } from '../../utils/package-manager';
import { ProjectContext } from '../../types';

jest.mock('../../utils/logger');

function nextContext(rootPath: string): ProjectContext {
  return {
    framework: 'next.js',
    language: 'typescript',
    packageManager: 'npm',
    rootPath,
    dependencies: [],
    devDependencies: [],
    scripts: {},
    hasExistingAuth: false,
    hasStateManagement: null,
    hasUILibrary: null,
    projectStructure: {
      hasApiRoutes: false, hasPages: false, hasComponents: false, hasHooks: false,
      hasContexts: false, hasUtils: false, hasStyles: false, directories: [], configFiles: []
    },
    existingIntegrations: []
  };
}

const CREDENTIALS = 'Set HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY in .env.local (server-side only, never NEXT_PUBLIC_). ' +
  'Get a free testnet account at https://portal.hedera.com/faucet';
// The admin-token step names the admin routes this integration generated
const adminToken = (routes: string) => 'Set ADMIN_API_TOKEN in .env.local (server-only, never NEXT_PUBLIC_) to a long random string. ' +
  `The admin routes (${routes}) require Authorization: Bearer $ADMIN_API_TOKEN and refuse without it (no default). ` +
  'They are rate-limited to 10 calls per minute per IP (ADMIN_RATE_LIMIT_PER_MINUTE); the limit is per server instance, see lib/hedera/admin-guard.ts.';
const WALLETCONNECT = 'Set NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID (public, safe in the browser) from a free project at https://cloud.reown.com. ' +
  'The wallet lets users sign their own transactions; the operator never signs for them.';

describe('next steps', () => {
  let root: string;
  let generator: IntegrationGenerator;

  const add = async (integration: string) => {
    const context = nextContext(root);
    const plan = await new IntegrationPlanner().createIntegrationPlan(integration, { name: 'MyToken', symbol: 'MTK' }, context);
    return (await generator.generateIntegration(plan, context)).nextSteps;
  };

  beforeAll(async () => {
    generator = new IntegrationGenerator();
    await generator.initialize();
  });

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'apix-next-steps-'));
    await fs.writeJSON(path.join(root, 'package.json'), { name: 'app', version: '1.0.0', dependencies: { next: '16.3.6' } });
    await fs.outputFile(path.join(root, 'src/app/page.tsx'), 'export default function Page() { return null; }\n');
    jest.spyOn(PackageManager.prototype, 'installDependencies').mockResolvedValue();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.remove(root);
  });

  it('hts: credentials, the admin token, the wallet project id, the four routes, the components it generated', async () => {
    expect(await add('hts')).toEqual([
      CREDENTIALS,
      adminToken('POST /api/tokens/create, POST /api/tokens/mint, POST /api/tokens/transfer'),
      WALLETCONNECT,
      'API route: POST /api/tokens/create (admin)',
      'API route: GET /api/tokens/info',
      'API route: POST /api/tokens/mint (admin)',
      'API route: POST /api/tokens/transfer (admin)',
      'Render <TransactionStatus /> (src/components/TransactionStatus.tsx) from a page',
      'Render <TokenManager /> (src/components/TokenManager.tsx) from a page',
      'Server-side helpers: src/lib/hedera/hts-operations.ts',
      'Start the dev server: npm run dev',
    ]);
  });

  it('wallet: the wallet project id and the connect component (nothing server-side)', async () => {
    expect(await add('wallet')).toEqual([
      WALLETCONNECT,
      'Render <ConnectWallet /> (src/components/ConnectWallet.tsx) from a page',
      'Start the dev server: npm run dev',
    ]);
  });

  it('consensus: credentials, the admin token and its two admin routes (APIX-100)', async () => {
    expect(await add('consensus')).toEqual([
      CREDENTIALS,
      adminToken('POST /api/consensus/topics, POST /api/consensus/messages'),
      'API route: POST /api/consensus/topics (admin)',
      'API route: POST /api/consensus/messages (admin)',
      'Server-side helpers: src/lib/hedera/consensus-operations.ts',
      'Start the dev server: npm run dev',
    ]);
  });

  it('never mentions things APIX does not generate', async () => {
    const steps = [...await add('hts'), ...await add('wallet'), ...await add('consensus')].join('\n');
    expect(steps).not.toMatch(/README|tests?\b|WalletProvider|TypeScript definitions/i);
  });
});
