# The production map (`apix.yaml`)

The production map is one reviewed file at the root of your repository. It
declares how your app may behave on-chain: who holds which key or role, and how
your tokens and contracts are governed. APIX keeps the app and the chain
faithful to this map:

- `apix map validate` checks the file is coherent and reviews it for authority
  risks (no keys, no network).
- `apix check --network testnet` reads the chain through the public mirror node
  and reports where the chain disagrees with the map (no keys, read-only).

Both report in the same format as [`apix scan`](commands.md#no-keys-needed), and
the GitHub Action runs all three on every pull request.

## Example

```yaml
apix: 1                        # map format version (only 1 today)
project: carbon-credits
networks: [testnet, mainnet]   # the networks this map targets

holders:                       # who holds power; every key below names one of these
  treasury:
    kind: multisig
    threshold: 2               # 2 of the members must sign
    members: [awa, mei]
    account: { testnet: 0.0.5123400 }
  awa:    { kind: person,  account: { testnet: 0.0.5123401 } }
  mei:    { kind: person,  account: { testnet: 0.0.5123402 } }
  signer: { kind: service, account: { testnet: 0.0.5123499 } }
  credit-issuer:
    kind: agent
    via: signer                # an agent acts only through a service, never a raw key
    limits:
      - { action: mint, token: CREDIT, max: 10000, per: day }

tokens:
  CREDIT:
    id: { testnet: 0.0.5200001 }
    keys:                      # a role left out is not checked; "none" means it must not exist
      admin: treasury
      supply: signer
      kyc: mei
      pause: treasury
      freeze: none
      wipe: none
      fee_schedule: none
      metadata: none

contracts:
  Marketplace:
    id: { testnet: 0.0.5200010 }
    admin_key: none                          # Hedera-native admin key, or a holder
    upgrade: { by: treasury, timelock: 48h } # EVM proxy upgrade rights, or "none"

alerts:
  slack: "#ops"
```

A real, runnable example (the accounts and token APIX created on testnet) is in
[examples/proof-app.apix.yaml](examples/proof-app.apix.yaml).

## Fields

### `apix`, `project`, `networks`

- `apix`: the map format version. Only `1` is understood today.
- `project`: a name for the app.
- `networks`: the networks this map targets, any of `testnet`, `mainnet`. Every
  id below is given per network, and an id for a network not listed here is an
  error.

### `holders`

Everyone who holds power on-chain. Every key or role elsewhere in the map names
one of these. Four kinds:

- `person` — a human, with an `account` per network.
- `multisig` — a `threshold` and at least two `members` (each a holder name);
  `account` is optional.
- `service` — a backend signer (for example the APIX signer), with an `account`.
- `agent` — acts only through a service (`via`), never a raw key, and should
  carry `limits` (`action`, optional `token`, `max`, `per`:
  `transaction`/`hour`/`day`/`week`/`month`).

### `tokens`

Each token has an `id` per network and a `keys` block. The roles are `admin`,
`supply`, `kyc`, `freeze`, `wipe`, `pause`, `fee_schedule`, `metadata`. Each is
either a holder name or `none`:

- a holder name — that holder's account key must hold the role on-chain;
- `none` — the role must not be set on-chain;
- a role left out of the map is not checked.

A token can also record the values it was **decided** to have. On Hedera the
symbol, type, decimals, supply type and max supply are fixed when the token is
created — a session that "changes decimals" is really creating a different
token — so `apix check` reads each from the mirror node and reports any
difference as a blocker. Every field is optional; one left out is not checked.

```yaml
tokens:
  REWARD:
    id: { testnet: 0.0.5200001 }
    symbol: REWARD            # the on-chain symbol (the map key is only a label)
    type: fungible            # fungible | nft
    decimals: 6               # 0 to 18
    supply_type: finite       # finite | infinite
    max_supply: "1000000000000"  # smallest units: 1,000,000 REWARD at 6 decimals
    treasury: treasury        # a holder name; the account that holds the supply
    keys: { admin: treasury, supply: treasury }
    caveats:
      - "Supply is fixed; minting beyond max_supply is impossible by design."
```

- `max_supply` is in the token's **smallest unit** — what the chain stores. A cap
  of 1,000,000 tokens with 6 decimals is `"1000000000000"`. **Write large values in
  quotes**: a plain number above 9,007,199,254,740,991 (2^53−1) loses precision, but
  as a string it is exact at any size (Hedera supplies are int64). Only applies to a
  `finite` supply.
- `treasury` names the holder whose account is the token's treasury on-chain.
- `caveats` are plain text; APIX shows them to coding agents at the start of a
  session. They are stored and validated, never compared against the chain.
  Contracts can carry `caveats` too.

### `contracts`

Each contract has an `id` per network and two orthogonal controls:

- `admin_key` — the Hedera-native admin key: a holder name, or `none`. A
  contract whose admin key is its own id is *controlled by itself* (no external
  admin); `apix check` treats that like `none` but reports it so it is never
  read as "no admin at all".
- `upgrade` — the EVM proxy upgrade right: `none`, or `{ by: <holder>, timelock:
  <duration> }`. `apix check` reads the EIP-1967 proxy slots and matches the
  proxy admin to the holder's account.

### `alerts`

Where the watcher sends alerts: `slack`, `discord`, `telegram`, `email` (all
optional). Not used by `validate` or `check` yet.

## What `apix map validate` checks

Structure and cross-references, each error pointing at its line: unknown fields,
a key or member that names a holder that doesn't exist, a multisig `threshold`
greater than its `members`, an agent `via` that isn't a service, a limit on a
token that isn't in the map, and an id on a network not in `networks`.

Then it reviews a valid map for authority risks: an admin or upgrade right held
by a single person or service rather than a multisig (warning), one holder that
both administers and can upgrade a contract with no timelock (blocker, the
"Wasabi" pattern), an agent with no limits (blocker), and a supply key held by a
person instead of the signer (warning).

Exit codes: `0` valid with no blockers, `1` valid with blockers, `2` the map is
missing or invalid.

## What `apix check` compares

For every token key, contract admin key and upgrade right in the map, `apix
check` compares the declaration with the chain and reports: a key held by
someone other than declared, a key set where the map says `none`, a declared
multisig that is a single key on-chain, an entity not found on the network, and
a declared key missing on-chain. It also compares each **decided value** a token
records — symbol, type, decimals, supply type, max supply and treasury — and
reports a difference as a blocker (for type, decimals and supply type it notes
these are fixed at creation, so the id likely points at a different token than
intended). Anything it could not read (an unreachable mirror node, an account it
could not fetch, a value the mirror did not return) is reported as its own
finding, never counted as a match. `--write` saves a byte-stable result to
`apix/check.<network>.json`.

See [commands.md](commands.md#the-production-map) for the full options.
