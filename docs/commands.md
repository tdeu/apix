# Commands

`apix <command> --help` lists every option. This page covers what each
command does and what it needs. APIX reads `.env` from the current
directory.

## No keys needed

| Command | What it does |
|---|---|
| `apix verify [dir]` | Runs the three production checks in order — `scan` (repo), `map validate`, then `check` (public mirror-node GETs, read-only) — and reduces them to one verdict. Each step always runs, so a failing step never hides the others; whatever cannot be read is a blocker, never a pass. The chain step runs only when the map is valid and declares the chosen network (`--network testnet\|mainnet`, default the map's first); with no map you get a warning (not a blocker) and a pointer to `apix map schema`. Output is grouped **Code / Map / Chain** with one verdict line ("Verified: no blockers" or "Not verified: N blockers (code/map/chain)"). `--json`, `--strict` (fail on warnings too), `--no-history`, and `--write` (a byte-stable `apix/verify.<network>.json`, plus `apix/check.<network>.json`). Exit codes: 0 no blockers, 1 blockers (or warnings with `--strict`), 2 invalid map. No keys. |
| `apix scan` | Checks the repo for leaked keys (code, committed env files, browser-exposed variables, browser code, git history) and common Hedera mistakes (8 vs 18 decimals, ED25519 keys where the EVM is used, HBAR transfers that skip contract code, hardcoded fees in contracts). It also catches three mistakes seen in a real coding-agent run: `hedera/ether-units-for-hbar` — a price written in Ethereum units (`25 ether`, `1e18`, or a TS `parseEther` passed to the price) that a contract compares with `msg.value`, which on Hedera is tinybars, so a real payment never matches (traced one hop from the price parameter/field to the ether-scale value, in Solidity or a TS caller); `hedera/open-mint` — an `external`/`public` function that mints with no access control, so anyone can inflate supply (a mint in a mock/test contract is reported as info, not a blocker); and `hedera/token-create-contradicts-map` — a `TokenCreateTransaction` whose literal symbol/decimals/type/supply differ from what `apix.yaml` records (or `hedera/token-create-not-in-map` when the created token is not in the map). It also flags server-side signing mistakes in Next.js API routes (`app/**/route.ts`, `pages/api/**`): `hedera/operator-signs-for-user` — a route that transfers or associates tokens for an account taken from the request and signs it with the operator key, which a user's own wallet should sign (a blocker when the sender account comes straight from the request body, a warning otherwise); and `hedera/unprotected-operator-route` — a route that creates a token, mints, or transfers from the treasury with the operator key and has no visible access check before it (an `Authorization`/`Bearer` or session check, a `guardAdmin(...)`/`requireAdmin(...)` call such as the admin guard APIX generates, or a middleware matcher covering the route), so anyone who can reach the URL can spend the operator's authority. `hedera/tests-without-hedera-network` (a warning, never a blocker) flags contract code that is `payable` or uses the HTS precompile (`0x167`, `IHederaTokenService`/`HederaTokenService`) whose contract tests (Hardhat `test/`, Foundry `.t.sol`) never run on a Hedera network: Hardhat's in-process network and Foundry's local EVM use Ethereum semantics (wei, no HTS precompile), so a `25 ether` price or a broken HTS call passes there and fails on Hedera. It stays quiet when a Hedera network (Solo `http://localhost:37546`, chain id 298; testnet 296, previewnet 297, mainnet 295, or a Hashio URL) is configured in `hardhat.config.*`, the test commands (`package.json`, Makefile, justfile, GitHub workflows) or the tests themselves, and when the network setup cannot be read (URLs from environment variables or code, spread network objects, `--network $VAR`). A Foundry fork of Hedera (a Hedera `--fork-url`, `[rpc_endpoints]` entry or `vm.createSelectFork`) does not count as testing on Hedera, because `forge test` still runs in a local EVM with Ethereum semantics: it gets `hedera/fork-tests-without-hedera-network` (info) instead of the warning, unless a `forge script --broadcast` to a Hedera endpoint or a Hardhat Hedera network in the same project runs the flows on Hedera. The fix gives the Hardhat network snippet for Solo and testnet (accounts from environment variables) and `npx hardhat test --network solo`. It also reads `package.json` (dependencies, devDependencies, optionalDependencies, peerDependencies; the root only, not workspace packages) for names that look like Hedera packages (they contain hedera, hashgraph, hiero, hbar, hashconnect or hashpack): `hedera/unknown-hedera-package` warns when such a name is not on APIX's list of known Hedera packages (the `@hiero-ledger`, `@hashgraph` and `@hashgraphonline` scopes, plus a few exact names), because AI agents sometimes invent package names that others then publish; `hedera/moved-hedera-package` (info) points the old `hedera-agent-kit` to `@hashgraph/hedera-agent-kit`, and `hashconnect` (deprecated by HashPack, shutdown announced for 2026) to `@hashgraph/hedera-wallet-connect`. The list is local, so the scan stays offline. `--directory <path>` scans another folder, `--json` prints the result for agents and CI, `--no-history` skips git history, `--strict` also fails on warnings, `--sarif <file>` also writes SARIF 2.1.0 for GitHub code scanning. Each finding has a stable id; a blocker is accepted only with `apix accept`, which records it in `apix.allowlist.json` (an `apix-ignore` comment only silences warnings and info). The output says how many files were scanned and which were skipped. Exit codes: 0 nothing blocking, 1 blockers found, 2 could not run. |
| `apix accept <finding-id>` | Accepts a reviewed finding from `scan`, `map validate` or `check`: `--reason "..."` is required, and the entry in `apix.allowlist.json` also gets who accepted it (`git` user.name and user.email, or `--by`), when, and a fingerprint of exactly what was reviewed. That is the flagged line for most code rules, and the whole route file for `hedera/operator-signs-for-user` and `hedera/unprotected-operator-route`. For `secrets/key-in-git-history` it is the commits that hold a key, for a map finding the map values it is about, and for a chain finding the map and chain values it compared, on that network. While the fingerprint matches, `scan`, `map validate`, `check` and `verify` don't count the finding. Moving unrelated lines doesn't change that. When the code or value changes, the acceptance expires and the finding comes back with "previously accepted on <date> by <who>: the code changed since". Accepting the new version replaces the old entry. `verify`, the PR comment and the published proof list the accepted blockers ("1 blocker accepted: <id>, reason, by, date"), so the review happens in the pull request. Commit the file in a reviewed PR and put it under CODEOWNERS. `--network testnet\|mainnet` also looks in `check` findings (read-only mirror-node GETs), `--json` prints the entry, `--no-history` skips git history. It refuses an unknown id, a missing reason, a reason that contains a private key, and any failed read (`*-unreadable`): a failed read is never accepted. Entries written by hand before `apix accept` (id and reason only) keep working for `scan` by id and never expire. Each run lists them once ("legacy acceptance, no fingerprint: run apix accept again to pin it"). Known limit: for rules that trace across files (`hedera/ether-units-for-hbar`, `hedera/tests-without-hedera-network`), only the flagged line is pinned, so a change in the other file does not expire the acceptance. Exit codes: 0 accepted, 1 refused or unknown id, 2 could not run. |
| `apix rules` | Writes web3 production rules for coding agents into `AGENTS.md` (and `CLAUDE.md` or a Cursor rule when the project has them, and `GEMINI.md` when the project has a `GEMINI.md` or a `.gemini/` folder), between markers, leaving the rest of each file alone. Gemini CLI reads `GEMINI.md`, not `AGENTS.md`, by default; instead of a `GEMINI.md`, you can add `"AGENTS.md"` to `context.fileName` in `.gemini/settings.json` (for example `{ "context": { "fileName": ["AGENTS.md", "GEMINI.md"] } }`). `--dry-run` shows what would change, `--print` prints the rules. With a `.claude/` folder (or `--hooks`) it also installs Claude Code hooks in `.claude/settings.json`. Before an edit it **blocks** (refuses) writing a private key into code or a secret into a public variable. It blocks the common prefixed secrets the same way: AWS access key IDs, Stripe live keys, GitHub and Slack tokens, Anthropic and OpenAI API keys, Google API keys, PEM private keys (also inside a JSON service account) and database URLs with a real password (placeholder passwords, and localhost URLs in test or example files, pass; local `.env` files stay allowed; the message shows at most the first 6 characters). Before an edit it **asks you** (a hard stop, never a silent block) when the edit sets an irreversible token decision — symbol, decimals, type, supply type, max supply or a key — that is new or contradicts `apix.yaml` (a value `apix.yaml` already records is pre-approved and passes with no prompt); and before a Bash command that targets **mainnet** and runs a script. After an edit it reports what `apix scan` finds and the exact `apix.yaml` lines to record a new decision. Before the agent finishes, when the session changed a contract or token, the Stop hook **blocks the stop once** and makes the agent record the caveats it stated in chat (and, if nothing ran against testnet, that the changes are unverified on-chain) into `apix.yaml` `caveats:`, a code comment or the PR description. **APIX never writes those files — it asks the agent to.** At session start (and on resume, clear or compact) a SessionStart hook injects the brief — the decisions recorded in `apix.yaml` — so the agent starts informed. It never denies a decision — only asks, so you decide; in a non-interactive run (`claude -p`) an "ask" has no human and Claude Code auto-denies it, so the hooks are for interactive sessions and CI stays the gate. `--skip-hooks` skips them, `--remove-hooks` removes only APIX's hooks. |
| `apix brief` | Prints the session-start brief: the token and key decisions recorded in `apix.yaml` (project, networks, each token's symbol/decimals/supply/treasury/keys/ids, caveats, contracts, holders, and the last `apix check` counts if committed), capped to ~2800 characters. Public structure only — ids, names and roles, never a key or env value. The SessionStart hook injects the same text at the start of a Claude Code session. `--json` prints `{ "brief": "..." }`. No keys needed. |
| `apix mcp` | Starts a local MCP server (stdio) so coding agents (Claude Code, Codex, Cursor) can call APIX as read-only tools: `apix_scan`, `apix_map_validate`, `apix_map_schema`, `apix_map`, `apix_check`, `apix_verify` and `apix_brief`, with the same JSON as the commands' `--json`, after a one-line verdict. The tools only read inside one folder: the folder it starts in, or `--root <path>`. No file writes, no transactions, no private keys. Needs the MCP SDK next to APIX (`npm install --save-dev @modelcontextprotocol/sdk`, not in the default install). Setup for each agent: [mcp.md](mcp.md). |
| `apix analyze` | Detects the framework, language, layout and existing Hedera code, then suggests integrations. `--directory <path>` analyses another folder. It ends with an interactive "what next?" menu when run in a terminal. |
| `apix add <integration>` | Writes a Hedera integration into the project and installs its packages. Integrations: `hts`, `wallet`, `smart-contract` (alias `contract`), `consensus` (alias `hcs`). For `hts`, `--name` and `--symbol` name the token that `--create-token` creates (the generated code doesn't use them). `--force` overwrites differing files. See [integrations.md](integrations.md). |
| `apix init` | Saves APIX's project settings to `.apix/config.json`. `--force` re-creates them. |
| `apix status` | Shows which Hedera integrations the project already has. |
| `apix health` | Checks the project, dependencies, Hedera SDK, credentials (format only), AI key and WalletConnect project ID. `--quick` skips the detailed project checks, `--fix` shows fix suggestions, and `--strict` exits 1 unless every area is ok. |
| `apix logs` | Shows recent APIX log entries (`--count`, `--level`, `--command` filter them). Secrets are masked. |
| `apix last-error` | Shows the last logged error. |
| `apix debug-info` | Shows the log directory and log files. |
| `apix --version`, `apix --help` | Version and help. |

`add` refuses, and leaves the project unchanged, when:
- the framework isn't supported (see the
  [support matrix](../README.md#support-matrix));
- it would overwrite a file that differs from what APIX generates (re-run
  with `--force` to overwrite);
- the integration isn't available (`account`).

## The production map

These read the production map ([`apix.yaml`](map.md)) and, for `check`, the
public mirror node. No keys, no transactions.

| Command | What it does |
|---|---|
| `apix map validate` | Checks `apix.yaml` is coherent (unknown fields, holders that don't exist, a multisig threshold above its members, an agent `via` a non-service, a limit on an unknown token, an id on an undeclared network) and reviews it for authority risks (single-key admin/upgrade, the admin+upgrade-no-timelock "Wasabi" blocker, agents without limits, a supply key held by a person). Each problem names its line. `--directory <path>` points at another folder, `--json` prints the result. Exit codes: 0 valid, 1 valid with blockers, 2 invalid or missing. |
| `apix map draft` | Writes a first production map for an existing project, for the team to review: it finds token and contract ids in the repo (`NAME=0.0.N` in env files, `"0.0.N"` literals assigned to names like `tokenId`, and Scaffold-HBAR's `packages/nextjs/contracts/deployedContracts.ts`), reads who controls them through the public mirror node (no keys), and writes `apix.draft.yaml` with a `# review` comment on everything that needs a decision. It never touches `apix.yaml`, never reads a key-looking variable, and leaves out any value it could not establish rather than guess. Renamed to `apix.yaml`, the draft validates and `apix check` reports the chain as it is today. `--directory <path>`, `--network testnet\|mainnet` (repeatable; default every network found), `--out <file>`, `--json`, `--force` (overwrite a draft). Exit codes: 0 draft written, 2 could not run (nothing found, a read failed, or the draft exists). See [map.md](map.md#start-from-a-draft). |
| `apix map schema` | Prints the map's JSON Schema (also committed as `apix.schema.json`) for editor autocomplete. |
| `apix check --network testnet` | Compares the map with the chain and reports where they disagree: a key held by someone other than declared, a key set where the map says `none`, a declared multisig that is a single key on-chain, an entity missing on the network, a declared key missing on-chain. Reads are public mirror GETs; whatever cannot be read is reported, never counted as a match. `--network testnet` or `--network mainnet` (required), `--directory <path>`, `--json`, `--strict` (also fail on warnings), `--sarif <file>`, and `--write [file]` (a byte-stable result, default `apix/check.<network>.json`). Exit codes: 0 matches, 1 blockers (or warnings with `--strict`), 2 the map is invalid or the network is wrong. |

| `apix proof list --network testnet` | Reads proofs back from HCS through the public mirror node (no keys): the proofs on the project's topic (`--topic <id>`, default `proof.topic.<network>` from `apix.yaml`), or, with neither, the projects in the APIX registry. Every message is listed; one that doesn't validate is listed as invalid with the reason. Registry entries are self-claimed, so each shows the account that registered it and is flagged when its topic's submit key isn't that account's key, it has no submit key or an admin key, or it can't be read. `--directory <path>`, `--json`. Exit codes: 0 listed, 2 could not read. See [proof.md](proof.md). |
| `apix proof badge` | Reads the latest proof on the project's topic (public mirror reads, no keys) and prints a README badge: a static shields.io image, "APIX \| verified · <network>", linked to that proof's message on HashScan. Only a passing, reproducible proof whose chain check ran on that network gets one; a failing or self-reported latest proof, or one that did not check that network, gets none, and the reason is printed. `--readme` writes it into `README.md` between `<!-- apix:badge -->` and `<!-- /apix:badge -->` (added under the first heading, replaced on later runs) and removes that block when the latest proof gets no badge; the rest of the file is unchanged. `--network` (default: the only network with a proof topic in `apix.yaml`), `--topic <id>`, `--directory <path>`, `--json`. Exit codes: 0 badge, 1 no badge, 2 could not run (for example no proof on the topic). See [proof.md](proof.md#badge). |

The [GitHub Action](../README.md#commands) runs `scan`, `map validate` and
`check` on every pull request and comments once. See [map.md](map.md) for the
`apix.yaml` format.

## Needs Hedera credentials

`validate` only checks; the others submit real transactions and cost HBAR. They need `HEDERA_ACCOUNT_ID`
and `HEDERA_PRIVATE_KEY` (and optionally `HEDERA_NETWORK`, which defaults to
`testnet`).

| Command | What it does |
|---|---|
| `apix validate` | Checks your Hedera configuration locally: network (from `HEDERA_NETWORK`), account and client. It makes no network call and costs nothing. |
| `apix create-token` | Creates a fungible token with the operator as treasury. `--name`, `--symbol`, `--decimals`, `--supply` (initial supply in the smallest unit), `--max-supply` (caps the supply; without it the supply is infinite), and `--admin-key`, `--supply-key`, `--freeze-key`, `--wipe-key` (each sets that key to the operator key). It prints the token ID, transaction ID and HashScan links. |
| `apix add hts --create-token --name <name> --symbol <SYMBOL>` | After writing the HTS files, also creates that token (1,000,000 tokens at 8 decimals, with the operator as admin and supply key, so the generated mint route works). `--name` and `--symbol` are required. Without `--create-token`, `add hts --name ... --symbol ...` offers this interactively, only when credentials are set and a terminal is attached. |

| `apix proof init --network testnet` | Creates the project's proof topic on HCS with your account: memo `apix-proof:v1:<project>`, your operator key as submit key (only you can post), and **no admin key**, so nobody, you included, can ever change or delete it. Saves its id in `apix.yaml` (`proof.topic.<network>`) and registers it in the APIX registry. Needs a valid `apix.yaml` (the project name, at most 86 bytes, comes from it). Testnet only for now: there is no APIX registry on mainnet. `--directory <path>`, `--json`. Exit codes: 0 created and registered, 2 could not run. See [proof.md](proof.md). |
| `apix proof publish --network testnet` | Runs the same checks as `apix verify`, then publishes the result, pass or fail, to the project's proof topic: commit, network, counts and hashes, never paths, messages or code. Confirms it on the mirror node and prints the HashScan links (the transaction, the topic and the proof's message), then the README badge when the proof qualifies (see `apix proof badge`). Refuses uncommitted changes unless `--allow-dirty` (then the proof is "self-reported" instead of "reproducible"), an invalid `apix.yaml`, or a project with no proof topic yet. `--repo` also records origin's public URL (credentials removed), `--directory <path>`, `--json`. Exit codes: 0 published and pass, 1 published and fail, 2 could not run (nothing published). See [proof.md](proof.md). |

On mainnet, `create-token`, `add hts --create-token` (both from
`HEDERA_NETWORK=mainnet`) and `proof publish --network mainnet` ask
"This will spend real HBAR on MAINNET. Continue? (y/N)" before doing
anything. `--yes` skips the question. With no terminal and no `--yes`, they
refuse (exit 1, or 2 for `proof publish`).

## Needs an AI key

These need `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Without one, they exit 1
with, for example:

```
❌ `apix explain` needs an AI key. Set ANTHROPIC_API_KEY (or OPENAI_API_KEY) in your .env.
```

| Command | What it does |
|---|---|
| `apix explain "<concept>"` | Explains a Hedera concept. `--industry <industry>` tailors the explanation. |
| `apix compare "<approaches>"` | Compares Hedera approaches for a use case. `--industry <industry>` adds context. |
| `apix recommend` | Recommends Hedera services and the `apix add` command to start with. `--industry <industry>` adds context. |
| `apix confidence "<requirement>"` | Estimates how feasible a requirement is with APIX and Hedera. `--detailed` shows the breakdown by area. |
| `apix debug "<issue>"` | Diagnoses an issue and suggests what to try. `--context <text>` adds background. It never retries or changes anything. |
| `apix generate <integration>` | Classifies your requirement with the AI, then writes the same files as `apix add <integration>`. `--industry <industry>` adds context; `--force` overwrites differing files, as with `add`. |
| `apix chat` | An interactive conversation about your Hedera project. `--industry` and `--context` set the starting context, `--session-file <file>` resumes a saved session, and `--clean` uses plain terminal output. |

Provider and model selection are described in the
[README](../README.md#ai-features). An API failure (rejected key, rate
limit, unknown model) exits 1 with the provider's message. There are no
canned replies.

### Experimental: compose

`compose` is hidden from `--help` unless `APIX_EXPERIMENTAL=1` is set, and
it refuses to run without `--experimental`:

```bash
apix compose --experimental --requirements "Track supply chain events on HCS"
```

`--industry` and `--constraints` add context. It needs an AI key. It lists the
files it composed and any
`TODO: Implement` stubs they contain. It does not write them to disk.

## Global options

`--quiet` (errors only), `--verbose`, `--debug` and `--trace` (stack traces in
the log) set how much APIX prints and logs; put them before the command,
e.g. `apix --debug add hts`.
