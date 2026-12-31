/**
 * The rules of the two requests this app prepares, as pure functions.
 *
 *  - Withdrawal request, EIP-7002: takes a part of the balance out of a compounding validator.
 *  - Consolidation request with source = target, EIP-7251: switches a validator to compounding.
 *
 * The beacon chain never answers a request it does not like. It ignores it, and the network fee is
 * gone. So everything process_withdrawal_request and process_consolidation_request check (consensus
 * specs, electra/beacon-chain.md) is checked here first, with the box's own beacon node.
 *
 * THE ONE RULE THAT MATTERS MOST: a withdrawal request with amount 0 is not "nothing". It is a full
 * exit of the validator. `withdrawalData` refuses 0, and nothing else in this package builds calldata.
 */

export const WITHDRAWAL_CONTRACT = "0x00000961ef480eb55e80d19ad83579a64c007002";
export const CONSOLIDATION_CONTRACT = "0x0000bbddc7ce488642fb579f8b00f3a590007251";

export const FAR_FUTURE_EPOCH = "18446744073709551615";
const MAX_UINT64 = (1n << 64n) - 1n;
const PUBKEY_RE = /^0x[0-9a-f]{96}$/;

export type Action = "withdraw" | "compound";

/** What the box's beacon node says about the network's rules (/eth/v1/config/spec). */
export interface Spec {
  secondsPerSlot: number;
  slotsPerEpoch: number;
  /** 32 ETH in gwei: what always stays in the validator. */
  minActivationGwei: bigint;
  /** 2048 ETH in gwei: above this a compounding validator is paid out by itself. */
  maxCompoundingGwei: bigint;
  /** Epochs a validator must have been active before it may ask for a withdrawal. */
  shardCommitteePeriod: number;
  /** Epochs between leaving the exit queue and the payout. */
  withdrawabilityDelay: number;
  maxSeedLookahead: number;
  /** The most ETH (in gwei) that leaves through the exit queue in one epoch. */
  exitChurnGwei: bigint;
  pendingPartialsLimit: number;
  /** When Glamsterdam (Gloas) starts, or null when no date is set. */
  gloasEpoch: number | null;
}

/** A pubkey as 0x + 96 lower-case hex characters, or null. */
export function normalizePubkey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let v = value.trim().toLowerCase();
  if (!v.startsWith("0x")) v = `0x${v}`;
  return PUBKEY_RE.test(v) ? v : null;
}

function pubkeyHex(pubkey: string): string {
  if (!PUBKEY_RE.test(pubkey)) throw new Error("not a validator public key");
  return pubkey.slice(2);
}

/** Calldata of a partial withdrawal: pubkey (48 bytes) + amount in gwei (8 bytes, big-endian). */
export function withdrawalData(pubkey: string, amountGwei: bigint): string {
  if (typeof amountGwei !== "bigint") throw new Error("the amount must be a whole number of gwei");
  if (amountGwei <= 0n) throw new Error("refused: an amount of 0 would exit the validator");
  if (amountGwei > MAX_UINT64) throw new Error("the amount is too large");
  return `0x${pubkeyHex(pubkey)}${amountGwei.toString(16).padStart(16, "0")}`;
}

/** Calldata of a switch to compounding: the same pubkey twice (source = target). */
export function compoundingData(pubkey: string): string {
  const key = pubkeyHex(pubkey);
  return `0x${key}${key}`;
}

export type CredentialType = "bls" | "execution" | "compounding" | "other";

/** 0x00 / 0x01 / 0x02 withdrawal credentials, and the address in the last two. */
export function parseCredentials(credentials: string): { type: CredentialType; address: string | null } {
  const c = credentials.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(c)) return { type: "other", address: null };
  const prefix = c.slice(2, 4);
  if (prefix === "00") return { type: "bls", address: null };
  if (prefix === "01" || prefix === "02") return { type: prefix === "01" ? "execution" : "compounding", address: `0x${c.slice(26)}` };
  return { type: "other", address: null };
}

