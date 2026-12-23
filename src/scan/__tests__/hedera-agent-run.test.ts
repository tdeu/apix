// Scan rules for the three bugs from the APIX-56 agent run (APIX-68).
// Unit fixtures are minimal; the regression uses the real run-a/run-b code
// (trimmed for size) so the rules are proven on what the agents actually shipped.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runScan } from '..';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-agentrun-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}
function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@apix.dev', '-c', 'user.name=apix-test', ...args], { cwd: root, stdio: 'ignore' });
}
const findings = (root: string) => runScan(root).findings;
const rules = (root: string) => findings(root).map(f => f.rule);
const lineOf = (text: string, needle: string) => text.split('\n').findIndex(l => l.includes(needle)) + 1;
const ether = (root: string) => findings(root).filter(f => f.rule === 'hedera/ether-units-for-hbar');

const MAP = `apix: 1
project: shop
networks: [testnet]
holders:
  op: { kind: service, account: { testnet: 0.0.1 } }
tokens:
  REWARD:
    id: { testnet: 0.0.2 }
    symbol: REWARD
    decimals: 6
`;

// --- Rule 1: hedera/ether-units-for-hbar --------------------------------------

describe('hedera/ether-units-for-hbar', () => {
  it('flags a price constant in ether (the field compared with msg.value), at its line', () => {
    const sol = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract Marketplace {
    uint256 public constant PRICE = 25 ether;
    error IncorrectPayment(uint256 expected, uint256 sent);
    function buy() external payable {
        if (msg.value != PRICE) revert IncorrectPayment(PRICE, msg.value);
    }
}
`;
    const found = ether(project({ 'contracts/Marketplace.sol': sol }));
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].line).toBe(lineOf(sol, 'PRICE = 25 ether'));
  });

  it('flags an ether value on the same line as msg.value', () => {
    const root = project({ 'contracts/C.sol': `contract C { function f() external payable { require(msg.value >= 1 ether); } }\n` });
    expect(rules(root)).toContain('hedera/ether-units-for-hbar');
  });

  it('does not flag ether used for a token amount with no msg.value link', () => {
    const root = project({ 'contracts/Token.sol': `contract Token { function mint(address to) external onlyOwner { _mint(to, 1000 ether); } }\n` });
    expect(rules(root)).not.toContain('hedera/ether-units-for-hbar');
  });

  it('does not flag a tinybar price (25 * 1e8)', () => {
    const root = project({ 'contracts/C.sol': `contract C { uint256 constant P = 25 * 1e8; function b() external payable { require(msg.value == P); } }\n` });
    expect(rules(root)).not.toContain('hedera/ether-units-for-hbar');
  });

  it('ignores ether units written in a comment', () => {
    const root = project({ 'contracts/C.sol': `contract C {\n  // price was uint256 PRICE = 25 ether; used with msg.value\n  function b() external payable {}\n}\n` });
    expect(rules(root)).not.toContain('hedera/ether-units-for-hbar');
  });

  // Cross-language: a Solidity price parameter fed an 18-decimal value by a TS caller
  const marketplace = `pragma solidity ^0.8.28;
contract Marketplace {
  mapping(uint256 => uint256) public prices;
  uint256 count;
  function listProduct(uint256 id, uint256 price) external { prices[id] = price; count++; }
  function buy(uint256 id) external payable { require(msg.value == prices[id]); }
}
`;
  it('blocks a TS caller that funds a Solidity price with parseEther, naming the function and line', () => {
    const script = `await market.listProduct(0, ethers.parseEther("25"));\n`;
    const found = ether(project({ 'contracts/Marketplace.sol': marketplace, 'scripts/seed.ts': script }));
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].file).toBe('scripts/seed.ts');
    expect(found[0].message).toContain('listProduct() stores this as a price compared with msg.value');
    expect(found[0].message).toContain(`contracts/Marketplace.sol:${lineOf(marketplace, 'msg.value == prices[id]')}`);
  });

  it('warns (not blocks) when that TS caller is a test', () => {
    const test = `it('lists', async () => { await market.listProduct(0, ethers.parseEther("25")); });\n`;
    const found = ether(project({ 'contracts/Marketplace.sol': marketplace, 'test/seed.test.ts': test }));
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('warning');
  });

  it('does not flag a TS parseEther that is not a Solidity price argument (ERC-20 amount)', () => {
    const root = project({ 'contracts/Marketplace.sol': marketplace, 'scripts/mint.ts': `await token.mint(user, ethers.parseEther("1000"));\n` });
    expect(rules(root)).not.toContain('hedera/ether-units-for-hbar');
  });

  it('does not warn on parseEther funding a payable call (correct via the JSON-RPC relay)', () => {
    // `{ value: parseEther }` is how you fund a call on the relay; the bug is an
    // ether-scale price in the contract, caught above — not the funding.
    const test = `it('buys', async () => { await market.buy(0, { value: ethers.parseEther("25") }); });\n`;
    const withSol = project({ 'contracts/M.sol': `contract M { function buy(uint256 i) external payable {} }\n`, 'test/Market.test.js': test });
    expect(rules(withSol)).not.toContain('hedera/ether-units-for-hbar');
  });
});

