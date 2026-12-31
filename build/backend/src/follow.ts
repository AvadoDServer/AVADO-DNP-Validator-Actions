/**
 * What became of a request after the owner's wallet sent it.
 *
 * A mined transaction only means that the contract took the request and the fee. The beacon chain
 * then does it or silently ignores it. "accepted" is only ever said with proof from the beacon chain
 * (the withdrawal is in its queue, or the validator is compounding), "ignored" only when the
 * contract has handed over everything, the beacon chain is past that block, and there is no proof.
 * When the proof can no longer be found, the answer is "unknown", never a guess.
 */
import type { PendingPartial } from "./beacon";
import type { Action } from "./rules";

export type Stage =
  /** The box's node does not know the transaction (just sent, or dropped). */
  | "not-found"
  /** Known, not in a block yet. */
  | "waiting"
  /** Another transaction took its place: cancelled in the wallet. */
  | "cancelled"
  /** In a block, but it failed: nothing was asked for. */
  | "failed"
  /** In a block and it worked, but the request in it is not this one. */
  | "different"
  /** In a block; the beacon chain has not had its turn yet. */
  | "processing"
  | "accepted"
  | "paid"
  | "ignored"
  /** It went through, but this box can no longer tell what became of it. */
  | "unknown";

/** Blocks after the contract handed the request over before "ignored" may be said (from Gloas on the beacon chain acts one block later). */
export const SETTLE_BLOCKS = 5;

/** "epoch:amountGwei" */
export const partialKey = (p: { epoch: number; amountGwei: bigint }): string => `${p.epoch}:${p.amountGwei}`;

export function parsePartialKey(text: string): { epoch: number; amountGwei: bigint } | null {
  const m = /^(\d{1,12}):(\d{1,20})$/.exec(text);
  return m ? { epoch: Number(m[1]), amountGwei: BigInt(m[2]!) } : null;
}

/** This validator's entries that were not there before the request, in the order of the queue. */
export function newPartials(mine: PendingPartial[], before: readonly string[]): PendingPartial[] {
  const old = new Map<string, number>();
  for (const k of before) old.set(k, (old.get(k) ?? 0) + 1);
  return mine.filter((p) => {
    const k = partialKey(p);
    const n = old.get(k) ?? 0;
    if (n > 0) old.set(k, n - 1);
    return n === 0;
  });
}

export interface Evidence {
  action: Action;
  amountGwei: bigint | null;
  /** This validator's entries in the withdrawal queue now. */
  mine: PendingPartial[];
  /** Its entries before the request. */
  before: readonly string[];
  /** The entry an earlier look already proved to be ours. */
  seen: { epoch: number; amountGwei: bigint } | null;
  /**
   * The amounts of all requests the owner sent for this validator since `before`, oldest first, and
   * which of them is this one. The beacon chain takes them in this order until nothing is left, so
   * the first new entry in the queue belongs to the first request, and so on.
   */
  asked: bigint[];
  place: number;
  compounding: boolean;
  /** The validator is leaving or was slashed: then a queued withdrawal may be dropped without a payout. */
  leaving: boolean;
  epoch: number;
  /** The first epoch at which this request could have been paid out already. */
  earliestPayout: number;
  /** The contract's queue was empty at a block that is not earlier than the request's, and the beacon chain is past it. */
  handedOver: boolean;
}

/** The verdict once the transaction is in a block and succeeded. */
export function judge(e: Evidence): { stage: Stage; entry?: { epoch: number; amountGwei: bigint } } {
  if (e.action === "compound") return { stage: e.compounding ? "accepted" : e.handedOver ? "ignored" : "processing" };
  if (e.seen) {
    const still = e.mine.some((p) => p.epoch === e.seen!.epoch && p.amountGwei === e.seen!.amountGwei);
    if (still) return { stage: "accepted", entry: e.seen };
    // Out of the queue once its epoch has come: paid out. Before that it can only be a reorganised chain: look again.
    if (e.epoch >= e.seen.epoch) return { stage: e.leaving ? "unknown" : "paid", entry: e.seen };
  }
  const fresh = newPartials(e.mine, e.before);
  // Late enough that entries may have been paid and gone: only a complete set can still be matched.
  if (e.epoch >= e.earliestPayout && fresh.length < e.asked.length) return { stage: "unknown" };
  const found = fresh[e.place];
  // The beacon chain may have made it smaller than asked (when the balance had dropped), never larger.
  if (found) return found.amountGwei <= e.asked[e.place]! ? { stage: "accepted", entry: { epoch: found.epoch, amountGwei: found.amountGwei } } : { stage: "unknown" };
  return { stage: e.handedOver ? "ignored" : "processing" };
}
