// src/map/__tests__/map.test.ts
//
// The map schema, parser (line-accurate errors), semantic checks and the
// authority review. No network, no keys: fixtures and inline YAML only.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMap, reviewMap, assignIds, validateMap, mapExitCode, jsonSchema } from '../index';

const FIXTURES = path.join(__dirname, '__fixtures__');
const read = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

function lineContaining(text: string, needle: string): number {
  const i = text.split('\n').findIndex(l => l.includes(needle));
  return i + 1;
}

describe('parseMap — valid maps', () => {
  it('accepts a clean map and finds no authority problems', () => {
    const text = read('clean.apix.yaml');
    const parsed = parseMap(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.map).toBeDefined();
    const findings = assignIds(reviewMap(parsed.map!, parsed.lineOf), parsed.lines);
    expect(findings).toEqual([]);
  });

  it('applies defaults (token keys, contract upgrade)', () => {
    const parsed = parseMap('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  s: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  T: { id: { testnet: 0.0.2 } }\n');
    expect(parsed.errors).toEqual([]);
    expect(parsed.map!.tokens.T.keys).toEqual({});
    expect(parsed.map!.contracts).toEqual({});
  });
});

describe('parseMap — structural errors with line numbers', () => {
  it('rejects unknown fields and names the line', () => {
    const text = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: person, account: { testnet: 0.0.1 }, extra: true }\n';
    const parsed = parseMap(text);
    expect(parsed.map).toBeUndefined();
    const err = parsed.errors.find(e => e.message.includes('extra'));
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/unknown field "extra"/);
    expect(err!.line).toBe(5);
  });

  it('rejects a bad account id', () => {
    const parsed = parseMap('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: person, account: { testnet: not-an-id } }\n');
    expect(parsed.map).toBeUndefined();
    expect(parsed.errors.some(e => /Hedera id/.test(e.message) && e.line === 5)).toBe(true);
  });

  it('rejects an unknown holder kind', () => {
    const parsed = parseMap('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: robot, account: { testnet: 0.0.1 } }\n');
    expect(parsed.map).toBeUndefined();
    expect(parsed.errors.length).toBeGreaterThan(0);
  });

  it('reports a YAML syntax error with a line', () => {
    const parsed = parseMap('apix: 1\nproject: p\nholders:\n   : broken\n  bad: [1, 2\n');
    expect(parsed.map).toBeUndefined();
    expect(parsed.errors[0].message).toMatch(/not valid YAML/);
    expect(parsed.errors[0].line).toBeGreaterThan(0);
  });
});

describe('parseMap — semantic errors with line numbers', () => {
  const text = [
    'apix: 1',                                                                 // 1
    'project: sem',                                                            // 2
    'networks: [testnet]',                                                     // 3
    'holders:',                                                                // 4
    '  awa: { kind: person, account: { testnet: 0.0.1 } }',                    // 5
    '  ms: { kind: multisig, threshold: 3, members: [awa, mei], account: { testnet: 0.0.2 } }', // 6
    '  bot: { kind: agent, via: awa, limits: [ { action: mint, token: GONE, max: 5, per: day } ] }', // 7
    'tokens:',                                                                 // 8
    '  TKN:',                                                                  // 9
    '    id: { mainnet: 0.0.3 }',                                              // 10
    '    keys: { admin: ghost }',                                             // 11
    'contracts:',                                                             // 12
    '  C:',                                                                    // 13
    '    id: { testnet: 0.0.4 }',                                             // 14
    '    upgrade: { by: nobody }',                                            // 15
    '',
  ].join('\n');

  const parsed = parseMap(text);
  const has = (re: RegExp, line: number) => parsed.errors.some(e => re.test(e.message) && e.line === line);

  it('is invalid', () => expect(parsed.map).toBeUndefined());
  it('flags threshold greater than members', () => expect(has(/needs 3 signatures but lists only 2/, 6)).toBe(true));
  it('flags a member that is not a holder', () => expect(has(/member names a holder "mei"/, 6)).toBe(true));
  it('flags an agent via a non-service', () => expect(has(/must be a service holder/, 7)).toBe(true));
  it('flags a limit on a token that is not in the map', () => expect(has(/limit on token "GONE"/, 7)).toBe(true));
  it('flags an id on an undeclared network', () => expect(has(/network "mainnet", which is not in networks/, 10)).toBe(true));
  it('flags a token key naming neither a holder nor a contract', () =>
    expect(has(/token "TKN" admin key names "ghost", which is neither a holder under holders nor a contract under contracts/, 11)).toBe(true));
  it('flags a contract upgrade.by naming a missing holder', () => expect(has(/upgrade\.by names a holder "nobody"/, 15)).toBe(true));
});