/** The state of one validator, as far as the rules need it. */
export interface ValidatorFacts {
  /** The beacon API's status ("active_ongoing", …), or null when the chain does not know the key. */
  status: string | null;
  balanceGwei: bigint;
  effectiveGwei: bigint;
  type: CredentialType;
  /** The epoch it became active, or null (not yet). */
  activationEpoch: number | null;
  /** The epoch it exits, or null (no exit asked for). */
  exitEpoch: number | null;
  slashed: boolean;
  /** Sum of its partial withdrawals that are on their way, in gwei. */
  pendingWithdrawalGwei: bigint;
  /** What the withdrawal address is: an ordinary wallet, a smart contract, or not known (no execution node). */
  addressKind: "wallet" | "contract" | "unknown";
}

/** Why an action is not possible now. The page has the words for each. */
export type Reason =
  | "unknown-validator"
  | "not-active-yet"
  | "exiting"
  | "too-new"
  | "old-credentials"
  | "not-compounding"
  | "already-compounding"
  | "nothing-to-take"
  | "queue-full";

export type Verdict = { ok: true } | { ok: false; reason: Reason; /** too-new: the first epoch it is possible. */ epoch?: number };

const no = (reason: Reason, epoch?: number): Verdict => (epoch === undefined ? { ok: false, reason } : { ok: false, reason, epoch });

/** What both requests need: known, active, not leaving. */
function common(v: ValidatorFacts): Verdict {
  if (v.status === null) return no("unknown-validator");
  if (v.exitEpoch !== null || v.slashed || /^(active_exiting|active_slashed|exited|withdrawal)/.test(v.status)) return no("exiting");
  if (v.status !== "active_ongoing" || v.activationEpoch === null) return no("not-active-yet");
  if (v.type === "bls" || v.type === "other") return no("old-credentials");
  return { ok: true };
}

/** The most that can be taken out now: everything above 32 ETH that is not already on its way. Never negative. */
export function availableGwei(v: ValidatorFacts, spec: Spec): bigint {
  if (v.type !== "compounding" || v.effectiveGwei < spec.minActivationGwei) return 0n;
  const free = v.balanceGwei - spec.minActivationGwei - v.pendingWithdrawalGwei;
  return free > 0n ? free : 0n;
}

export function canWithdraw(v: ValidatorFacts, spec: Spec, epoch: number, pendingPartials: number): Verdict {
  const c = common(v);
  if (!c.ok) return c;
  if (v.type !== "compounding") return no("not-compounding");
  const from = v.activationEpoch! + spec.shardCommitteePeriod;
  if (epoch < from) return no("too-new", from);
  if (availableGwei(v, spec) === 0n) return no("nothing-to-take");
  if (pendingPartials >= spec.pendingPartialsLimit) return no("queue-full");
  return { ok: true };
}

export function canCompound(v: ValidatorFacts): Verdict {
  const c = common(v);
  if (!c.ok) return c;
  if (v.type === "compounding") return no("already-compounding");
  return { ok: true };
}

const FEE_UPDATE_FRACTION = 17n;

/** fake_exponential(1, excess, 17) of EIP-7002 and EIP-7251: the contracts' fee, in wei, for an excess. */
export function requestFee(excess: bigint): bigint {
  let i = 1n;
  let output = 0n;
  let accum = FEE_UPDATE_FRACTION;
  while (accum > 0n) {
    output += accum;
    accum = (accum * excess) / (FEE_UPDATE_FRACTION * i);
    i += 1n;
  }
  return output / FEE_UPDATE_FRACTION;
}

/**
 * The gas limit for a request. The estimate is only true for this moment: when the contract's queue
 * is longer at the time the transaction is mined, it writes to fresh storage, which costs more. From
 * Glamsterdam on a fresh storage slot costs about 98,000 gas (EIP-8037), and up to six are written.
 * Gas that is not used is not paid. The higher floor starts a day early, for a transaction that waits.
 */
export function gasLimit(estimate: bigint, epoch: number, spec: Spec): bigint {
  const dayInEpochs = Math.ceil(86_400 / (spec.secondsPerSlot * spec.slotsPerEpoch));
  const floor = spec.gloasEpoch !== null && epoch >= spec.gloasEpoch - dayInEpochs ? 800_000n : 200_000n;
  const roomy = (estimate * 5n) / 4n;
  return roomy > floor ? roomy : floor;
}

/** The time an epoch starts, in ms. */
export const epochTime = (epoch: number, genesisTime: number, spec: Spec): number =>
  (genesisTime + epoch * spec.slotsPerEpoch * spec.secondsPerSlot) * 1000;
