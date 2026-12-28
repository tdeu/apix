# Proofs on HCS

`apix proof` publishes the result of `apix verify` to the Hedera Consensus
Service (HCS), so anyone can read it on HashScan or with `apix proof list`,
and anyone with the repository can reproduce it. The project publishes its
own result with its own account: APIX never holds a project's key. Failing
results are published too.

```
apix proof init --network testnet        # once: create the topic, register it
git add apix.yaml && git commit -m "chore: proof topic"
apix proof publish --network testnet     # each time: check, publish, print the link
apix proof list --network testnet        # read back (no keys)
apix proof badge --readme                # README badge for the latest proof (no keys)
```

`init` and `publish` need `HEDERA_ACCOUNT_ID` and `HEDERA_PRIVATE_KEY` and
spend a little HBAR (a topic creation, then one message per proof). On
mainnet they ask for a confirmation, or take `--yes`. `init` is testnet-only
for now: there is no APIX registry on mainnet yet. `list` and `badge` need
no keys.

## Two kinds of topic

| Topic | Who creates it | Submit key | Admin key | Holds |
|---|---|---|---|---|
| Project topic, memo `apix-proof:v1:<project>` | The project, with its own account (`apix proof init`) | The project's operator key: only the project can post | None | One message per `apix proof publish` |
| APIX registry, memo `hcs-2:0:86400` (an HCS-2 indexed registry, the Hashgraph Online standard), one per network | APIX, once (`scripts/create-proof-registry.ts`) | None: any project can register | None | One HCS-2 `register` message per project, pointing at its topic |

`apix proof init` writes the project topic's id into `apix.yaml`:

```yaml
proof:
  topic: { testnet: 0.0.1234 }
```

The `proof:` field is new in this version. An older APIX reads a map with
`proof:` as invalid (the map format refuses unknown fields), so upgrade
APIX everywhere it reads the map (CI included) before you commit it.

The register message is
`{"m":"apix:<project>","op":"register","p":"hcs-2","t_id":"<project topic>"}`,
sent with the transaction memo `hcs-2:op:0:0`.

## Who holds which key

| Key | Held by | What it allows |
|---|---|---|
| Project topic submit key | The project (its `HEDERA_PRIVATE_KEY`) | Posting proofs to the project topic. Nobody else can post there. |
| Project topic admin key | Nobody: the topic is created without one | Nothing. A topic with no admin key can never be modified: its keys, memo and expiry settings cannot be changed and it cannot be deleted, by the project, by APIX or by anyone else. |
| Registry submit key | Nobody: the registry is open | Anyone can post a register message. |
| Registry admin key | Nobody | Nothing. The registry can never be modified or deleted, by APIX included. |

APIX never sees, stores or asks for a project's private key; the key stays
in the project's `.env`. If a project loses its key, it cannot post to its
topic again and nobody can rotate the key (there is no admin key). It
creates a new topic (remove `proof.topic.<network>` from `apix.yaml` and run
`apix proof init` again), which registers the new topic; the old proofs stay
readable.

Registry entries are **self-claimed**: since anyone can register, an entry
proves only that some account registered that topic under that name. `apix
proof list` shows the account that paid for each entry and flags an entry
whose topic:

- has no submit key (anyone can post to it),
- has an admin key (it can be changed or deleted),
- has a submit key that is not the registering account's key,
- has a memo that is not `apix-proof:v1:<project>` for the registered name,
- or could not be read (never treated as fine).

## What a proof contains

One HCS message per proof, compact canonical JSON (keys sorted, no
whitespace), at most 1,024 bytes (`publish` refuses anything bigger):

| Field | Value |
|---|---|
| `p`, `v` | `"apix-proof"`, `1` |
| `apix` | The APIX version that ran the checks |
| `project` | `project:` from `apix.yaml` (at most 86 bytes, to fit the topic memo) |
| `repo` | Only with `--repo`: origin's public URL, with any credentials removed |
| `commit` | The full git commit hash checked |
| `networks` | The networks whose chain was checked, e.g. `["testnet"]`; `[]` when the chain step was skipped (the map does not declare the network) |
| `map` | `"sha256:"` + the SHA-256 of `apix.yaml` as committed (`git show <commit>:apix.yaml`), so every checkout reproduces it whatever its line-ending settings. From a dirty tree: the bytes on disk that were checked |
| `result` | `"pass"` or `"fail"`: the `apix verify` verdict (any blocker fails; whatever the chain could not read is a blocker) |
| `summary` | Blocker, warning and info counts for `scan`, `map`, and each checked network under `check` |
| `findings` | `"sha256:"` + the SHA-256 of the sorted ids of the findings that counted, as compact JSON, e.g. `["0a1b…","9f8e…"]` |
| `accepted` | How many blockers were accepted in `apix.allowlist.json` (with `apix accept`) and so did not count. Absent when there are none, so a proof without it reads as before. `apix proof list` shows it: "PASS, 1 blocker accepted" |
| `dirty` | `true` only when published from a dirty tree; absent otherwise |
| `trust` | See below |

`publish` refuses an invalid `apix.yaml` (`apix verify` exits 2 there; it
is never published as a pass), a check that could not run, and a dirty
tree without `--allow-dirty`.

