// src/map/schema.ts
//
// The production map (apix.yaml) schema, v0. The map declares how an app may
// behave on-chain: who holds which key or role (holders), what each token and
// contract's keys are, and where alerts go. `apix check` later compares this
// declaration with the chain; `apix map validate` checks the file is coherent.
//
// Structural rules live here (zod): unknown fields are rejected, account ids
// have a fixed shape, a multisig needs at least two members. Cross-references
// (a key naming a holder that exists, an id only on a declared network) need
// the whole map and are checked in parse.ts, which can point at the exact line.

import { z } from 'zod';

/** The networks a map may target. Account ids are declared per network. */
export const NETWORKS = ['testnet', 'mainnet'] as const;
export type NetworkName = (typeof NETWORKS)[number];

/** The token key roles a map may pin. A role left out is simply not checked. */
export const TOKEN_KEY_ROLES = ['admin', 'supply', 'kyc', 'freeze', 'wipe', 'pause', 'fee_schedule', 'metadata'] as const;
export type TokenKeyRole = (typeof TOKEN_KEY_ROLES)[number];

/** 0.0.1234 — a Hedera entity id */
const AccountId = z.string().regex(/^\d+\.\d+\.\d+$/, 'must be a Hedera id like 0.0.1234');

/** Per-network ids, e.g. { testnet: 0.0.5, mainnet: 0.0.9 }; at least one network */
const NetworkMap = z
  .partialRecord(z.enum(NETWORKS), AccountId)
  .refine(map => Object.keys(map).length > 0, { message: 'needs at least one network, e.g. { testnet: 0.0.1234 }' });

/** "none" means the power must not exist; otherwise the name of a holder */
const HolderRef = z.string().min(1);
const KeyHolderOrNone = z.union([z.literal('none'), HolderRef]);

/** A token's fungibility and supply model, as decided and recorded in the map. */
const TokenType = z.enum(['fungible', 'nft']);
const SupplyTypeSchema = z.enum(['finite', 'infinite']);
export type MapTokenType = z.infer<typeof TokenType>;
export type SupplyType = z.infer<typeof SupplyTypeSchema>;

/** 0 to 18 inclusive; a non-integer or out-of-range value gets one clear message. */
const Decimals = z
  .number()
  .refine(n => Number.isInteger(n) && n >= 0 && n <= 18, 'decimals must be a whole number from 0 to 18');

const MAX_SUPPLY_MESSAGE =
  'max_supply must be a whole number in the token\'s smallest unit, e.g. `1000000000` for 1,000 tokens with 6 decimals';

const MAX_SUPPLY_TOO_LARGE =
  'max_supply is too large to write as a plain number (above 9007199254740991); quote it as a string, e.g. max_supply: "100000000000000000"';

/**
 * A positive whole number in the token's smallest unit. Accepts a YAML integer
 * or a string of digits and stores it as a string, because Hedera supplies are
 * int64 and can exceed JavaScript's safe integer range. Rejects "1e9", "1,000",
 * decimals, zero and negatives.
 *
 * A YAML integer above 2^53-1 is rounded to a float before zod sees it (e.g.
 * 12345678901234567 arrives as ...568), so plain numbers must be safe integers;
 * larger supplies have to be quoted, where they stay exact at any size.
 */
const MaxSupply = z
  .union([z.number(), z.string()])
  .superRefine((v, ctx) => {
    if (typeof v === 'number') {
      if (Number.isSafeInteger(v) && v > 0) return;
      const tooLarge = Number.isInteger(v) && v > Number.MAX_SAFE_INTEGER;
      ctx.addIssue({ code: 'custom', message: tooLarge ? MAX_SUPPLY_TOO_LARGE : MAX_SUPPLY_MESSAGE });
      return;
    }
    const digits = v.trim();
    if (!/^\d+$/.test(digits) || /^0+$/.test(digits)) ctx.addIssue({ code: 'custom', message: MAX_SUPPLY_MESSAGE });
  })
  .transform(v => (typeof v === 'number' ? String(v) : v.trim()));