describe('token keys held by a contract (APIX-55)', () => {
  const base = (keys: string, extraHolders = '') => [
    'apix: 1',
    'project: p',
    'networks: [testnet]',
    'holders:',
    '  ops: { kind: service, account: { testnet: 0.0.1 } }',
    extraHolders,
    'tokens:',
    '  TKN:',
    '    id: { testnet: 0.0.2 }',
    `    keys: ${keys}`,
    'contracts:',
    '  Minter: { id: { testnet: 0.0.3 } }',
    '',
  ].filter(l => l !== '').join('\n') + '\n';

  it('accepts a token key that names a contract from contracts:', () => {
    const parsed = parseMap(base('{ admin: ops, supply: Minter, pause: Minter }'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.map!.tokens.TKN.keys).toEqual({ admin: 'ops', supply: 'Minter', pause: 'Minter' });
  });

  it('does not review a contract-held key as a single-key holder', () => {
    const parsed = parseMap(base('{ admin: Minter, supply: Minter }'));
    expect(parsed.errors).toEqual([]);
    expect(reviewMap(parsed.map!, parsed.lineOf)).toEqual([]);
  });

  it('rejects a name that is both a holder and a contract, on the key line', () => {
    const text = base('{ supply: Minter }', '  Minter: { kind: person, account: { testnet: 0.0.9 } }');
    const parsed = parseMap(text);
    expect(parsed.map).toBeUndefined();
    const err = parsed.errors.find(e => /both a holder and a contract/.test(e.message));
    expect(err).toBeDefined();
    expect(err!.line).toBe(lineContaining(text, 'keys:'));
  });

  it('still requires a treasury and a contract admin_key to name a holder', () => {
    const text = base('{ supply: Minter }').replace('    keys:', '    treasury: Minter\n    keys:');
    expect(parseMap(text).errors.some(e => /treasury names a holder "Minter"/.test(e.message))).toBe(true);
  });
});

describe('decided token values — schema and cross-checks', () => {
  const firstError = (text: string, re: RegExp) => parseMap(text).errors.find(e => re.test(e.message));

  it('accepts a full token with every decided value, integer or string max_supply', () => {
    const text = [
      'apix: 1', 'project: full', 'networks: [testnet]',
      'holders:', '  shop: { kind: service, account: { testnet: 0.0.1 } }',
      'tokens:', '  REWARD:', '    id: { testnet: 0.0.2 }',
      '    symbol: REWARD', '    type: fungible', '    decimals: 6',
      '    supply_type: finite', '    max_supply: "1000000000000"',
      '    treasury: shop', '    caveats: ["minted only by the shop"]', '',
    ].join('\n');
    const parsed = parseMap(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.map!.tokens.REWARD.max_supply).toBe('1000000000000'); // stored as a string
    // a YAML integer is accepted too and stored as a string
    const asInt = parseMap(text.replace('"1000000000000"', '1000000000'));
    expect(asInt.errors).toEqual([]);
    expect(asInt.map!.tokens.REWARD.max_supply).toBe('1000000000');
  });

  it('all existing fixtures still validate unchanged', () => {
    for (const name of ['clean.apix.yaml', 'risky.apix.yaml']) {
      expect(parseMap(read(name)).errors).toEqual([]);
    }
  });

  it('rejects decimals out of range, on its line', () => {
    const text = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  s: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  T:\n    id: { testnet: 0.0.2 }\n    decimals: 20\n';
    const err = firstError(text, /decimals must be a whole number from 0 to 18/);
    expect(err).toBeDefined();
    expect(err!.line).toBe(lineContaining(text, 'decimals: 20'));
  });

  it('rejects "1e9" for max_supply, on its line', () => {
    const text = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  s: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  T:\n    id: { testnet: 0.0.2 }\n    supply_type: finite\n    max_supply: "1e9"\n';
    const err = firstError(text, /max_supply must be a whole number/);
    expect(err).toBeDefined();
    expect(err!.line).toBe(lineContaining(text, 'max_supply: "1e9"'));
  });

  it('rejects an unquoted integer above 2^53-1 (it would silently round), on its line', () => {
    const text = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  s: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  T:\n    id: { testnet: 0.0.2 }\n    supply_type: finite\n    max_supply: 12345678901234567\n';
    const err = firstError(text, /too large to write as a plain number/);
    expect(err).toBeDefined();
    expect(err!.line).toBe(lineContaining(text, 'max_supply: 12345678901234567'));
  });

  it('accepts the same large value quoted and stores it exactly', () => {
    const text = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  s: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  T:\n    id: { testnet: 0.0.2 }\n    supply_type: finite\n    max_supply: "12345678901234567"\n';
    const parsed = parseMap(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.map!.tokens.T.max_supply).toBe('12345678901234567');
  });

  const tok = (body: string[]) =>
    ['apix: 1', 'project: p', 'networks: [testnet]', 'holders:', '  s: { kind: service, account: { testnet: 0.0.1 } }', 'tokens:', '  T:', '    id: { testnet: 0.0.2 }', ...body, ''].join('\n');

  it('flags a treasury naming a missing holder, on its line', () => {
    const text = tok(['    treasury: ghost']);
    const err = firstError(text, /treasury names a holder "ghost"/);
    expect(err).toBeDefined();
    expect(err!.line).toBe(lineContaining(text, 'treasury: ghost'));
  });

  it('flags max_supply on an infinite supply, on the max_supply line', () => {
    const text = tok(['    supply_type: infinite', '    max_supply: "1000"']);
    const err = firstError(text, /max_supply only applies to a finite supply/);
    expect(err!.line).toBe(lineContaining(text, 'max_supply: "1000"'));
  });

  it('flags a finite supply with no max_supply, on the supply_type line', () => {
    const text = tok(['    supply_type: finite']);
    const err = firstError(text, /a finite supply needs max_supply/);
    expect(err!.line).toBe(lineContaining(text, 'supply_type: finite'));
  });

  it('flags max_supply with no supply_type, on the max_supply line', () => {
    const text = tok(['    max_supply: "1000"']);
    const err = firstError(text, /max_supply needs supply_type: finite/);
    expect(err!.line).toBe(lineContaining(text, 'max_supply: "1000"'));
  });

  it('flags an NFT with non-zero decimals, on the decimals line', () => {
    const text = tok(['    type: nft', '    decimals: 2']);
    const err = firstError(text, /an NFT has 0 decimals/);
    expect(err!.line).toBe(lineContaining(text, 'decimals: 2'));
  });
});

describe('reviewMap — authority findings', () => {
  const text = read('risky.apix.yaml');
  const parsed = parseMap(text);
  const findings = assignIds(reviewMap(parsed.map!, parsed.lineOf), parsed.lines);
  const byRule = (rule: string) => findings.filter(f => f.rule === rule);

  it('is a valid map', () => expect(parsed.errors).toEqual([]));

  it('raises the Wasabi blocker when one holder has admin and upgrade with no timelock', () => {
    const blocker = byRule('map/admin-and-upgrade-no-timelock');
    expect(blocker).toHaveLength(1);
    expect(blocker[0].severity).toBe('blocker');
    expect(blocker[0].line).toBe(lineContaining(text, 'upgrade: { by: awa }'));
  });

  it('warns on single-key admin for both the token and the contract', () => {
    expect(byRule('map/single-key-admin')).toHaveLength(2);
  });

  it('warns on a supply key held by a person', () => {
    expect(byRule('map/supply-key-held-by-person')).toHaveLength(1);
  });

  it('warns on a single-key upgrade right', () => {
    expect(byRule('map/single-key-upgrade')).toHaveLength(1);
  });

  it('sorts blockers before warnings', () => {
    expect(findings[0].severity).toBe('blocker');
  });

  it('gives every finding a 16-hex id', () => {
    for (const f of findings) expect(f.id).toMatch(/^[0-9a-f]{16}(#\d+)?$/);
  });
});

describe('finding ids are stable across unrelated edits', () => {
  it('keeps the same id when a comment shifts the lines', () => {
    const base = read('risky.apix.yaml');
    const shifted = '# a new comment at the top\n# and another\n' + base;
    const idOf = (text: string, rule: string) => {
      const parsed = parseMap(text);
      return assignIds(reviewMap(parsed.map!, parsed.lineOf), parsed.lines).find(f => f.rule === rule)!.id;
    };
    expect(idOf(shifted, 'map/admin-and-upgrade-no-timelock')).toBe(idOf(base, 'map/admin-and-upgrade-no-timelock'));
  });
});

describe('validateMap / mapExitCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-map-'));
  const write = (body: string) => fs.writeFileSync(path.join(dir, 'apix.yaml'), body);

  it('exit 0 for a clean valid map', () => {
    write(read('clean.apix.yaml'));
    const result = validateMap(dir);
    expect(result.valid).toBe(true);
    expect(mapExitCode(result)).toBe(0);
  });

  it('exit 1 for a valid map with blockers', () => {
    write(read('risky.apix.yaml'));
    expect(mapExitCode(validateMap(dir))).toBe(1);
  });

  it('exit 2 for an invalid map', () => {
    write('apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  a: { kind: robot }\n');
    const result = validateMap(dir);
    expect(result.valid).toBe(false);
    expect(mapExitCode(result)).toBe(2);
  });

  it('exit 2 when the map is missing', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-nomap-'));
    const result = validateMap(empty);
    expect(result.found).toBe(false);
    expect(mapExitCode(result)).toBe(2);
  });
});

