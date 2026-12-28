// APIX-80: payable or HTS code whose contract tests only run on Hardhat's
// in-process network (or Foundry's local EVM), never on a Hedera network.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runScan } from '..';
import { FORK_FIX, FORK_MESSAGE, FORK_RULE_ID, FOUNDRY_FIX, hardhatFix, MESSAGE, RULE_ID } from '../rules/test-network';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-testnet-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}
const found = (root: string) => runScan(root, { history: false }).findings.filter(f => f.rule === RULE_ID);
const lineOf = (text: string, needle: string) => text.split('\n').findIndex(l => l.includes(needle)) + 1;

const PAYABLE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract Marketplace {
    uint256 public constant PRICE = 25 * 1e8;
    function buy() external payable {
        require(msg.value == PRICE, "price");
    }
}
`;
const HTS = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
import "./hts/HederaTokenService.sol";
contract Rewards is HederaTokenService {
    function give(address token, address to) external {
        transferToken(token, address(this), to, 1);
    }
}
`;
const PLAIN = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract Counter {
    uint256 public count;
    // a payable function would be different
    function bump(address payable who) external returns (address payable) { count++; return who; }
}
`;
const HARDHAT_LOCAL = `import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const config: HardhatUserConfig = {
  solidity: "0.8.28",
  networks: {
    hardhat: { chainId: 296 },
  },
};
export default config;
`;
const TEST = `import { expect } from "chai";
import { ethers } from "hardhat";
describe("Hedera marketplace", () => {
  it("buys", async () => {
    const m = await ethers.deployContract("Marketplace");
    await m.buy({ value: ethers.parseEther("25") });
  });
});
`;
const PKG = (scripts: Record<string, string> = { test: 'hardhat test' }, hardhat = '^2.22.0') =>
  JSON.stringify({ name: 'x', scripts, devDependencies: { hardhat } }, null, 2);

const hardhatProject = (overrides: Record<string, string> = {}) => project({
  'package.json': PKG(),
  'hardhat.config.ts': HARDHAT_LOCAL,
  'contracts/Marketplace.sol': PAYABLE,
  'test/marketplace.ts': TEST,
  ...overrides,
});

describe(RULE_ID, () => {
  it('fires for payable code tested only on the in-process network (even with a Hedera chain id), at the networks line', () => {
    const findings = found(hardhatProject());
    expect(findings).toHaveLength(1);
    const [f] = findings;
    expect(f.severity).toBe('warning');
    expect(f.file).toBe('hardhat.config.ts');
    expect(f.line).toBe(lineOf(HARDHAT_LOCAL, 'networks:'));
    expect(f.message).toContain(MESSAGE);
    expect(f.message).toContain('contracts/Marketplace.sol');
    expect(f.fix).toContain('npx hardhat test --network solo');
    expect(f.fix).toContain('http://127.0.0.1:37546');
    expect(f.fix).toContain('chainId: 298');
    expect(f.fix).toContain('https://testnet.hashio.io/api');
    expect(f.fix).toContain('chainId: 296');
  });

  it('fires with no networks key at all, pointing at the config export', () => {
    const config = 'require("@nomicfoundation/hardhat-toolbox");\nmodule.exports = {\n  solidity: "0.8.28",\n};\n';
    const root = project({ 'package.json': PKG(), 'hardhat.config.js': config, 'contracts/Marketplace.sol': PAYABLE, 'test/marketplace.js': TEST });
    const findings = found(root);
    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe('hardhat.config.js');
    expect(findings[0].line).toBe(2);
  });

  it('fires for HTS precompile use without payable functions', () => {
    const root = hardhatProject({ 'contracts/Marketplace.sol': HTS, 'contracts/hts/HederaTokenService.sol': '// vendored\n' });
    const findings = found(root);
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain('HTS precompile use');
  });

  it('fires for a direct call to the 0x167 system contract', () => {
    const sol = PLAIN.replace('count++;', 'count++; (bool ok, ) = address(0x167).call(abi.encodeWithSignature("x()")); ok;');
    expect(found(hardhatProject({ 'contracts/Marketplace.sol': sol }))).toHaveLength(1);
  });

  it('does not fire when a Solo network is configured', () => {
    const config = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', `hardhat: { chainId: 296 },
    solo: { url: "http://127.0.0.1:37546", chainId: 298, accounts: process.env.SOLO_PRIVATE_KEY ? [process.env.SOLO_PRIVATE_KEY] : [] },`);
    expect(found(hardhatProject({ 'hardhat.config.ts': config }))).toHaveLength(0);
  });

  it('does not fire when a testnet network is configured (Hashio URL, or chain id 296 on a custom relay)', () => {
    const hashio = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', 'testnet: { url: "https://testnet.hashio.io/api", accounts: [] },');
    expect(found(hardhatProject({ 'hardhat.config.ts': hashio }))).toHaveLength(0);
    const custom = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', '"my-relay": { type: "http", url: "https://relay.example.com", chainId: 296 },');
    expect(found(hardhatProject({ 'hardhat.config.ts': custom }))).toHaveLength(0);
  });

  it('does not fire when the network setup cannot be read (url from env, spread networks)', () => {
    const fromEnv = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', 'remote: { url: process.env.RPC_URL ?? "", accounts: [] },');
    expect(found(hardhatProject({ 'hardhat.config.ts': fromEnv }))).toHaveLength(0);
    const spread = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', '...sharedNetworks,');
    expect(found(hardhatProject({ 'hardhat.config.ts': spread }))).toHaveLength(0);
    const assigned = HARDHAT_LOCAL.replace(/networks: \{[\s\S]*?\n {2}\},/, 'networks: buildNetworks(),');
    expect(found(hardhatProject({ 'hardhat.config.ts': assigned }))).toHaveLength(0);
  });

  it('does not fire when the test script runs on a Hedera network or a variable network', () => {
    expect(found(hardhatProject({ 'package.json': PKG({ test: 'hardhat test --network hederaTestnet' }) }))).toHaveLength(0);
    expect(found(hardhatProject({ 'package.json': PKG({ test: 'hardhat test --network $NETWORK' }) }))).toHaveLength(0);
    expect(found(hardhatProject({ '.github/workflows/ci.yml': 'jobs:\n  t:\n    steps:\n      - run: npm test -- --network solo\n' }))).toHaveLength(0);
  });

  it('still fires when the test script picks a non-Hedera network', () => {
    expect(found(hardhatProject({ 'package.json': PKG({ test: 'hardhat test --network localhost' }) }))).toHaveLength(1);
  });

  it('does not fire when a test talks to a Hedera network itself', () => {
    const test = TEST.replace('describe(', 'const provider = new ethers.JsonRpcProvider("https://testnet.hashio.io/api");\ndescribe(');
    expect(found(hardhatProject({ 'test/marketplace.ts': test }))).toHaveLength(0);
  });

  it('does not fire without contract tests', () => {
    const root = project({ 'package.json': PKG(), 'hardhat.config.ts': HARDHAT_LOCAL, 'contracts/Marketplace.sol': PAYABLE });
    expect(found(root)).toHaveLength(0);
  });

  it('does not fire without payable or HTS code (address payable params and comments do not count)', () => {
    expect(found(hardhatProject({ 'contracts/Marketplace.sol': PLAIN }))).toHaveLength(0);
  });

  it('ignores payable code in vendored lib/ and in test contracts', () => {
    const root = hardhatProject({ 'contracts/Marketplace.sol': PLAIN, 'lib/oz/Proxy.sol': PAYABLE, 'test/MockPay.sol': PAYABLE });
    expect(found(root)).toHaveLength(0);
  });

  it('adds type: "http" to the snippet for Hardhat 3', () => {
    const [f] = found(hardhatProject({ 'package.json': PKG({ test: 'hardhat test' }, '^3.0.0') }));
    expect(f.fix).toContain('type: "http", url: "http://127.0.0.1:37546"');
    expect(hardhatFix('hardhat.config.ts', 2)).toContain('Hardhat 3 also needs type: "http"');
  });

  it('fix snippets contain no key, only environment variables', () => {
    const KEYISH = /0x[0-9a-fA-F]{40,}|[0-9a-fA-F]{64}|302[ae]0[0-9a-fA-F]{20,}/;
    for (const fix of [hardhatFix('hardhat.config.ts', 2), hardhatFix('hardhat.config.ts', 3), FOUNDRY_FIX]) {
      expect(fix).not.toMatch(KEYISH);
    }
    expect(hardhatFix('hardhat.config.ts', 2)).toContain('process.env.SOLO_PRIVATE_KEY');
  });

  it('gives a stable id that survives unrelated edits and new tests', () => {
    const first = found(hardhatProject())[0].id;
    const edited = found(hardhatProject({
      'hardhat.config.ts': `// comment added at the top\n${HARDHAT_LOCAL}`,
      'test/other.ts': TEST,
    }))[0].id;
    expect(edited).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
  });

  it('can be silenced with apix-ignore (warning)', () => {
    const config = HARDHAT_LOCAL.replace('  networks: {', '  // apix-ignore: Solo runs in CI from a separate repo\n  networks: {');
    expect(found(hardhatProject({ 'hardhat.config.ts': config }))).toHaveLength(0);
  });

  describe('Foundry', () => {
    const FORGE_TEST = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
import "forge-std/Test.sol";
import "../src/Marketplace.sol";
contract MarketplaceTest is Test {
    function testBuy() public { new Marketplace().buy{value: 25 * 1e8}(); }
}
`;
    const foundry = (overrides: Record<string, string> = {}) => project({
      'foundry.toml': '[profile.default]\nsrc = "src"\nout = "out"\nlibs = ["lib"]\n',
      'src/Marketplace.sol': PAYABLE,
      'test/Marketplace.t.sol': FORGE_TEST,
      'lib/forge-std/test/StdCheats.t.sol': FORGE_TEST,
      ...overrides,
    });

    const SOLO_TOML = '[profile.default]\nsrc = "src"\n\n[rpc_endpoints]\nsolo = "http://127.0.0.1:37546"\n';
    const forked = (root: string) => runScan(root, { history: false }).findings.filter(f => f.rule === FORK_RULE_ID);

    it('warns for payable code with forge tests and no Hedera RPC endpoint', () => {
      const root = foundry();
      const findings = found(root);
      expect(findings).toHaveLength(1);
      expect(findings[0].file).toBe('foundry.toml');
      expect(findings[0].severity).toBe('warning');
      expect(findings[0].evidence).toContain('1 Foundry test file');
      expect(findings[0].fix).toContain('even with --fork-url');
      expect(findings[0].fix).toContain('--rpc-url solo --broadcast');
      expect(forked(root)).toHaveLength(0);
    });

    it('reports a Hedera fork in foundry.toml as info, not as tested on Hedera', () => {
      const root = foundry({ 'foundry.toml': SOLO_TOML });
      expect(found(root)).toHaveLength(0);
      const findings = forked(root);
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe('info');
      expect(findings[0].file).toBe('foundry.toml');
      expect(findings[0].message).toBe(FORK_MESSAGE);
      expect(FORK_MESSAGE).toBe('These fork tests load Hedera state but still run with Ethereum semantics, so they cannot catch Hedera unit or HTS errors. Also run the payable and HTS flows on Solo or testnet.');
      expect(findings[0].fix).toContain('npx hardhat test --network solo');
    });

    it('reports a Hedera --fork-url in the test script and a Hedera vm.createSelectFork as info', () => {
      const pkg = JSON.stringify({ scripts: { test: 'forge test --fork-url https://testnet.hashio.io/api' } });
      expect(forked(foundry({ 'package.json': pkg })).map(f => f.severity)).toEqual(['info']);
      const forkTest = FORGE_TEST.replace('function testBuy', 'function setUp() public { vm.createSelectFork("solo"); }\n    function testBuy');
      const root = foundry({ 'foundry.toml': SOLO_TOML, 'test/Marketplace.t.sol': forkTest });
      expect(forked(root)).toHaveLength(1);
      expect(found(root)).toHaveLength(0);
    });

    it('still warns when the fork points at a non-Hedera chain', () => {
      const toml = '[profile.default]\nsrc = "src"\n\n[rpc_endpoints]\nsepolia = "https://rpc.sepolia.org"\n';
      const pkg = JSON.stringify({ scripts: { test: 'forge test --fork-url sepolia' } });
      const root = foundry({ 'foundry.toml': toml, 'package.json': pkg });
      expect(found(root)).toHaveLength(1);
      expect(forked(root)).toHaveLength(0);
    });

    it('reports nothing with an env-based endpoint (cannot tell)', () => {
      const toml = '[profile.default]\nsrc = "src"\n\n[rpc_endpoints]\nremote = "${RPC_URL}"\n';
      const root = foundry({ 'foundry.toml': toml });
      expect(found(root)).toHaveLength(0);
      expect(forked(root)).toHaveLength(0);
    });

    it('reports nothing when the flows really run on Hedera (forge script --broadcast, or a Hardhat Hedera network)', () => {
      const pkg = JSON.stringify({ scripts: { e2e: 'forge script script/Buy.s.sol --rpc-url solo --broadcast' } });
      const broadcast = foundry({ 'foundry.toml': SOLO_TOML, 'package.json': pkg });
      expect([...found(broadcast), ...forked(broadcast)]).toHaveLength(0);
      const config = HARDHAT_LOCAL.replace('hardhat: { chainId: 296 },', 'solo: { url: "http://127.0.0.1:37546", chainId: 298, accounts: [] },');
      const withHardhat = foundry({ 'foundry.toml': SOLO_TOML, 'hardhat.config.ts': config });
      expect([...found(withHardhat), ...forked(withHardhat)]).toHaveLength(0);
    });

    it('keeps the same ids when tests are added', () => {
      const first = found(foundry())[0].id;
      expect(found(foundry({ 'test/More.t.sol': FORGE_TEST }))[0].id).toBe(first);
      const fork = forked(foundry({ 'foundry.toml': SOLO_TOML }))[0].id;
      expect(forked(foundry({ 'foundry.toml': SOLO_TOML, 'test/More.t.sol': FORGE_TEST }))[0].id).toBe(fork);
    });

    it('fork fix contains no key', () => {
      expect(FORK_FIX).not.toMatch(/0x[0-9a-fA-F]{40,}|[0-9a-fA-F]{64}/);
    });
  });
});
