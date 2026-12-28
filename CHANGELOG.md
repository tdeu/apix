# Changelog

## Unreleased

### Added

- `apix check` and `apix verify`: contracts that manage tokens, and contract
  source verification (APIX-55).
  - In `apix.yaml`, a token key may now name a contract from `contracts:`
    (e.g. `supply: Minter`): the contract manages the token through that
    key. `map validate` rejects a name that is neither a holder nor a
    contract, or is both. A token's `treasury` and a contract's `admin_key`
    still name holders.
  - `check` then requires the contract's id in that key on-chain (a
    contract-id or delegatable contract-id key): `check/contract-not-in-token-key`
    (blocker) when the key leaves it out, `check/contract-key-needs-cosigner`
    (warning) when it is in an m-of-n key with m > 1, so the contract cannot
    act alone. An unset key is `check/key-missing` (warning), as for holders.
    Known limit: threshold keys are read flattened, so a contract inside a
    nested list counts as a direct member.
  - Each contract `check` reads is looked up on HashScan's Smart Contract
    Verification service, which is Sourcify (`server-verify.hashscan.io`
    redirects to `sourcify.dev/server`; one public GET per contract, no key,
    only the public EVM address is sent). `check/contract-unverified` (info)
    when the source is not verified; `check/contract-verification-unreadable`
    (info) when no answer came, never read as verified. Neither changes the
    verdict or the exit code. `--no-verification` skips the lookup;
    `APIX_SOURCIFY_URL` points it at another Sourcify server. The MCP
    `apix_check` / `apix_verify` tools and the GitHub Action do the lookup
    too.
  - `apix brief` marks a contract-held key, e.g. `supply Minter (contract)`.
  See [docs/map.md](docs/map.md#what-apix-check-compares).

- `apix accept <finding-id> --reason "..."` (APIX-74): accepted findings now
  expire when the code changes. The command records the acceptance in
  `apix.allowlist.json`, with who accepted it (git user.name and user.email,
  or `--by`), when, and a fingerprint of exactly what was reviewed:
  - most code rules: the flagged line;
  - the two operator-route rules: the whole route file;
  - a key in git history: the commits that hold it;
  - a map finding: the map values it is about;
  - a chain finding: the map and chain values it compared, per network.

  While the fingerprint matches, `scan`, `map validate`, `check` and `verify`
  don't count the finding. Moving unrelated lines doesn't change that.
  `map validate` and `check` findings can now be accepted too (before, only
  `scan` read the allow-list). When the code or value changes, the
  acceptance expires and the finding comes back with "previously accepted on
  <date> by <who>: the code changed since".

  `verify`, its `--json` and `--write` artifact, and the PR comments list
  every accepted blocker ("1 blocker accepted: <id>, reason, by, date"). The
  HCS proof gets an optional `accepted` count, shown by `apix proof list` as
  "PASS, 1 blocker accepted". Proofs without it still validate.

  `apix accept` refuses an unknown id, a missing reason, a reason that
  contains a private key, and any failed chain read (a failed read is never
  accepted). Entries written by hand before (id and reason only) keep
  working as before and are listed once per run as "legacy acceptance, no
  fingerprint: run apix accept again to pin it". Known limit: for rules that
  trace across files (`hedera/ether-units-for-hbar`,
  `hedera/tests-without-hedera-network`) only the flagged line is pinned.
  See [docs/commands.md](docs/commands.md).

- `apix scan` warns about payable or HTS code tested only with Ethereum
  semantics (APIX-80): `hedera/tests-without-hedera-network` fires when the
  project has a `payable` Solidity function or uses the HTS precompile
  (`0x167`, `IHederaTokenService`/`HederaTokenService`, the token-creation
  calls) and has contract tests (Hardhat `test/`, Foundry `.t.sol`), but no
  Hedera network is set for them: no network with a Hedera chain id (295,
  296, 297, 298) or relay URL (Hashio, Solo's `:37546`, the older `:7546`) in
  `hardhat.config.*` (the in-process `hardhat` network does not count, even
  with chain id 296), no `--network` to one in `package.json` scripts,
  Makefile, justfile or GitHub workflows, and no Hedera endpoint in the
  tests. These tests cannot catch tinybar prices or HTS errors, which is how
  both APIX-56 agent runs shipped a `25 ether` price with green tests. A
  warning only; when the setup cannot be read (URLs from env vars or code,
  spread networks) it does not fire. A Foundry fork of Hedera (`--fork-url`,
  `[rpc_endpoints]`, `vm.createSelectFork`) does not count as tested on
  Hedera, since `forge test` still runs in a local EVM: it is reported as
  `hedera/fork-tests-without-hedera-network` (info), unless a
  `forge script --broadcast` to Hedera or a Hardhat Hedera network in the
  same project runs the flows on Hedera. The fix gives the Hardhat network
  snippet for Solo (`http://127.0.0.1:37546`, chain id 298) and testnet
  (`https://testnet.hashio.io/api`, 296) with accounts from env vars, and
  `npx hardhat test --network solo`.

- `apix proof badge` (APIX-46): a README badge for the project's latest
  proof, read from its topic through the public mirror node (no keys). It is a
  static shields.io image, "APIX | verified · <network>", linked to the proof's
  message on HashScan (`/transaction/<consensus timestamp>/message`), with the
  proof's number and date in the alt text. Only a passing, reproducible proof
  gets a badge, and only for a network its chain check ran on: a failing or
  self-reported latest proof, a pass that did not check that network, an
  invalid latest message or an untrustworthy topic gets none, and the reason
  is printed (exit 1). `--readme` writes it into `README.md` between
  `<!-- apix:badge -->` and `<!-- /apix:badge -->`, under the first heading
  the first time and in place after that, and removes the block (markers
  included) when the latest proof gets no badge; the rest of the file is
  unchanged.
  No proof on the topic exits 2. `apix proof publish` now also prints the
  proof's message link and, when it qualifies, the badge. APIX's own README
  shows the badge for its testnet proof #1.

- The GitHub Action has a `chain` input (APIX-98). `chain: 'false'` runs
  `scan` and `map validate` and skips the chain check on purpose: the PR
  comment and the job log say "Chain check skipped by configuration", and a
  skipped chain is never counted as a pass. The default stays `'true'`.
  APIX's own workflow uses it, so APIX's PRs do not depend on testnet.

- The Claude Code PreToolUse hook also blocks high-confidence generic
  secrets written into code (APIX-79, part 3; gitleaks in the Action and in
  `apix scan`, parts 1 and 2, come separately): AWS access key IDs
  (`AKIA`/`ASIA`), Stripe live secret and restricted keys (`sk_live_`,
  `rk_live_`), GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`,
  `github_pat_`), Slack tokens (`xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`),
  Anthropic and OpenAI API keys (`sk-ant-`, `sk-proj-`), Google API keys
  (`AIza`), PEM private key blocks (also inside a JSON service account) and
  database URLs with a password (postgres, mysql, mongodb, redis, amqp).
  It takes the same path as the Hedera key check: a `deny`, the same allowance
  for local `.env` files, and evidence masked to the first 6 characters.
  Placeholder passwords (`password`, `pass`, `changeme`, `<...>`, `${...}`,
  `$VAR`, `****`, empty), localhost database URLs in test or example files,
  Stripe test keys and AWS's documentation keys (ending in `EXAMPLE`) pass.
  Only prefixed, well-shaped values match: no entropy guessing.

- `apix scan` warns about hallucinated or squatted Hedera packages (APIX-84):
  `hedera/unknown-hedera-package` (warning, never a blocker) reports a
  `package.json` dependency whose name looks like a Hedera package (hedera,
  hashgraph, hiero, hbar, hashconnect, hashpack) but is not on APIX's list of
  known Hedera packages: the `@hiero-ledger`, `@hashgraph` and
  `@hashgraphonline` scopes plus a few names checked on npm
  (`src/scan/known-packages.ts`). It suggests the closest known name when
  there is an obvious one. `hedera/moved-hedera-package` (info) points
  `hedera-agent-kit` to `@hashgraph/hedera-agent-kit` (v4) and `hashconnect`
  (deprecated by HashPack, shutdown announced for 2026) to
  `@hashgraph/hedera-wallet-connect`. The list is local: no network at scan time.

- Gemini CLI support (APIX-89): `apix rules` also writes its managed block to
  `GEMINI.md` when the project has a `GEMINI.md` or a `.gemini/` folder (Gemini
  CLI reads `GEMINI.md`, not `AGENTS.md`, by default). Same block and version
  as the other files, updated in place on rerun; nothing outside the block is
  touched, and no `GEMINI.md` is created in projects without Gemini.
  [docs/mcp.md](docs/mcp.md) shows how to add `apix mcp` and Hedera's docs MCP
  to `.gemini/settings.json`.

- `apix proof init | publish | list` (APIX-45, APIX-97): a project publishes
  the result of `apix verify`, pass or fail, to its own HCS topic and anyone
  can read it back with no keys. The proof holds the commit, counts and hashes,
  never paths, messages or code; it is "reproducible" from a clean tree and
  "self-reported" with `--allow-dirty`. Project topics have the project's key as
  submit key and no admin key, so nobody can change or delete them. Projects
  are listed in an HCS-2 registry (testnet). See [docs/proof.md](docs/proof.md).
  **`apix.yaml` gains an optional `proof:` field; older APIX versions reject a
  map that has it, so upgrade APIX everywhere it reads the map (CI included)
  before committing it.**

- `apix scan` has two rules about **who signs a transaction** (raised in Hedera's
  review: keep the operator on the backend, let users sign in the frontend). Both
  only look at Next.js server routes (`app/**/route.ts`, `pages/api/**`), never at
  client code or scripts:
  - `hedera/operator-signs-for-user` — a route that transfers or associates tokens
    for an account taken from the request, signed with the operator key. A blocker
    when the sender account comes straight from the request body, a warning
    otherwise. The user's own wallet should sign these.
  - `hedera/unprotected-operator-route` — a route that creates a token, mints, or
    transfers from the treasury with the operator key and no visible access check
    (an `Authorization`/`Bearer` or session check, or a middleware matcher covering
    the route). A blocker when it mints or moves treasury assets with no middleware
    present, a warning otherwise. Anyone who can reach the URL can spend the
    operator's authority.
- Launch cost engine (APIX-60), an internal library for the upcoming ready
  command (APIX-40), with no command of its own yet. Given a list of Hedera
  operations and counts (token create, mints, transfers, topic messages,
  contract deploys and calls, ...), it returns the cost in USD and HBAR, priced
  by the network. Fees come from the mirror node's fee estimate for unsigned
  transactions, and HBAR from the current exchange rate. Gas is priced from a
  caller-supplied gas figure. A price that cannot be read is reported as
  unavailable, never guessed. How it works and its limits:
  [docs/costs.md](docs/costs.md).

### Changed

- **Behaviour change (generated apps, `apix add consensus`):**
  `POST /api/consensus/topics` and `POST /api/consensus/messages` are now
  admin routes (APIX-100). They had no access check, so anyone who could
  reach them could spend the operator's HBAR and post as the operator (whose
  key is the topic's submit key by default). They now call `guardAdmin`
  first, like the `hts` admin routes: rate limit, then
  `Authorization: Bearer $ADMIN_API_TOKEN` (refused when unset, no default).
  `add consensus` now also writes `src/lib/hedera/admin-guard.ts` (left
  alone if `add hts` already wrote the same file). Callers of these routes
  must send the admin token. The next steps name the admin routes generated
  and mark them "(admin)".
  `apix scan`: `hedera/unprotected-operator-route` now also covers routes
  that call the generated `consensusManager` or `smartContractManager`
  (before, only `htsManager` and direct SDK use were recognised), and three
  more operator actions, each a warning: creating an HCS topic (it was
  described as "creates a token" before), submitting HCS messages, and
  deploying or executing a contract (`callContract`, a read-only query, is
  not flagged). A freshly generated `consensus` + `hts` + `wallet` app
  scans clean of both operator rules (a test enforces this).

- Generated apps (`apix add hts`): the admin routes (`create`, `mint`,
  `transfer`) are now rate-limited (APIX-91). They call a new generated
  module, `src/lib/hedera/admin-guard.ts`, before anything else. It allows
  10 calls per minute per client IP (set `ADMIN_RATE_LIMIT_PER_MINUTE` to
  change it), then answers HTTP 429 with a `Retry-After` header. The limit
  runs before the admin token check, so failed guesses count. The
  `Authorization: Bearer $ADMIN_API_TOKEN` check moved into the same module
  and now compares the token in constant time. It still refuses when
  `ADMIN_API_TOKEN` is unset, with no default. Known limits, documented in
  [docs/integrations.md](docs/integrations.md#admin-rate-limit): the counts
  are kept in memory per server instance, so on serverless hosts use a
  shared store such as Upstash for one shared limit; the client IP comes from
  `x-forwarded-for`, which is only trustworthy behind a host or proxy that
  sets it. `apix scan` recognises a `guardAdmin(...)` or `requireAdmin(...)`
  call as an access check for `hedera/unprotected-operator-route` and
  `hedera/operator-signs-for-user`. A newly generated `hts` + `wallet` app
  scans clean of both rules (a test now enforces this).

- The agent rules (`apix rules`, rules version 5) now say to test payable and
  HTS code on Solo (Hedera's local network) or testnet, not only on Hardhat's
  in-process network (APIX-80). It replaces the older "test anything payable
  against testnet" line. Re-run `apix rules` to update the rules files.

- **Behaviour change (GitHub Action):** an empty `networks` input is now
  refused and fails the job (APIX-98). Before, it checked no chain without
  saying so. This only affects a setup that silently checked nothing; to skip
  the chain check on purpose, use `chain: 'false'`.

- Topics created by APIX and by generated apps now have a submit key by
  default; an open topic is an explicit opt-out. (APIX-92)
  - Generated apps (`apix add consensus`): `consensusManager.createTopic` and
    `POST /api/consensus/topics` set the operator's public key as submit key
    unless `openSubmit: true` is passed. The old opt-in `restrictSubmit` is
    gone and is ignored if sent.
  - APIX's library: `hedera-operations.createTopic` sets the operator's key as
    submit key unless `openSubmit: true`. The old `submitKey` option is
    removed.
  - Submitting messages needs nothing new: the operator signs every message,
    and its key is the submit key.
- `docs/MAINNET_PROOF.md` records that the mainnet proof topic `0.0.10917504`
  has no admin key and no submit key, so anyone can post to it. It is a proof
  artifact only and must never be reused for verification records.
- The GitHub Action now computes its verdict with the same scan, map, chain
  and totals code as `apix verify` (APIX-85), so CI and the CLI cannot
  disagree. Visible effects:
  - The `blockers` output now counts a chain check that could not run
    (e.g. an unreachable mirror node) as one blocker, as `apix verify` does
    (it was 0, although the check already failed). When some mirror reads
    fail, that network's findings are now counted in `blockers`/`warnings`
    too (they were left out).
  - A network listed in `networks` that `apix.yaml` does not declare is
    shown as skipped, as in `apix verify`, instead of an empty chain check.
  - A value in `networks` other than `testnet`/`mainnet` now fails the job
    before anything runs, with a clear message (it was reported as an
    unreachable mirror node).
  - A repo without `apix.yaml` still gets no "no production map" warning in
    CI (unlike `apix verify`), so `fail-on: warning` does not start failing
    such repos.
- `apix verify` (and the Action): a mirror read that failed without producing
  a finding (e.g. a holder account read for a key that is unset on-chain) now
  counts as a chain blocker, so the result is "not verified" rather than
  "verified": whatever cannot be read is a blocker, never a pass. The error
  of a chain check that could not run is now masked like other output.
## 2.3.0 (2026-12-02)

2.3.0 is the first stable release of what the 2.3.0 betas shipped: `scan`, the
production map (`map validate`, `map draft`, `map schema`), `check`, `verify`,
`brief`, the agent rules and Claude Code hooks, the MCP server (with the MCP
SDK as an optional peer dependency), SARIF output and `release:check`. Plain
`npm install apix-hedera` now installs it — the commands are no longer behind
the `next` tag.

### Added

- The agent rules (`apix rules`) now tell coding agents to look up Hedera
  behaviour (fees, keys, HTS, accounts, EVM differences) in Hedera's own docs
  before writing code — the `hedera-docs` MCP server (`search_hedera`) if it is
  configured, otherwise `docs.hedera.com` — rather than relying on Ethereum
  habits or memory (`RULES_VERSION` bumped to 4). After writing the rules,
  `apix rules` prints a one-line tip on how to add the `hedera-docs` MCP server
  when it is not already configured in the project's `.mcp.json` or
  `.cursor/mcp.json`. Detection is read-only and best effort; APIX never writes
  or modifies an MCP config file. A new "Hedera's docs MCP" section in
  [docs/mcp.md](docs/mcp.md) has the setup for Claude Code, Cursor and Codex
  (APIX-76).

## 2.3.0-beta.3 (2026-12-01)

### Added

- `apix map draft` writes a first production map (`apix.draft.yaml`) for an
  existing project: it finds token and contract ids in the repository (env
  files, `0.0.N` literals assigned to names like `tokenId`, Scaffold-HBAR's
  `deployedContracts.ts`), reads who controls them through the public mirror
  node, and marks everything that needs a decision with a `# review` comment.
  It never touches `apix.yaml`, never reads a key-looking variable, and leaves
  out what it cannot establish; a failed chain read stops the draft (exit 2)
  and names the entity. Docs: [docs/map.md](docs/map.md) (APIX-39).
- `apix mcp` starts a local MCP server (stdio) so coding agents (Claude Code,
  Codex, Cursor or any MCP client) can call APIX's checks as seven read-only
  tools: `apix_scan`, `apix_map_validate`, `apix_map_schema`, `apix_map`,
  `apix_check`, `apix_verify` and `apix_brief`. Each result is a one-line
  verdict, then the same JSON as the matching command's `--json`. The tools
  only read inside one folder (the start folder or `--root`), never write
  files, send transactions or read private keys, and mask secrets to 6
  characters. Setup: [docs/mcp.md](docs/mcp.md).
- The MCP SDK (`@modelcontextprotocol/sdk`) is an **optional peer dependency**,
  not part of the default install: it brings an HTTP server stack the stdio
  server doesn't use (the production install would grow from 162 to 253
  packages). Install it next to APIX (`npm install --save-dev
  @modelcontextprotocol/sdk`) or run
  `npx -y -p apix-hedera@next -p @modelcontextprotocol/sdk@1 apix mcp`. Without it,
  `apix mcp` stops with those two commands instead of starting.

### Security

- `ws` override moved from 8.21.3 to **8.23.1** (GHSA-37g9-w4hg-h9qr, high:
  memory exhaustion through unbounded automatic pong responses, `>=8.0.0
  <8.23.0`), for APIX's own install (under `ethers`, and the copy `openai`
  uses) and for generated apps (`GENERATED_PACKAGE_OVERRIDES`).
- `cross-spawn` updated to 7.1.2 in the lockfile (GHSA-ghv9-86vm-4v8m,
  critical: command injection on Windows when spawning batch files, `>=7.0.0
  <7.1.0`). It reached the release tree through the MCP SDK.
- `npm run audit:prod` is back to no high or critical advisory, so CI is green
  again.

### Changed

- `apix scan`: a real-looking value in a committed example env file (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults`, `*.example`) is now a warning under its own rule, `secrets/value-in-example-env`, instead of the blocker `secrets/env-file-committed`, which still applies to real env files. A fresh Scaffold-HBAR app no longer gets a blocker for the template's default `ALCHEMY_API_KEY`. A **private key** in an example env file — a DER Hedera key or a raw 32-byte hex value, with or without `0x` — stays a blocker (`secrets/env-file-committed`): a committed key is leaked wherever it sits, placeholder slot or not.

## 2.3.0-beta.2 (2026-11-28)

### Fixed: chain commands crashed when installed from npm (missing protobufjs)

- `@hiero-ledger/proto` has a peer dependency on `protobufjs ^8.6.6`, but the
  shipped `npm-shrinkwrap.json` only nested protobufjs under `@hiero-ledger/sdk`,
  so a registry install left the top-level `@hiero-ledger/proto` unable to resolve
  it. Anything that loads the Hedera SDK — `apix verify`, `apix check`,
  `apix create-token` — crashed with `Cannot find module 'protobufjs/minimal.js'`.
  2.3.0-beta.0 and beta.1 are affected; 2.2.1 is not. `protobufjs` is now a direct
  dependency, so it is hoisted next to `@hiero-ledger/proto`. A new
  `npm run release:check` reproduces a real registry install from the tarball
  (the shrinkwrap honoured as the root lockfile) and loads the SDK, so a broken
  shipped tree cannot slip through again — our local-tarball checks never saw it,
  because installing a local `.tgz` ignores the bundled shrinkwrap. It runs in CI.

## 2.3.0-beta.1 (2026-11-28)

The second 2.3.0 beta, published under the `next` npm tag
(`npm install --save-dev apix-hedera@next`). On top of 2.3.0-beta.0 it adds:
decided token values recorded in `apix.yaml` and verified by `apix check`
(APIX-70); three scan rules from a real coding-agent run — HBAR amounts written
in Ethereum units, open mints, and token creation that contradicts the map
(APIX-68); Claude Code hooks that ask before an irreversible token decision or a
mainnet command (APIX-71), make the agent record the caveats it stated before it
finishes (APIX-72), and brief it on the recorded decisions at session start
(APIX-73); `apix brief`; and `apix verify`, one command that runs scan, map
validate and check and gives a single verdict (APIX-41). No breaking changes;
every non-blockchain command still runs with no keys. After `apix rules --hooks`,
restart Claude Code so the new hooks load.

### Added: `apix verify` — scan, map and check with one verdict

- `apix verify [dir] [--network testnet|mainnet] [--strict] [--json] [--write]
  [--no-history]` runs the three production checks in order — `scan` (repo),
  `map validate`, then `check` (public mirror-node GETs, read-only) — each always
  run so a failing step never hides the others. The chain step runs only when the
  map is valid and declares the chosen network (default the map's first); with no
  map you get a warning (not a blocker) and a pointer to `apix map schema`.
  Output groups findings into **Code / Map / Chain** with one verdict line
  ("Verified: no blockers" or "Not verified: N blockers (code/map/chain)").
  Exit codes 0 / 1 / 2 as elsewhere. `--write` saves a byte-stable
  `apix/verify.<network>.json` (the artifact a future task can anchor on HCS) and
  keeps writing `apix/check.<network>.json` for the session brief. No keys, no AI.
- The agent checklist now points at `apix verify` instead of `apix scan`
  (`RULES_VERSION` 2 → 3). The GitHub Action already runs all three in one
  comment, so it is unchanged. README quick start leads with `apix verify`.

### Added: a session-start brief of the recorded decisions

- When a Claude Code session starts (or resumes, clears or compacts), a
  SessionStart hook injects a short brief of what `apix.yaml` records — project
  and networks, each token's symbol/decimals/supply/treasury/keys/ids, the
  caveats, the contracts and holders, and the last `apix check` counts if
  committed — so the agent starts knowing what is already decided. Capped at
  ~2800 characters (then "…more in apix.yaml"); public structure only, never a
  key or env value. An invalid or missing map produces a one-line pointer to
  `apix map validate` / `apix map schema` instead.
- `apix brief` prints the same text (`--json` for `{ "brief": "..." }`); no keys
  needed. `installClaudeHooks` adds the SessionStart group
  (`startup|resume|clear|compact`); `removeClaudeHooks` strips it.

### Added: a Stop hook makes agents record the caveats they state

- When a session changed a contract or token, the Claude Code Stop hook **blocks
  the stop once** (Claude Code `{"decision":"block"}`) and tells the agent to
  record the caveats it stated in chat — "only works for the owner", "not tested
  on testnet", "you'll need to…", etc. — where a reviewer will see them: in
  `apix.yaml` `caveats:`, a code comment, or the PR description. If payable
  Solidity or token code changed and nothing ran against testnet, it adds that
  the changes are not verified on-chain. `stop_hook_active` prevents loops;
  everything falls open on error. **APIX never writes those files — it asks.**
- PostToolUse now keeps a small session ledger under the temp dir (edited files,
  whether each is sensitive, and testnet/test commands) so the Stop hook knows
  what changed; a new Bash PostToolUse matcher records testnet/test runs. No file
  contents or secrets are stored; the ledger is capped and cleared after it is
  reported. Without a session id it falls back to `git diff` for the edited set.

### Added: the hook asks before an irreversible token decision

- The Claude Code PreToolUse hook now **asks the human** (Claude Code
  `permissionDecision: "ask"`) before an edit sets a token decision that is
  permanent once the token exists — symbol, decimals, type, supply type, max
  supply, or a key (admin/supply/freeze/…). A value `apix.yaml` already records
  is prior approval and passes with no prompt; a value that contradicts the map,
  or one the map does not record, asks. When the edit creates a symbol the map
  does not declare, the prompt names the tokens the map does record, so a rename
  (a new token, not a change) is a conscious choice. It never denies a decision
  (only asks, so a human decides); the secret-key block still wins, errors fall open.
- A new Bash matcher asks before a command that targets **mainnet** (`--network
  mainnet`, `HEDERA_NETWORK=mainnet`, …) and runs a script or tool (node, npx,
  npm run, hardhat, forge, hiero, …), since it can spend real HBAR.
- After an edit that sets an unrecorded decision, the PostToolUse hook gives the
  agent the exact `apix.yaml` lines to record it. APIX never writes `apix.yaml`.
- The token-create extraction is now a shared `tokenDecisions(text, ext)` used by
  both `hedera/token-create-contradicts-map` and the hook.

### Added: three scan rules from the agent run

- `hedera/ether-units-for-hbar` (blocker): a price written in Ethereum units
  (`25 ether`, `1e18`, `10**18`) that a Solidity contract compares with
  `msg.value` — which on Hedera is tinybars (8 decimals), so a real payment never
  matches, though local Hardhat tests pass. Traced one hop (no general dataflow):
  the price constant/field compared with `msg.value`, the ether literal seeded
  into that field or passed to the setter, and a TS/JS caller that funds the same
  price parameter with `parseEther`/`parseUnits(…, 18)` (blocker in app code,
  warning in tests, naming the Solidity function and the comparison line).
- `hedera/open-mint` (blocker): an `external`/`public` function that calls the
  HTS mint or `_mint` with no access control (no `only*` modifier, no
  `msg.sender`/role check), so any address can inflate supply. A mint in a
  mock/test contract (a path with `/mocks/`, `/mock/`, `/test/`, or a `*Mock*.sol`
  file) is reported as info, not a blocker. When the function was already in the
  repo's first commit, the finding notes it likely came from the starter template.
- `hedera/token-create-contradicts-map` (blocker) / `hedera/token-create-not-in-map`
  (warning): a `TokenCreateTransaction` (or Solidity `createFungibleToken`) whose
  literal symbol, decimals, type, supply type or max supply disagree with — or is
  absent from — `apix.yaml`. Runs only when a valid map exists; literal values
  only, never guessed.

### Added: the map records decided token values

- A token in `apix.yaml` can declare the values it was created with — `symbol`,
  `type` (fungible/nft), `decimals`, `supply_type` (finite/infinite),
  `max_supply` (smallest units, as a string) and `treasury` (a holder) — plus
  free-text `caveats`. Every field is optional; existing maps are unchanged.
- `apix check` reads each value from the mirror node and reports a difference as
  a blocker (`check/token-property-mismatch`, `check/treasury-mismatch`). For
  type, decimals and supply type — fixed when a token is created — it notes the
  id likely points at a different token than intended. A value the mirror did not
  return is `check/token-property-unreadable`, never a silent match.
- `apix map validate` cross-checks the new fields (a treasury must be a known
  holder, `max_supply` needs `supply_type: finite`, an NFT has 0 decimals), each
  on its exact line. `caveats` are stored and validated but never compared.

## 2.3.0-beta.0 (2026-11-27)

First 2.3.0 beta, published under the `next` npm tag
(`npm install --save-dev apix-hedera@next`). It adds the coding-agent and
production tooling on top of 2.2.1 — `scan`, `rules` (with `--hooks`), `map`
(`validate` / `schema`) and `check` (with `--write`) — and ships the corrected
Hedera units guidance (`RULES_VERSION` 2). No breaking changes to existing
commands, and every non-blockchain command still runs with no keys.

### Added: the production map and the chain check

- `apix check` fails closed: a token, contract, holder account or upgrade slot
  that could not be read is a blocker, never a pass. Mirror node fixtures are
  allow-listed in gitleaks (they hold public keys), guarded by a test that
  rejects any private key material there.
- The production map ([`apix.yaml`](docs/map.md)): one reviewed file that
  declares who holds which key or role on-chain (holders — person, multisig,
  service, agent — tokens and their key roles, contracts with their admin key
  and upgrade right).
- `apix map validate`: checks the map is coherent — unknown fields, holders
  that don't exist, a multisig threshold above its members, an agent `via` a
  non-service, a limit on an unknown token, an id on an undeclared network —
  each error on its line and column, then reviews a valid map for authority
  risks (single-key admin/upgrade, the admin+upgrade-no-timelock "Wasabi"
  blocker, an agent with no limits, a supply key held by a person). Exit codes
  0 / 1 (blockers) / 2 (invalid or missing).
- `apix map schema`: prints the map's JSON Schema, also committed as
  `apix.schema.json` for editor autocomplete.
- `apix check --network testnet|mainnet`: compares the map with the chain,
  read-only through the public mirror node (no keys, no transactions), and
  reports where they disagree — a key held by someone other than declared, a
  key set where the map says `none`, a declared multisig that is a single key
  on-chain, an entity missing on the network, a declared key missing on-chain.
  Threshold and contract-id keys are decoded; a contract whose admin key is its
  own id is reported as "controlled by itself". Whatever cannot be read is a
  finding, never a silent match. `--write` saves a byte-stable result to
  `apix/check.<network>.json`; `--sarif` and `--json` as for `scan`.
- The chain adapter is behind a chain-independent interface (an EVM adapter can
  follow); Hedera is the first implementation.
- The GitHub Action now runs `scan` + `map validate` + `check` and posts one
  comment with a section each, failing on blockers from any of the three; a
  `networks` input selects the networks for `check` (default `testnet`), and an
  unreachable mirror node fails the check closed.
- The Claude Code PostToolUse hook also runs `apix map validate` when the agent
  edits `apix.yaml`.

### Added: production checks for coding-agent workflows

- `apix scan`: repo-side checks that need no keys and no network. Secrets:
  private keys written in code, secrets in browser-exposed variables
  (`NEXT_PUBLIC_`, `VITE_`...), keys read in browser code, env files
  committed with real values, and Hedera private keys in git history (any
  branch). Hedera: 8 vs 18 decimal mixing, ED25519 keys in projects that use
  the EVM, native HBAR transfers that skip contract code, fees hardcoded in
  contracts (HIP-1261). Findings use one shared format; `--json` prints it,
  exit codes are 0 / 1 (blockers, or warnings with `--strict`) / 2 (could
  not run). Evidence is masked to 6 characters. A reviewed line can be
  silenced with an `apix-ignore` comment.
- `apix rules`: writes an expert checklist for coding agents (keys,
  authority, Hedera specifics, mainnet) into `AGENTS.md`, `CLAUDE.md` and a
  Cursor rule, between `apix:begin`/`apix:end` markers; re-running updates
  the section in place and leaves the rest of the file alone.
- `npm run demo:scan`: builds a demo app with planted problems (fake keys
  generated at runtime, never committed).
- Claude Code hooks, installed by `apix rules` when the project has a
  `.claude/` folder (or with `--hooks`): a PreToolUse gate refuses Write,
  Edit and MultiEdit calls that put a private key into code (local `.env*`
  files are allowed, example env files are not) or a secret into a
  public variable; a PostToolUse hook reports what `apix scan` finds in
  the changed file next to the tool result. Hooks run the project's own
  APIX, fail open locally, and are recognised by signature so re-runs and
  `--remove-hooks` never touch the user's hooks.
- GitHub Action (`action.yml`): runs `apix scan` on a pull request,
  posts one sticky comment (updated in place, never a stack), writes the
  same summary to the job summary, can write SARIF, and fails the check on
  blockers (`fail-on: warning` for warnings too). Without write access
  (forks) it prints the comment to the log instead of failing. APIX runs
  it on its own pull requests (`.github/workflows/apix-scan.yml`).
- Shallow clones are reported as such (`gitHistoryShallow`): a CI checkout
  with the default depth only lets the history check see recent commits.
- Findings have a stable `id` (hash of rule, file and offending code, not
  the line number), so they keep their identity across edits.
- Blockers can only be accepted in `apix.allowlist.json` (id + reason, in a
  reviewed PR); an `apix-ignore` comment on a blocker is reported, not
  obeyed. Allow-list entries that match nothing are listed as stale; an
  unreadable allow-list is itself a blocker.
- Honest coverage: `coverage` in the JSON (files found, scanned, skipped
  with the reason, whether the file limit was hit), and the same line in
  the human output.
- Browser code is decided from the code: files marked `'use client'`,
  pages-router pages and a Vite entry, plus everything they import
  (relative paths and tsconfig aliases); `server-only` modules never count.
  A pages-router page that reads a key only warns when it defines
  `getServerSideProps`/`getStaticProps`.
- `--sarif <file>`: SARIF 2.1.0 output for GitHub code scanning.
- Tuned on 19 public Hedera repos: commented-out code is skipped in
  browser and public-variable checks; key helpers that handle both ED25519
  and ECDSA are not flagged; the hardcoded-fee check only looks at
  token-creation calls to the token service, outside contract tests;
  placeholders like `0xyour_private_key` are recognised; a public secret
  read in browser code is reported once. Noise went from 74 findings in
  8 repos to 18 in 2, all of them real or deliberate.
- The scan's JSON is now `schemaVersion: 2` (adds `id`, `coverage`,
  `suppressed`, `staleAllowlistEntries`).

### Fixed: Hedera units guidance for coding agents

- The agent rules `apix rules` writes (`RULES_VERSION` 1 → 2) had wrong HBAR
  decimals guidance: it said HBAR is "18 in the EVM", which led an agent to
  price a Solidity contract in `ether` units (an off-by-10^10 error that
  passes local tests and reverts on Hedera). The rules now state that inside
  Solidity `msg.value`, `address.balance` and `call{value: ...}` are tinybars
  (8 decimals) — price in `25 * 1e8`, never `25 ether` — and warn that local
  Hardhat/Foundry tests use Ethereum units and pass with amounts that fail on
  Hedera ([source](https://docs.hedera.com/evm/differences/hbar-decimals)).
- The mainnet rule now says `npx --no-install apix scan` (runs only the
  project-local CLI, never downloads), resolving the contradiction with the
  "never run plain `npx apix`" warning. The same wording was corrected in the
  `hedera/decimals-8-vs-18` scan rule's comment and message.
- New "Decisions" section in the rules: when changing a token key, decimals,
  supply type, unit or id, read `apix.yaml` and update it in the same commit
  using only fields it already supports, then `apix map validate`; record
  caveats in a code comment and the PR description, never only in chat.

## 2.2.1 (2026-11-27)

A security release on top of 2.2.0: no command or behaviour changes.

### Security

- `zod` 3.25 → 4.6.7 and `openai` 4.104 → 6.49: zod below 4.6.6 can exhaust
  memory while validating oversized constrained collections
  ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)),
  and openai 4.55–5.23.2 depends on it. `npm run audit:prod` reports no high
  or critical advisory again. The installed tree goes from 196 to 160
  packages.
- Development tools: `solc`'s `tmp` (0.2.6 → 0.2.7,
  [GHSA-7c78-jf6q-g5cm](https://github.com/advisories/GHSA-7c78-jf6q-g5cm))
  and `follow-redirects` (1.16.0 → 1.16.3, three credential-leak advisories)
  pinned through `overrides`, plus `npm audit fix` for the remaining moderate
  advisories. `npm audit` (development tree included) reports 0
  vulnerabilities; neither package is in what users install.

## 2.2.0 (2026-10-14)

### Changed: Hedera SDK is now `@hiero-ledger/sdk`

The Hedera JavaScript SDK moved to the Hiero project and is published as
`@hiero-ledger/sdk`; `@hashgraph/sdk` stops at 2.81.0. APIX moves from
`@hashgraph/sdk` 2.80.0 to `@hiero-ledger/sdk` 2.90.0.

- **The CLI** depends on `@hiero-ledger/sdk` 2.90.0 (exact). A global
  install goes from 226 packages to 196. `react-native`,
  `react-native-get-random-values`, `metro` and `braces` are no longer in
  the SDK's tree at all (2.1.2 only kept them out through the shrinkwrap).
- **Generated apps** (`apix add hts`, `consensus`, `smart-contract`,
  `wallet`) now import from `@hiero-ledger/sdk` and declare it as
  `~2.90.0`. Their tree no longer contains `react-native` or `braces`,
  which made `npm audit --audit-level=high` fail in apps generated by 2.1.x.
- **Existing apps generated by 2.1.x keep working** on `@hashgraph/sdk`:
  nothing changes until you re-run `apix add`. To move one by hand, replace
  `@hashgraph/sdk` with `@hiero-ledger/sdk` in its imports and in
  `package.json` (`"~2.90.0"`), swap the old `overrides` (`protobufjs`,
  `@grpc/grpc-js`) for `"ethers": { "ws": "8.21.3" }`, and run
  `npm install`. If your own code calls `toSolidityAddress()` or
  `fromSolidityAddress()` on `AccountId` or `ContractId`, use
  `toEvmAddress()` / `fromEvmAddress()`: the SDK removed them in 2.87.0.
  The generated templates never used them.
- `apix status`, `apix health` (including `--full`) and the other places
  that detect the SDK accept both `@hiero-ledger/sdk` and `@hashgraph/sdk`
  (preferring the first), so an app generated by 2.1.x is not reported as
  missing the Hedera SDK. `apix health` names the package it found.
- Internally, APIX's own `toSolidityAddress()` calls (EVM address of a
  deployed contract, `address` arguments to contract calls) now use
  `toEvmAddress()`, which returns the same long-zero address.

### Security

- Overrides: the `protobufjs` 7.6.6 and `@grpc/grpc-js` 1.13.6 overrides
  are gone. `@hiero-ledger/sdk` 2.90.0 already depends on
  `@grpc/grpc-js` 1.13.6 and `protobufjs` 8.6.6 (plus 7.6.6 through
  `@grpc/proto-loader`), with no advisories. Its one high advisory is in
  `ws` 8.17.1, which `ethers` 6.16.0 pins exactly (GHSA-58qx-3vcg-4xpx,
  GHSA-96hv-2xvq-fx4p). APIX overrides it to `ws` 8.21.3 under `ethers`
  only, in its own `package.json`, in the shipped `npm-shrinkwrap.json`
  and in generated apps' `package.json`.
- `uuid` `^9.0.0` -> `^11.1.1`, which fixes GHSA-w5hq-g745-h8pq
  (moderate; APIX only calls `v4()` without a buffer). 11.x is the last
  major that ships CommonJS, which APIX is built as. `@types/uuid` is
  removed: uuid 11 has its own types.
- `npm audit --omit=dev` on a global install (`npm run audit:prod`):
  2.1.2 had 0 critical, 0 high, 4 moderate, 7 low (all but `uuid` under
  `@hashgraph/sdk`). 2.2.0 has none.
- The e2e harness (`npm run e2e:generate`, run in CI) scaffolds with
  create-next-app 16.4.0 instead of 16.3.6, whose `next` has high
  advisories (GHSA-cjq9-62q9-8jv4 and others).
- `npm run shrinkwrap` understands scoped overrides (`{ parent: { child:
  version } }`), and `audit:prod` also reports the installed `ws`.

### Added: mainnet proof

- Verified on Hedera mainnet (docs/MAINNET_PROOF.md): token creation, mint,
  topic creation and a topic message, each checked on the mainnet mirror
  node. That run (2026-10-13) used `@hashgraph/sdk` 2.80.0; it has not been
  repeated on `@hiero-ledger/sdk`.
- `npm run proof:testnet` has a mainnet mode for that proof. It spends real
  HBAR and runs only with `HEDERA_NETWORK=mainnet`, `--mainnet` and
  `--i-understand-this-spends-real-hbar`. `APIX_ENV_FILE` loads the
  credentials from a file outside the repository.
- The proof script reads a transaction's charged fee from its own record
  (nonce 0), not from a child record of the same transaction ID.

### Verified

- Library proof on testnet, 9/9 steps passed and mirror-verified, run
  against the installed 2.2.0 tarball (`docs/TESTNET_PROOF.md`).
- A fresh Next.js 16.3.6 app with `apix add hts`, `consensus` and
  `smart-contract` installs, type-checks and builds.

## 2.1.2 (2026-10-13)

### Security

- 2.1.1's dependency overrides did not apply to global installs: users got
  `protobufjs` 7.5.4 (critical) and `@grpc/grpc-js` 1.12.6 (high). 2.1.2
  ships an `npm-shrinkwrap.json` that pins the patched versions
  (`protobufjs` 7.6.6, `@grpc/grpc-js` 1.13.6). The audit gate now audits
  a real install of the packed tarball.
- The shrinkwrap also leaves out `react-native`, which npm used to install
  as a peer of a module the SDK only loads on React Native, and `metro`
  and the unpatched `braces` with it. A global install goes from 429
  packages to 226.
- How the gate works: `npm run audit:prod` packs the tarball, installs it
  globally into a temp prefix through a local stand-in registry, and runs
  `npm audit --omit=dev --audit-level=high` on what is on disk. The
  stand-in registry is needed because npm ignores a shrinkwrap when it
  installs from a tarball file; it honours one only when the registry
  reports it, as npmjs.org does for a published package.
- Apps generated by `apix add` are not affected by any of this: the
  overrides are written into the app's own `package.json`, where npm
  applies them. They still get `react-native` through the SDK.

### Changed

- The CLI no longer calls itself "enterprise". `apix --help` now says "Add
  working Hedera integrations to your Next.js app", and the descriptions
  of `chat`, `recommend`, `explain` and `compare`, the `--verbose` banner
  and the messages of `generate` say plainly what each one does. No
  command, flag or behaviour changed.
- CI: `actions/checkout`, `actions/setup-node` and
  `actions/upload-artifact` v4 -> v7, and `gitleaks/gitleaks-action` v2 ->
  v3, in the three workflows (they run on Node 24; the old ones ran on the
  deprecated Node 20).
- `npm run proof:testnet` can run against an installed copy of APIX
  (`APIX_PROOF_ROOT=<its directory>`) instead of this repository's sources.

## 2.1.1 (2026-10-12)

Security fixes, Vite wallet fix, post-release docs.

### Security

Advisories published after 2.1.0 put 2 critical and 9 high findings in
`npm audit --omit=dev`. In the tree a user installs, peer-only packages
left out, this release brings that back to 0 critical and 0 high (4
moderate and 7 low remain, as in 2.1.0).

> **Correction (2.1.2):** that claim was wrong for users. The gate behind it
> applied APIX's `overrides`, which npm ignores when APIX is installed
> globally. A global install of 2.1.1 gets `protobufjs` 7.5.4 (critical) and
> `@grpc/grpc-js` 1.12.6 (high): 1 critical and 12 high in all, counting
> `braces` and the packages that depend on it. The same applies to the
> `@grpc/grpc-js` 1.13.6 fix listed under 2.1.0. Fixed in 2.1.2.

- `handlebars` 4.7.9 -> 4.7.10, and APIX now requires `^4.7.10`. Fixes
  three critical advisories: GHSA-xw65-4hp5-5hc7, GHSA-8r5x-fm3f-whwj and
  GHSA-p8wg-vrv2-v86f. The rendered templates are byte-identical.
- `shell-quote` 1.10.0 -> 1.12.0 in the lockfile (critical,
  GHSA-pqg4-j6r4-53mv). A fresh install already resolves to 1.12.0.
- `braces` (high, GHSA-vfj7-8cjw-p6xm) is **not fixed**: 3.0.3, the latest
  version, is affected and there is no patched one, so no upgrade or
  override helps.
  - In what users install, `braces` only comes through a peer dependency:
    `@hashgraph/sdk` -> `@hashgraph/cryptography` ->
    `react-native-get-random-values` declares `react-native` as a peer,
    and npm installs peers automatically, with `metro`, `micromatch` and
    `braces` behind it. APIX never loads `react-native` in Node.
  - In this repository it also comes through development tools (`jest`,
    `nodemon`), which are not part of the published package.
  - `npm audit --omit=dev` on this repository therefore still reports 9
    high findings, all of them `braces` and the packages that depend on it.
- The CI audit gate now audits the user's install tree instead of the
  repository's: `npm run audit:prod` (scripts/audit-prod.mjs) resolves
  APIX's `dependencies` and `overrides` fresh, as
  `npm install -g apix-hedera` does, and runs
  `npm audit --omit=dev --omit=peer --audit-level=high` on it. Peer-only packages are left out for the reason above. `npm audit
  --omit=dev` on the repository still runs in CI, without blocking.

### Fixed

- The experimental React/Vite `wallet` integration failed `tsc` in a fresh
  Vite app: the generated `wallet-service.ts` had five unused imports and
  one unused parameter, which Vite's `noUnusedLocals` and
  `noUnusedParameters` reject.

### Changed

- Package published as apix-hedera; repository moved to
  github.com/tdeu/apix. The command is still `apix`.
- README.md and docs/getting-started.md no longer say that 2.1.0 is
  unpublished, and the Discord placeholder is gone from the README.
- This changelog dates 2.1.0 and lists the `@grpc/grpc-js` 1.13.6 fix that
  shipped in it.
- BACKLOG.md and docs/REVIVAL_2.1.md describe the state after the release,
  and docs/TESTNET_PROOF.md records the testnet check of the grpc-js fix.

### Known issues

- `braces` 3.0.3 (high, GHSA-vfj7-8cjw-p6xm, no patched version) is
  installed next to APIX, and next to every app generated by `apix add`,
  through the SDK's `react-native` peer dependency. `npm audit` reports it
  there.
- `npm audit` on the development dependencies (jest, solc and others)
  reports high advisories. They are not part of the published package.

Both are tracked in [BACKLOG.md](BACKLOG.md).

## 2.1.0 (2026-09-30)

The revival release. Every Hedera operation APIX performs or generates was
run on testnet and verified on the mirror node
([docs/TESTNET_PROOF.md](docs/TESTNET_PROOF.md)).

### Added

- `apix add consensus` (alias `hcs`) generates a working HCS integration:
  topic and message routes with input checks.
- `apix add` checks support before writing anything. Next.js (App Router,
  TypeScript) is supported, React/Vite with TypeScript gets `wallet` only
  (experimental), and everything else is refused with a message.
- `apix add` never overwrites a file that differs from what it would
  generate unless you pass `--force`. A failed add (including a failed
  `npm install`, whose own output is shown) leaves the project exactly as it
  was.
- `apix create-token`: `--max-supply`, and HashScan links for the token and
  the transaction.
- Mainnet confirmation: `create-token` and `add hts --create-token` ask
  before spending HBAR on mainnet; `--yes` skips the question, and with no
  terminal they refuse without it.
- Library (`hedera-operations`): `mintToken`, `queryContract` (decoded
  view-function results), and ABI-encoded arguments for contract calls and
  constructors.
- A shared AI provider: Anthropic or OpenAI, with the models set in one
  place and overridable (`APIX_ANTHROPIC_MODEL`,
  `APIX_ANTHROPIC_FAST_MODEL`, `APIX_OPENAI_MODEL`).
- `apix health` reports by area; `--strict` exits 1 unless every area is ok.
- `npm run proof:testnet` (testnet proof script), a nightly testnet smoke
  workflow, a generation e2e harness (`npm run e2e:generate`) run in CI, and
  CI for build, lint, tests and `npm audit`.
- Docs: getting started, commands, integrations, troubleshooting,
  CONTRIBUTING, and the testnet evidence with observed fees.

### Changed

- Generated code installs, type-checks and builds in a fresh Next.js app.
  It follows the project's layout (with or without `src/`) with relative
  imports, generates every module it imports, and matches
  `@hashgraph/sdk` 2.80 (generated projects get `~2.80.0`: the tested
  version or a patch of it, never an untested minor).
- Generated server modules import `server-only` and create the Hedera
  client on first use, so the private key stays on the server and
  `next build` needs no credentials. The operator signs every transaction;
  a connected wallet is only shown and used as a transfer recipient.
- Generated token creation uses an INFINITE supply unless `maxSupply` is
  given.
- Token creation in the CLI and library uses APIX's own
  TokenCreateTransaction: initial supply in the smallest unit, and key flags
  that set the operator key. Every operation takes its IDs from the
  network's receipt.
- `apix generate` classifies the requirement with the AI, then writes the
  same files as `apix add`.
- `compose` is experimental: hidden from `--help` unless
  `APIX_EXPERIMENTAL=1`, and it runs only with `--experimental`.
- The wallet component is `ConnectWallet` (`components/ConnectWallet.tsx`),
  not to be confused with the WalletConnect protocol.
- Default AI models: `claude-sonnet-5` (Anthropic), `gpt-4o-mini` (OpenAI,
  unverified).
- Hackathon-era documents moved to `docs/archive/`.

### Removed

- The test-account fallback, simulation leftovers, mock data and canned AI
  replies. Commands fail with a clear error instead.
- `apix deploy` (it submitted no transaction).
- `validate --enterprise/--performance/--security/--compliance/--testnet/--mainnet/--files`
  and `create-token --testnet/--mainnet`: they did nothing. The network comes
  from `HEDERA_NETWORK`.
- 28 more flags that no code path read:
  - `add --provider/--type`;
  - `generate --regulation/--business-context/--business-goals/--integration-type/--framework/--custom-logic/--validate-live`;
  - `recommend --business-goals/--current-systems/--regulations/--budget/--timeline/--interactive`;
  - `explain --detailed/--examples/--regulations`;
  - `compare --use-case/--criteria`;
  - `confidence --industry/--complexity`;
  - `debug --files/--logs/--suggest-fixes`;
  - `compose --templates/--novel-pattern/--validate-live`.

  Also the global `--json` (output was not JSON), `--log-file` (the path
  was never used) and `--no-file-logging` (never took effect).
- The error-recovery "retry", which decided outcomes at random. `apix debug`
  is diagnosis only.
- Groq, telemetry and every other variable APIX doesn't read from
  `.env.example`; each remaining variable has a one-line comment.
- Hackathon-era dev scripts: `scripts/setup-apix.js` (a v1 bootstrap that
  overwrote package.json), `demo-verify.js`, `test-workflow.js` (superseded
  by the e2e harness) and `test-all-apix.sh` (ran every command unattended,
  including token creation).
- Hard-coded contract bytecode and the fake contract deploy.
- hedera-agent-kit and LangChain (`@langchain/core`, `@langchain/anthropic`,
  `@langchain/openai`): nothing needed them once token creation used the
  SDK directly, and APIX's prompt templates are its own few lines of code.
  This removed 10 of the 21 production audit advisories and about 195
  production packages.
- Unused dependencies: `@hashgraph/hedera-wallet-snap`,
  `@walletconnect/sign-client`, `@walletconnect/utils`, `qrcode-terminal`,
  `axios`, `lodash`, `lru-cache`, `terminal-kit`, `tsconfig-paths` and their
  `@types` packages.
- Dead code that no command reached: APIX's own wallet-connection service
  (`src/services/wallet-integration.ts`), performance and security
  "managers", a second file generator, a template verifier, 17 planner
  methods and 13 package-manager methods nothing called, and 12 templates no
  integration renders. The generated files are byte-identical.
- The testnet IDs published with the hackathon submission, which were never
  created.

### Fixed

- Token creation through hedera-agent-kit reported success without a token
  ID and ignored the requested supply and keys. Tokens are now created with
  the SDK, and the kit was removed.
- `callSmartContract` sent no function data, so calls reverted.
- Generated token creation without `maxSupply` failed with
  `INVALID_TOKEN_MAX_SUPPLY`.
- Next steps after `apix add` list only what was generated.
- HashScan links point to the right page for tokens, topics, contracts,
  accounts and transactions.
- `compose` read `--requirement` while the flag is `--requirements`.

### Security

- Secrets are masked (first 6 characters at most) in console output, log
  files, `apix logs` / `apix last-error` and every CLI error message.
- Hedera inputs are validated before any network call, and the Hedera
  client is closed when the credentials are invalid.
- Vulnerable dependencies were upgraded or overridden: no critical or high
  advisories in production dependencies on the release date
  (`npm audit --omit=dev`). Upgrades: `@hashgraph/sdk` 2.80.0, with
  `protobufjs` and `@grpc/grpc-js` overridden (without the overrides, a
  critical and two high advisories return).
- `@grpc/grpc-js` is overridden to 1.13.6. `@hashgraph/sdk` pins 1.12.6,
  which has two high-severity advisories (GHSA-m9gg-hp2v-232j,
  GHSA-f596-whhp-79r4), and the earlier 1.12.7 override was still affected.
  Generated apps get the same overrides (`@grpc/grpc-js` 1.13.6,
  `protobufjs` 7.6.6) in their `package.json` before install, so they don't
  resolve the vulnerable versions either.
- CI runs gitleaks, and the `.env.example` API key exposed in October 2025
  was removed (see `docs/archive/SECURITY_INCIDENT_REPORT.md`).

## 2.0.3 and earlier (October–November 2025)

The Hedera Africa Hackathon 2025 releases. See `docs/archive/` for the
documents from that time; they are not maintained.