/** Plain-text notes recorded on a token or contract; shown to agents, not compared. */
const Caveats = z.array(z.string().min(1).max(500));

/** A spending/acting limit on an agent */
const Limit = z.strictObject({
  action: z.string().min(1),
  token: z.string().min(1).optional(),
  max: z.number().positive(),
  per: z.enum(['transaction', 'hour', 'day', 'week', 'month']),
});

const PersonHolder = z.strictObject({
  kind: z.literal('person'),
  account: NetworkMap,
});

const ServiceHolder = z.strictObject({
  kind: z.literal('service'),
  account: NetworkMap,
});

const MultisigHolder = z.strictObject({
  kind: z.literal('multisig'),
  threshold: z.number().int().positive(),
  members: z.array(HolderRef).min(2, 'a multisig needs at least two members'),
  account: NetworkMap.optional(),
});

const AgentHolder = z.strictObject({
  kind: z.literal('agent'),
  // An agent acts only through this service, never a raw key
  via: HolderRef,
  limits: z.array(Limit).default([]),
});

export const Holder = z.discriminatedUnion('kind', [PersonHolder, ServiceHolder, MultisigHolder, AgentHolder]);

const Token = z.strictObject({
  id: NetworkMap,
  keys: z.partialRecord(z.enum(TOKEN_KEY_ROLES), KeyHolderOrNone).default({}),
  // Decided values the token was created with; each optional and checked only when present.
  symbol: z.string().min(1).optional(),
  type: TokenType.optional(),
  decimals: Decimals.optional(),
  supply_type: SupplyTypeSchema.optional(),
  max_supply: MaxSupply.optional(),
  // A holder name (never "none": every token has a treasury).
  treasury: HolderRef.optional(),
  caveats: Caveats.optional(),
});

const Upgrade = z.union([
  z.literal('none'),
  z.strictObject({
    by: HolderRef,
    // "48h", "7d"; free text, not parsed in v0
    timelock: z.string().min(1).optional(),
  }),
]);

const Contract = z.strictObject({
  id: NetworkMap,
  // Hedera-native admin key (entity-level), holder name or "none"
  admin_key: KeyHolderOrNone.default('none'),
  // EVM proxy upgrade rights, or "none"
  upgrade: Upgrade.default('none'),
  caveats: Caveats.optional(),
});

const Alerts = z.strictObject({
  slack: z.string().optional(),
  discord: z.string().optional(),
  telegram: z.string().optional(),
  email: z.string().optional(),
});

/**
 * Where the project publishes its verification proofs on HCS (APIX-45).
 * `apix proof init` writes it; one topic per network, created by the project.
 */
const Proof = z.strictObject({
  topic: NetworkMap,
});

export const ProductionMapSchema = z.strictObject({
  // Map format version; only 1 is understood today
  apix: z.literal(1),
  project: z.string().min(1),
  networks: z.array(z.enum(NETWORKS)).min(1),
  holders: z.record(z.string().min(1), Holder),
  tokens: z.record(z.string().min(1), Token).default({}),
  contracts: z.record(z.string().min(1), Contract).default({}),
  alerts: Alerts.optional(),
  proof: Proof.optional(),
});

export type ProductionMap = z.infer<typeof ProductionMapSchema>;
export type MapHolder = z.infer<typeof Holder>;
export type MapToken = z.infer<typeof Token>;
export type MapContract = z.infer<typeof Contract>;

/** The map as a JSON Schema (draft 2020-12), for editor autocomplete.
 *  Derived from the input side: max_supply accepts a YAML integer or a string of
 *  digits (it is stored as a string), which the output side could not represent. */
export function jsonSchema(): object {
  return z.toJSONSchema(ProductionMapSchema, { target: 'draft-2020-12', io: 'input' });
}
