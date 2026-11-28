// scripts/release-check.mjs
//
// Reproduce what a user gets from `npm install apix-hedera` — the layout our
// local-tarball checks never saw, because installing a local .tgz ignores the
// bundled shrinkwrap. Here we pack, unpack, and run `npm ci` with the bundled
// npm-shrinkwrap.json as the ROOT lockfile (which npm honours), then load the
// Hedera SDK and drive the CLI. This is the check that would have caught the
// 2.3.0-beta protobufjs crash. Run with `npm run release:check`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-release-check-'));
const win = process.platform === 'win32';

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', shell: win, ...opts });
}
function must(cmd, args, opts = {}) {
  const r = run(cmd, args, opts);
  if (r.status !== 0) {
    console.error(r.stdout ?? '');
    console.error(r.stderr ?? '');
    throw new Error(`\`${cmd} ${args.join(' ')}\` failed (exit ${r.status})`);
  }
  return r;
}

try {
  console.log('release:check — reproducing a registry install from the tarball\n');

  // 1. Pack (prepack cleans, builds dist, and stages npm-shrinkwrap.json into the tarball).
  const packed = must('npm', ['pack', '--silent', '--pack-destination', work], { cwd: root }).stdout.trim().split('\n').pop().trim();
  const tarball = path.join(work, packed);

  // 2. Unpack the package.
  must('tar', ['-xzf', tarball, '-C', work]);
  const pkg = path.join(work, 'package');

  // 3. The bundled npm-shrinkwrap.json is the root lockfile; `npm ci` honours it.
  //    The shrinkwrap is production-only (what a consumer gets), so drop the dev
  //    dependencies from package.json too, or `npm ci` would reject the mismatch.
  if (!fs.existsSync(path.join(pkg, 'npm-shrinkwrap.json'))) throw new Error('npm-shrinkwrap.json is not in the tarball');
  const pkgJsonPath = path.join(pkg, 'package.json');
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  delete pkgJson.devDependencies;
  fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2));
  must('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: pkg });
  console.log('✔ npm ci --omit=dev with the shipped shrinkwrap (production tree)');

  // 4. The CLI starts and reports the shipped version.
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const version = must('node', ['dist/cli/index.js', '--version'], { cwd: pkg }).stdout.trim();
  if (version !== expected) throw new Error(`apix --version is ${version}, expected ${expected}`);
  console.log(`✔ apix --version → ${version}`);

  // 5. The Hedera SDK and proto load — the thing that crashed with the missing protobufjs.
  must('node', ['-e', "require('@hiero-ledger/sdk'); require('@hiero-ledger/proto'); require('protobufjs/minimal.js');"], { cwd: pkg });
  console.log('✔ @hiero-ledger/sdk, @hiero-ledger/proto and protobufjs/minimal.js all resolve');

  // 6. `apix verify` with the mirror pointed at a dead host: the chain step must
  //    report "unreadable", never crash on a missing module.
  const fixture = path.join(work, 'fixture');
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(
    path.join(fixture, 'apix.yaml'),
    'apix: 1\nproject: release-check\nnetworks: [testnet]\nholders:\n  op: { kind: service, account: { testnet: 0.0.1 } }\ntokens:\n  TKN:\n    id: { testnet: 0.0.100 }\n    keys: { admin: op }\n',
  );
  const verify = run('node', ['dist/cli/index.js', 'verify', fixture, '--network', 'testnet', '--no-history'], {
    cwd: pkg,
    env: { ...process.env, APIX_MIRROR_URL: 'http://127.0.0.1:9', NO_COLOR: '1' },
  });
  const out = `${verify.stdout ?? ''}${verify.stderr ?? ''}`;
  if (/Cannot find module/.test(out)) {
    console.error(out);
    throw new Error('apix verify crashed with a missing module');
  }
  if (!/could not be read|unread/i.test(out) || !/Not verified|Verified/.test(out)) {
    console.error(out);
    throw new Error('apix verify did not run the chain step to a verdict');
  }
  console.log('✔ apix verify ran: chain step reported unreadable (no module crash)');

  console.log('\nrelease:check passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