describe('jsonSchema', () => {
  it('produces an object schema with the top-level fields', () => {
    const schema = jsonSchema() as { type: string; properties: Record<string, unknown> };
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['apix', 'project', 'networks', 'holders', 'tokens', 'contracts']));
  });

  it('matches the committed apix.schema.json', () => {
    const committed = path.join(__dirname, '..', '..', '..', 'apix.schema.json');
    expect(JSON.parse(fs.readFileSync(committed, 'utf8'))).toEqual(jsonSchema());
  });
});

describe('proof (APIX-45)', () => {
  const base = 'apix: 1\nproject: p\nnetworks: [testnet]\nholders:\n  svc: { kind: service, account: { testnet: 0.0.5 } }\n';
  it('is optional', () => {
    expect(parseMap(base).errors).toEqual([]);
  });
  it('takes one topic id per network', () => {
    const parsed = parseMap(`${base}proof:\n  topic: { testnet: 0.0.123 }\n`);
    expect(parsed.errors).toEqual([]);
    expect(parsed.map?.proof?.topic.testnet).toBe('0.0.123');
  });
  it.each([
    ['a bad id', 'proof:\n  topic: { testnet: abc }\n'],
    ['an unknown network', 'proof:\n  topic: { devnet: 0.0.1 }\n'],
    ['no topic', 'proof: {}\n'],
    ['an unknown field', 'proof:\n  topic: { testnet: 0.0.1 }\n  admin: x\n'],
  ])('rejects %s', (_label, yaml) => {
    expect(parseMap(base + yaml).errors.length).toBeGreaterThan(0);
  });
});