A chain step that could not read the mirror node counts one blocker with no
finding behind it, so the blocker count can be higher than the number of ids
in the findings hash. That is expected: it is the "unreadable is never a
pass" rule.

## What is never published

No file paths, finding messages, titles, rule names, code, evidence, key
material, environment values or account balances. Only the counts, the
hashes above, the commit, and (with `--repo`) the public repository URL.

## Trust levels

| `trust` | When | What it means |
|---|---|---|
| `reproducible` | Published from a clean tree (no uncommitted changes, no untracked files) | The commit and hashes are pinned: anyone with the repository can re-run the checks and compare. |
| `self-reported` | Published with `--allow-dirty` from a tree with changes | The project says this is what it saw; the files checked are not in any commit, so nobody else can reproduce it. |
| `attested` | Reserved | For proofs published by the APIX GitHub Action with GitHub artifact attestations. Not built yet; readers accept the value. |

The trust level follows the tree, not the flag: `--allow-dirty` on a clean
tree still publishes `reproducible`.

## Reproducing a proof

1. Read the proof: `apix proof list --network testnet --topic <topic id>`,
   or the message on HashScan. Note its `commit`, `apix`, `networks`, `map`
   and `findings`.
2. Check out that commit in a full clone (the scan also reads git history,
   which a shallow clone does not have):
   `git clone <repo> && cd <repo> && git checkout <commit>`
3. The map hash: `git show <commit>:apix.yaml | sha256sum` must equal `map`
   (without the `sha256:` prefix).
4. Run the same APIX version: `npx apix-hedera@<apix> verify --network <network> --json > verify.json`.
   The counts in `summary` should match the proof's.
5. The findings hash:

   ```
   node -e "const s=require('./verify.json').steps;const ids=[...s.scan.findings,...(s.map.findings||[]),...((s.check&&s.check.findings)||[])].map(f=>f.id).sort();console.log('sha256:'+require('crypto').createHash('sha256').update(JSON.stringify(ids)).digest('hex'))"
   ```

   must equal `findings`.

The code and map parts reproduce exactly. The chain part is a snapshot: it
compared the map with the chain at the proof's consensus time, and a later
run compares it with the chain as it is then. A key rotated since will
change the chain counts, which is the point of re-running.

## Badge

`apix proof badge` reads the latest proof on the project's topic (public
mirror reads, no keys) and prints a README badge linked to that proof on
HashScan. `apix proof publish` prints the same badge at the end when the
proof it published qualifies.

```
[![APIX verified on testnet, proof #1 of 2026-12-23](https://img.shields.io/badge/APIX-verified%20%C2%B7%20testnet-green)](https://hashscan.io/testnet/transaction/1798022284.518205818/message)
```

- The image is a static [shields.io](https://shields.io) badge: no server of
  ours. The alt text gives the proof's number and date.
- The link is the proof's message on HashScan:
  `https://hashscan.io/<network>/transaction/<consensus timestamp>/message`,
  the Message tab of the submit transaction (topic, sequence number and
  content). HashScan has no per-message page under `/topic/<id>`; the topic
  page, with every proof, is `https://hashscan.io/<network>/topic/<id>`.
- Only a **passing, reproducible** latest proof gets a badge (`attested`
  too, once it exists), and only for a network its chain check ran on: the
  badge for `<network>` needs `<network>` in the proof's `networks`. A
  failing latest proof, a self-reported pass, a pass that did not check the
  chain on that network, a latest message that is not a valid proof, or a
  topic a reader should not trust (no submit key, an admin key, deleted,
  wrong memo) gets none, and the command says why. An older pass is never
  used instead of the latest proof.
- The badge is static: it shows the proof it was made from. Re-run
  `apix proof badge --readme` after each `apix proof publish`.

Options: `--network <testnet|mainnet>` (default: the only network with a
proof topic in `apix.yaml`), `--topic <id>` (default:
`proof.topic.<network>`; needs `--network`), `--directory <path>`, `--json`.

`--readme` writes the badge into `README.md` between two markers:

```
<!-- apix:badge -->
[![APIX verified on ...](...)](...)
<!-- /apix:badge -->
```

The first run adds the block under the first heading (at the top when there
is no heading); later runs replace what is between the markers. Every byte
outside the block stays as it was. When the latest proof gets no badge,
`--readme` removes the block, markers included, so the README never shows a
verification that is no longer the latest; every other byte stays (the blank
lines around the block too). The next qualifying run adds it back.

## Exit codes

| Command | 0 | 1 | 2 |
|---|---|---|---|
| `apix proof publish` | Published, result pass | Published, result fail | Could not run; nothing was published |
| `apix proof init` | Topic created (or already there) and registered | | Could not run, or refused |
| `apix proof list` | Listed (invalid messages are listed as invalid) | | Could not read |
| `apix proof badge` | Badge printed (or written to `README.md`) | The latest proof gets no badge; the reason is printed | Could not run: no proof on the topic, no topic, or it could not be read |

Every write is confirmed on the mirror node before it is reported. If the
mirror node does not show a transaction within 60 seconds, the command fails
and says the write is not confirmed: look the transaction up on HashScan
before retrying, so nothing is published twice.
