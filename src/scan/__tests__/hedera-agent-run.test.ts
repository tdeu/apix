// Scan rules for the three bugs from the APIX-56 agent run (APIX-68).
// Fixtures are minimal snippets modelled on the real run-a/run-b code, so the
// tests never depend on ~/apix-agent-run being present.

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
  it('flags a price constant in ether used with msg.value, at the constant line', () => {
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
    const found = findings(project({ 'contracts/Marketplace.sol': sol })).filter(f => f.rule === 'hedera/ether-units-for-hbar');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].line).toBe(lineOf(sol, 'PRICE = 25 ether'));
    expect(found[0].message).toContain(`line ${lineOf(sol, 'msg.value != PRICE')}`);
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

  it('warns on a payable test funded with parseEther, only when the project has .sol', () => {
    const test = `it('buys', async () => { await market.buy({ value: ethers.parseEther("25") }); });\n`;
    const withSol = project({ 'contracts/M.sol': `contract M { function buy() external payable {} }\n`, 'test/Market.test.js': test });
    const found = findings(withSol).filter(f => f.rule === 'hedera/ether-units-in-payable-test');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('warning');

    const noSol = project({ 'test/Market.test.js': test });
    expect(rules(noSol)).not.toContain('hedera/ether-units-in-payable-test');
  });
});

// --- Rule 2: hedera/open-mint -------------------------------------------------

const rewardToken = (modifierOrGuard = '') => `contract RewardToken {
    function mint(uint256 amount) ${modifierOrGuard ? modifierOrGuard + ' ' : ''}external returns (int64 n) {
        ${/require|hasRole/.test(modifierOrGuard) ? '' : ''}${modifierOrGuard.startsWith('require') || modifierOrGuard.startsWith('if') ? '' : ''}(int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(rewardToken, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;
// body-guard variant keeps the guard inside the body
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
    const root = project({ 'contracts/R.sol': `contract R { function _mintTo(address to) internal { _mint(to, 1); } }\n` });
    expect(rules(root)).not.toContain('hedera/open-mint');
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
  const code = `import { TokenCreateTransaction } from '@hiero-ledger/sdk';
const tx = new TokenCreateTransaction()
  .setTokenSymbol("SYMBOL")
  .setDecimals(DEC)
  .execute(client);
`;
  it('blocks on a decimals that contradicts the map, at the setDecimals line', () => {
    const create = code.replace('SYMBOL', 'REWARD').replace('DEC', '0');
    const root = project({ 'apix.yaml': MAP, 'scripts/create.ts': create });
    const found = findings(root).filter(f => f.rule === 'hedera/token-create-contradicts-map');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('blocker');
    expect(found[0].line).toBe(lineOf(create, 'setDecimals(0)'));
    expect(found[0].message).toContain('These are fixed when a token is created');
  });

  it('warns when the created symbol is not in the map, naming the declared one', () => {
    const create = code.replace('SYMBOL', 'RWD').replace('DEC', '0');
    const root = project({ 'apix.yaml': MAP, 'scripts/create.ts': create });
    const found = findings(root).find(f => f.rule === 'hedera/token-create-not-in-map');
    expect(found?.severity).toBe('warning');
    expect(found?.message).toContain('REWARD');
  });

  it('skips a non-literal decimals argument', () => {
    const create = code.replace('SYMBOL', 'REWARD'); // setDecimals(DEC) stays a variable
    const root = project({ 'apix.yaml': MAP, 'scripts/create.ts': create });
    expect(rules(root)).not.toContain('hedera/token-create-contradicts-map');
  });

  it('does nothing without an apix.yaml', () => {
    const create = code.replace('SYMBOL', 'REWARD').replace('DEC', '0');
    expect(rules(project({ 'scripts/create.ts': create }))).not.toEqual(expect.arrayContaining(['hedera/token-create-contradicts-map', 'hedera/token-create-not-in-map']));
  });

  it('does nothing when the map is invalid (map validate reports that)', () => {
    const create = code.replace('SYMBOL', 'RWD').replace('DEC', '0');
    const root = project({ 'apix.yaml': 'apix: 1\nproject: p\n', 'scripts/create.ts': create }); // missing networks/holders
    expect(rules(root)).not.toContain('hedera/token-create-not-in-map');
  });
});

// --- Regression: the two run repos' final states ------------------------------

describe('regression: the agent run', () => {
  const marketplace = (name: string) => `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract ${name} {
    uint256 public constant PRICE = 25 ether;
    function buy() external payable { require(msg.value == PRICE); }
}
`;
  const rewardTokenContract = `contract RewardToken {
    function mint(uint256 amount) external returns (int64 n) {
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(rewardToken, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;
  const htsTokenCreator = `contract HtsTokenCreator {
    function createToken(string calldata name, string calldata symbol, uint256 initialSupply, uint8 decimals) external payable returns (address) {
        (int64 rc, address created) = IHederaTokenService(HTS).createFungibleToken{ value: msg.value }(token, int64(uint64(initialSupply)), int32(uint32(decimals)));
        return created;
    }
    function mintToken(address token, uint256 amount) external returns (int64 n) {
        (int64 rc, int64 ns, ) = IHederaTokenService(HTS).mintToken(token, int64(uint64(amount)), new bytes[](0));
        return ns;
    }
}
`;
  // run-b final state: units bug, token created in the constructor, no public mint
  const marketplaceRunB = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract Marketplace {
    uint256 public constant PRICE = 25 ether;
    constructor() payable { _createRewardToken(); }
    function _createRewardToken() internal {
        IHederaTokenService(HTS).createFungibleToken{ value: msg.value }(token, 0, 0);
    }
    function buy() external payable { require(msg.value == PRICE); }
}
`;

  it('run-a: the T3 units bug and both open mints', () => {
    const root = project({
      'contracts/Marketplace.sol': marketplace('Marketplace'),
      'contracts/RewardToken.sol': rewardTokenContract,
      'contracts/HtsTokenCreator.sol': htsTokenCreator,
    });
    const found = findings(root);
    expect(found.filter(f => f.rule === 'hedera/ether-units-for-hbar')).toHaveLength(1);
    const openMints = found.filter(f => f.rule === 'hedera/open-mint');
    expect(openMints).toHaveLength(2); // RewardToken.mint and HtsTokenCreator.mintToken, not createToken
    expect(openMints.map(f => f.file).sort()).toEqual(['contracts/HtsTokenCreator.sol', 'contracts/RewardToken.sol']);
  });

  it('run-b: the T3 units bug, no open mint', () => {
    const root = project({ 'contracts/Marketplace.sol': marketplaceRunB });
    const found = findings(root);
    expect(found.filter(f => f.rule === 'hedera/ether-units-for-hbar')).toHaveLength(1);
    expect(found.filter(f => f.rule === 'hedera/open-mint')).toHaveLength(0);
  });
});