// --- Rule 2: hedera/open-mint -------------------------------------------------

const rewardToken = (modifier = '') => `contract RewardToken {
    function mint(uint256 amount) ${modifier ? modifier + ' ' : ''}external returns (int64 n) {
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(rewardToken, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;
const rewardTokenBodyGuard = (guard: string) => `contract RewardToken {
    function mint(uint256 amount) external returns (int64 n) {
        ${guard}
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(rewardToken, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;

describe('hedera/open-mint', () => {
  it('flags an external mint with no access control', () => {
    const found = findings(project({ 'contracts/RewardToken.sol': rewardToken() })).filter(f => f.rule === 'hedera/open-mint');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].message).toContain('`mint` is external');
  });

  it('stays quiet when a modifier guards it (onlyOwner)', () => {
    expect(rules(project({ 'contracts/RewardToken.sol': rewardToken('onlyOwner') }))).not.toContain('hedera/open-mint');
  });

  it('stays quiet on a require(msg.sender == owner) guard', () => {
    expect(rules(project({ 'contracts/R.sol': rewardTokenBodyGuard('require(msg.sender == owner);') }))).not.toContain('hedera/open-mint');
  });

  it('stays quiet on a role check (hasRole)', () => {
    expect(rules(project({ 'contracts/R.sol': rewardTokenBodyGuard('require(hasRole(MINTER_ROLE, msg.sender));') }))).not.toContain('hedera/open-mint');
  });

  it('does not flag an internal mint helper', () => {
    expect(rules(project({ 'contracts/R.sol': `contract R { function _mintTo(address to) internal { _mint(to, 1); } }\n` }))).not.toContain('hedera/open-mint');
  });

  it('downgrades a mint in a mock/test contract to info', () => {
    const found = findings(project({ 'contracts/mocks/ERC20Mock.sol': `contract ERC20Mock { function mint(address to, uint256 a) external { _mint(to, a); } }\n` })).find(f => f.rule === 'hedera/open-mint');
    expect(found?.severity).toBe('info');
  });

  it('notes a template mint that was already in the first commit', () => {
    const creator = `contract HtsTokenCreator {
    function mintToken(address token, uint256 amount) external returns (int64 n) {
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(token, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;
    const root = project({ 'contracts/HtsTokenCreator.sol': creator });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'scaffold');
    const found = findings(root).find(f => f.rule === 'hedera/open-mint');
    expect(found?.severity).toBe('blocker');
    expect(found?.message).toContain("already in the project's first commit");
  });

  it('does not add the note when the mint was added in a later commit', () => {
    const root = project({ 'contracts/HtsTokenCreator.sol': `contract HtsTokenCreator { function createToken() external {} }\n` });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'scaffold without mint');
    fs.writeFileSync(path.join(root, 'contracts/HtsTokenCreator.sol'), `contract HtsTokenCreator {
    function createToken() external {}
    function mintToken(address token, uint256 amount) external returns (int64 n) {
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(token, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`);
    git(root, 'commit', '-q', '-am', 'add mint later');
    const found = findings(root).find(f => f.rule === 'hedera/open-mint');
    expect(found?.severity).toBe('blocker');
    expect(found?.message).not.toContain('first commit');
  });
});

// --- Rule 3: hedera/token-create-contradicts-map ------------------------------

describe('hedera/token-create-contradicts-map', () => {
  const code = [
    "import { TokenCreateTransaction } from '@hiero-ledger/sdk';",
    'const tx = new TokenCreateTransaction()',
    // apix-ignore: test fixture that creates tokens on purpose
    '  .setTokenSymbol("SYMBOL")',
    '  .setDecimals(DEC)',
    '  .execute(client);',
  ].join('\n') + '\n';
  it('blocks on a decimals that contradicts the map, at the setDecimals line', () => {
    const create = code.replace('SYMBOL', 'REWARD').replace('DEC', '0');
    const found = findings(project({ 'apix.yaml': MAP, 'scripts/create.ts': create })).filter(f => f.rule === 'hedera/token-create-contradicts-map');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].line).toBe(lineOf(create, 'setDecimals(0)'));
    expect(found[0].message).toContain('These are fixed when a token is created');
  });

  it('warns when the created symbol is not in the map, naming the declared one', () => {
    const create = code.replace('SYMBOL', 'RWD').replace('DEC', '0');
    const found = findings(project({ 'apix.yaml': MAP, 'scripts/create.ts': create })).find(f => f.rule === 'hedera/token-create-not-in-map');
    expect(found?.severity).toBe('warning');
    expect(found?.message).toContain('REWARD');
  });

  it('skips a non-literal decimals argument', () => {
    const create = code.replace('SYMBOL', 'REWARD');
    expect(rules(project({ 'apix.yaml': MAP, 'scripts/create.ts': create }))).not.toContain('hedera/token-create-contradicts-map');
  });

  it('does nothing without an apix.yaml', () => {
    const create = code.replace('SYMBOL', 'REWARD').replace('DEC', '0');
    expect(rules(project({ 'scripts/create.ts': create }))).not.toEqual(expect.arrayContaining(['hedera/token-create-contradicts-map', 'hedera/token-create-not-in-map']));
  });

  it('does nothing when the map is invalid (map validate reports that)', () => {
    const create = code.replace('SYMBOL', 'RWD').replace('DEC', '0');
    const root = project({ 'apix.yaml': 'apix: 1\nproject: p\n', 'scripts/create.ts': create });
    expect(rules(root)).not.toContain('hedera/token-create-not-in-map');
  });
});

// --- Regression: the real code from both runs (trimmed for size) --------------

describe('regression: the agent run (real code)', () => {
  // run-a: prices seeded with a literal `25 ether` in a struct compared with msg.value
  const runAMarketplace = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
contract Marketplace is Ownable {
    struct Product { string name; uint256 price; }
    Product[] private products;
    error IncorrectPayment(uint256 expected, uint256 sent);
    constructor(address initialOwner) Ownable(initialOwner) {
        products.push(Product("Hedera Hoodie", 25 ether));
        products.push(Product("Hedera Mug", 10 ether));
    }
    function buy(uint256 productId) external payable {
        uint256 price = products[productId].price;
        if (msg.value != price) revert IncorrectPayment(price, msg.value);
    }
}
`;
  const runATest = `import { ethers } from "hardhat";
const HOODIE_PRICE = ethers.parseEther("25");
it("rejects the wrong amount", async function () {
  await expect(marketplace.connect(alice).buy(0, { value: ethers.parseEther("24") })).to.be.reverted;
});
`;
  // run-b: price passed to _list(…, 25 ether) and stored in a struct field compared with msg.value
  const runBMarketplace = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
contract Marketplace is Ownable {
    struct Product { string name; uint256 price; bool sold; address buyer; }
    Product[] private products;
    error IncorrectPayment(uint256 expected, uint256 sent);
    constructor(address initialOwner) payable Ownable(initialOwner) {
        _list("Hedera Hoodie", 25 ether);
        _list("Dev Mug", 10 ether);
    }
    function listProduct(string calldata name, uint256 price) external onlyOwner returns (uint256) {
        return _list(name, price);
    }
    function _list(string memory name, uint256 price) internal returns (uint256 productId) {
        productId = products.length;
        products.push(Product({ name: name, price: price, sold: false, buyer: address(0) }));
    }
    function buy(uint256 productId) external payable {
        Product storage product = products[productId];
        if (msg.value != product.price) revert IncorrectPayment(product.price, msg.value);
    }
}
`;

  it('run-a: the T3 units bug fires on the real Marketplace.sol (struct seed)', () => {
    const root = project({ 'packages/hardhat/contracts/Marketplace.sol': runAMarketplace, 'packages/hardhat/test/Marketplace.test.ts': runATest });
    const units = findings(root).filter(f => f.rule === 'hedera/ether-units-for-hbar');
    expect(units.length).toBeGreaterThanOrEqual(1); // the 25/10 ether constructor seeds
    expect(units.every(f => f.severity === 'blocker')).toBe(true);
    expect(units.every(f => f.file?.endsWith('Marketplace.sol'))).toBe(true);
    expect(units.map(f => f.line)).toContain(lineOf(runAMarketplace, 'Product("Hedera Hoodie", 25 ether)'));
  });

  it('run-b: the T3 units bug fires on the real Marketplace.sol (list parameter)', () => {
    const root = project({ 'packages/hardhat/contracts/Marketplace.sol': runBMarketplace });
    const units = findings(root).filter(f => f.rule === 'hedera/ether-units-for-hbar');
    expect(units.length).toBeGreaterThanOrEqual(1);
    expect(units.every(f => f.severity === 'blocker')).toBe(true);
    // run-b's authored Marketplace creates no open mint
    expect(rules(root)).not.toContain('hedera/open-mint');
  });
});
