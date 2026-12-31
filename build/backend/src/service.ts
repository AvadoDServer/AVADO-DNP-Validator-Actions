/** What the page asks for: the state of the box's nodes, the validators, a transaction to sign, and how a sent one is doing. */
import type { Beacon, BeaconValidator, PendingPartial, SyncState } from "./beacon";
import type { Config } from "./config";
import { RevertError, type Execution } from "./execution";
import { judge, parsePartialKey, SETTLE_BLOCKS, type Stage } from "./follow";
import { HttpError } from "./http-util";
import { errorMessage, type Logger } from "./log";
import { cached, type KeySource, type Nodes, type NodeState } from "./nodes";
import {
  availableGwei,
  canCompound,
  canWithdraw,
  compoundingData,
  CONSOLIDATION_CONTRACT,
  epochTime,
  gasLimit,
  requestFee,
  withdrawalData,
  WITHDRAWAL_CONTRACT,
  type Action,
  type Reason,
  type Spec,
  type ValidatorFacts,
  type Verdict,
} from "./rules";

const MIN = 60_000;

/**
 * The network's fee for a request is normally 1 wei and rises exponentially while many people ask
 * at once. Too little and the transaction fails; anything over it is kept by the contract. So the
 * transaction carries the fee as it would be after this many more requests.
 */
export const FEE_CUSHION = 100n;
/** The most the page lets anyone pay for it (0.0001 ETH). When the network asks more, it is unusually busy: come back later. */
export const MAX_FEE_WEI = 10n ** 14n;

/** A chain with mainnet's number but another start is not mainnet. */
const MAINNET_GENESIS = 1_606_824_023;

/** Codes the page has words for. */
export type Problem = "no-beacon" | "beacon-syncing" | "no-execution" | "execution-syncing" | "wrong-chain" | "busy" | "too-much" | "contract-address" | "would-fail" | "just-asked" | Reason;

/** An action that is not possible: HTTP 409 with a code the page explains. */
export class Refused extends Error {
  constructor(
    readonly code: Problem,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

interface Network {
  spec: Spec;
  genesisTime: number;
}

interface Chain extends Network {
  beacon: Beacon;
  sync: SyncState;
  /** The newest block. Everything read for one answer is read at this slot. */
  slot: number;
  epoch: number;
}

export interface ValidatorView {
  pubkey: string;
  /** null: the chain does not know this key (nothing deposited yet, or a typo). */
  index: string | null;
  /** The clients on this box that hold the key. */
  keyIn: string[];
  status: string | null;
  type: ValidatorFacts["type"] | null;
  address: string | null;
  addressKind: ValidatorFacts["addressKind"];
  balanceGwei: string;
  effectiveGwei: string;
  availableGwei: string;
  /** ETH in the deposit queue, on its way into this validator; null when it could not be read. */
  pendingDepositGwei: string | null;
  pendingWithdrawals: Array<{ amountGwei: string; epoch: number; time: number }>;
  merging: boolean;
  withdraw: Verdict & { time?: number };
  compound: Verdict & { time?: number };
}

const MAX_EXTRA = 100;
/** Different sets of validators remembered at once. */
const MAX_VIEWS = 8;
/** The remembered end of the exit queue. */
const EXITS = "exits ";
/** A request in one of the last blocks may not be in the beacon chain's queue yet. */
const RECENT_BLOCKS = 8;

export function parseIds(text: string): string[] {
  const ids = text
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length > MAX_EXTRA) throw new HttpError(400, "Too many validators");
  for (const id of ids) if (!/^(0x[0-9a-f]{96}|\d{1,10})$/.test(id)) throw new HttpError(400, "Not a validator number or public key");
  return [...new Set(ids)];
}

export class Service {
  private readonly networks = new Map<string, () => Promise<Network>>();
  private readonly kept = new Map<string, { value: Promise<unknown>; until: () => number }>();
  private readonly addressKinds = new Map<string, { at: number; kind: "wallet" | "contract" }>();

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly nodes: Nodes,
    /** The page answers on https too (it has the box's certificate). */
    private readonly httpsReady: () => boolean = () => false,
  ) {}

  /** An answer shared by everybody for a while. The oldest one goes when there are too many. */
  private keep<T>(key: string, ms: () => number, read: () => Promise<T>): Promise<T> {
    const known = this.kept.get(key);
    if (known && Date.now() < known.until()) return known.value as Promise<T>;
    this.kept.delete(key);
    const value = read();
    const at = Date.now();
    const entry = { value, until: () => at + ms() };
    this.kept.set(key, entry);
    if (this.kept.size > MAX_VIEWS) this.kept.delete(this.kept.keys().next().value!);
    value.catch(() => {
      if (this.kept.get(key) === entry) this.kept.delete(key);
    });
    return value;
  }

  private forgetViews(): void {
    for (const key of this.kept.keys()) if (!key.startsWith(EXITS)) this.kept.delete(key);
  }

  private network(beacon: Beacon): Promise<Network> {
    let f = this.networks.get(beacon.url);
    if (!f) {
      f = cached(60 * MIN, async () => {
        const [spec, genesisTime] = await Promise.all([beacon.spec(), beacon.genesisTime()]);
        if (spec.depositChainId !== this.config.chainId || (this.config.chainId === 1 && genesisTime !== MAINNET_GENESIS)) throw new Refused("wrong-chain");
        return { spec, genesisTime };
      });
      this.networks.set(beacon.url, f);
    }
    return f();
  }

  /** The beacon node, in sync, or the reason why not. */
  private async chain(): Promise<Chain> {
    const c = await this.nodes.beacon();
    if (!c.beacon || !c.sync) throw new Refused("no-beacon", { client: c.name });
    if (c.state !== "ready") throw new Refused("beacon-syncing", { client: c.name });
    const net = await this.network(c.beacon);
    return { ...net, beacon: c.beacon, sync: c.sync, slot: c.sync.headSlot, epoch: Math.floor(c.sync.headSlot / net.spec.slotsPerEpoch) };
  }

  private async executionReady(): Promise<Execution> {
    const e = await this.nodes.execution();
    if (e.state === "wrong-chain") throw new Refused("wrong-chain", { client: e.name });
    if (!e.execution) throw new Refused("no-execution", { client: e.name });
    if (e.state !== "ready") throw new Refused("execution-syncing", { client: e.name });
    return e.execution;
  }

  async status(): Promise<unknown> {
    const [b, e] = await Promise.all([this.nodes.beacon(), this.nodes.execution()]);
    let beaconState: NodeState = b.state;
    if (b.beacon) {
      try {
        await this.network(b.beacon);
      } catch (err) {
        if (err instanceof Refused && err.code === "wrong-chain") beaconState = "wrong-chain";
      }
    }
    return {
      version: this.config.packageVersion,
      chainId: this.config.chainId,
      https: this.httpsReady(),
      beacon: { client: b.name, state: beaconState, syncDistance: b.sync?.syncDistance ?? null },
      execution: { client: e.name, state: e.state },
    };
  }

  /** The wallet or contract behind an address; "unknown" when no execution client can tell. */
  private async kindOf(execution: Execution | null, address: string | null, fresh = false): Promise<ValidatorFacts["addressKind"]> {
    if (!address || !execution) return "unknown";
    const known = this.addressKinds.get(address);
    if (!fresh && known && Date.now() - known.at < 10 * MIN) return known.kind;
    try {
      const kind = await execution.addressKind(address);
      if (this.addressKinds.size > 1000) this.addressKinds.clear();
      this.addressKinds.set(address, { at: Date.now(), kind });
      return kind;
    } catch {
      return "unknown";
    }
  }

  async validators(extra: string[]): Promise<unknown> {
    const [chain, exec, keys] = await Promise.all([this.chain(), this.nodes.execution(), this.nodes.keys()]);
    const own = new Map<string, string[]>();
    for (const k of keys) for (const pk of k.pubkeys) own.set(pk, [...(own.get(pk) ?? []), k.name]);
    const ids = [...new Set([...own.keys(), ...extra])];

    // The queues can be large. When they take long to read, the answer is kept longer.
    let took = 0;
    const key = `${chain.beacon.url} ${exec.execution?.url} ${[...ids].sort().join()}`;
    const seen = await this.keep(key, () => Math.min(5 * MIN, Math.max(5_000, 30 * took)), async () => {
      const from = Date.now();
      const v = await this.view(chain, exec.execution, ids, own);
      took = Date.now() - from;
      return v;
    });
    return { ...seen, clients: keys.map((k: KeySource) => ({ name: k.name, state: k.state, keys: k.pubkeys.length })) };
  }

  /** The validators as they are in one block: balances and queues always belong together. */
  private async view(chain: Chain, execution: Execution | null, ids: string[], own: Map<string, string[]>): Promise<{ epoch: number; validators: ValidatorView[] }> {
    const { beacon, spec, epoch, slot } = chain;
    const [records, partials, merges] = await Promise.all([
      ids.length ? beacon.validators(slot, ids) : [],
      ids.length ? beacon.pendingPartials(slot) : [],
      ids.length ? beacon.pendingConsolidations(slot).catch(() => []) : [],
    ]);
    const byKey = new Map(records.map((r) => [r.pubkey, r]));
    const byIndex = new Map(records.map((r) => [r.index, r]));

    // The deposit queue is a large answer, and only matters for compounding validators.
    const compounding = new Set(records.filter((r) => r.type === "compounding").map((r) => r.pubkey));
    let deposits: Map<string, bigint> | null = new Map();
    if (compounding.size > 0) {
      deposits = await beacon.pendingDeposits(slot, compounding).catch((e: unknown) => {
        this.logger.warn(`the deposit queue could not be read: ${errorMessage(e)}`);
        return null;
      });
    }
    const merging = new Set(merges.flatMap((m) => [m.source, m.target]));

    const seen = new Set<string>();
    const views: ValidatorView[] = [];
    for (const id of ids) {
      const r = byKey.get(id) ?? byIndex.get(id);
      const pubkey = r?.pubkey ?? (id.startsWith("0x") ? id : null);
      const key = pubkey ?? id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!r) {
        views.push(unknownView(pubkey ?? "", pubkey ? null : id, pubkey ? (own.get(pubkey) ?? []) : []));
        continue;
      }
      const mine = partials.filter((p) => p.index === r.index);
      const facts = factsOf(r, mine, await this.kindOf(execution, r.address));
      views.push({
        pubkey: r.pubkey,
        index: r.index,
        keyIn: own.get(r.pubkey) ?? [],
        status: r.status,
        type: r.type,
        address: r.address,
        addressKind: facts.addressKind,
        balanceGwei: String(r.balanceGwei),
        effectiveGwei: String(r.effectiveGwei),
        availableGwei: String(availableGwei(facts, spec)),
        pendingDepositGwei: deposits === null ? null : String(deposits.get(r.pubkey) ?? 0n),
        pendingWithdrawals: mine.map((p) => ({ amountGwei: String(p.amountGwei), epoch: p.epoch, time: epochTime(p.epoch, chain.genesisTime, spec) })),
        merging: merging.has(r.index),
        withdraw: this.withTime(canWithdraw(facts, spec, epoch, partials.length), chain),
        compound: this.withTime(canCompound(facts), chain),
      });
    }
    return { epoch, validators: views };
  }

  private withTime(v: Verdict, chain: Network): Verdict & { time?: number } {
    return !v.ok && v.epoch !== undefined ? { ...v, time: epochTime(v.epoch, chain.genesisTime, chain.spec) } : v;
  }

  /**
   * When a withdrawal asked for now would be paid out. It goes through the same queue as validators
   * that leave, so it waits behind everything already in it, then the fixed delay (about 27 hours).
   * The queue's end is not in the API; the last exit and the last withdrawal in it show where it is.
   */
  private async payoutEpoch(chain: Chain, partials: PendingPartial[], amountGwei: bigint): Promise<{ epoch: number; sure: boolean }> {
    const { beacon, spec, epoch, slot } = chain;
    let exits: number | null = null;
    let sure = true;
    try {
      exits = await this.keep(`${EXITS}${beacon.url}`, () => 5 * MIN, async () => {
        // Validators that are merged into another one leave through a queue of their own.
        const merging = new Set((await beacon.pendingConsolidations(slot)).map((m) => m.source));
        return beacon.exitQueueEnd(slot, merging);
      });
    } catch (e) {
      sure = false;
      this.logger.warn(`the exit queue could not be read: ${errorMessage(e)}`);
    }
    const lastPartial = partials.reduce((m, p) => Math.max(m, p.epoch - spec.withdrawabilityDelay), 0);
    // A large amount takes more than one epoch to leave.
    const more = Number((amountGwei - 1n) / spec.exitChurnGwei);
    return { epoch: Math.max(epoch + 1 + spec.maxSeedLookahead, exits ?? 0, lastPartial) + more + spec.withdrawabilityDelay, sure };
  }

  /** Everything checked again with fresh data, then the exact transaction for the owner's wallet. */
  async prepare(action: Action, pubkey: string, amountGwei: bigint | null): Promise<unknown> {
    const [chain, execution] = await Promise.all([this.chain(), this.executionReady()]);
    const { beacon, spec, epoch, slot } = chain;
    const [[record], partials] = await Promise.all([beacon.validators(slot, [pubkey]), beacon.pendingPartials(slot)]);
    if (!record) throw new Refused("unknown-validator");
    const mine = partials.filter((p) => p.index === record.index);
    const facts = factsOf(record, mine, await this.kindOf(execution, record.address, true));

    const verdict = action === "withdraw" ? canWithdraw(facts, spec, epoch, partials.length) : canCompound(facts);
    if (!verdict.ok) throw new Refused(verdict.reason, { time: this.withTime(verdict, chain).time });

    // A contract (a pool, a Safe) has to send the request itself; a browser wallet cannot do it for it.
    if (facts.addressKind === "contract") throw new Refused("contract-address");
    if (facts.addressKind !== "wallet") throw new Refused("no-execution");

    const available = availableGwei(facts, spec);
    let to: string;
    let data: string;
    if (action === "withdraw") {
      if (amountGwei === null || amountGwei <= 0n) throw new HttpError(400, "The amount must be more than 0");
      if (amountGwei > available) throw new Refused("too-much", { availableGwei: String(available) });
      to = WITHDRAWAL_CONTRACT;
      data = withdrawalData(record.pubkey, amountGwei);
    } else {
      to = CONSOLIDATION_CONTRACT;
      data = compoundingData(record.pubkey);
    }

    // A request that was just sent (from another browser, or another page) is not in the numbers above
    // yet. Two in a row would take out more than the owner sees here.
    const latest = await execution.blockNumber();
    // When the contract's queue is long, one from further back may still be in it.
    const recent = await execution.requests(to, latest - RECENT_BLOCKS - (await execution.requestQueueLength(to, latest)));
    if (recent.some((r) => r.source === record.address && r.data.startsWith(record.pubkey))) throw new Refused("just-asked");

    const excess = await execution.requestExcess(to);
    const now = await execution.requestFee(to);
    if (now > MAX_FEE_WEI) throw new Refused("busy");
    const cushioned = requestFee(excess + FEE_CUSHION);
    const value = cushioned > MAX_FEE_WEI ? MAX_FEE_WEI : cushioned;
    if (value < now) throw new Refused("busy");

    const from = record.address!;
    const [balance, block] = await Promise.all([execution.balance(from), execution.block("latest")]);
    let gas: bigint | null = null;
    try {
      gas = await execution.estimateGas({ from, to, data, value });
    } catch (e) {
      if (!(e instanceof RevertError)) throw e;
      // A wallet without ETH cannot even be estimated; the page asks for ETH for the network fee.
      if (balance > value) throw new Refused("would-fail");
    }
    const limit = gas === null ? null : gasLimit(gas, epoch, spec);
    const tip = await execution.priorityFee().catch(() => 10n ** 9n);
    const baseFee = block?.baseFee ?? 0n;
    // Shown: what it will really cost now. Needed: what a wallet asks for before it sends anything.
    const costWei = gas === null ? null : gas * (baseFee + tip) + value;
    const neededWei = limit === null ? null : limit * (2n * baseFee + tip) + value;
    const payout = action === "withdraw" ? await this.payoutEpoch(chain, partials, amountGwei!) : null;

    return {
      action,
      index: record.index,
      pubkey: record.pubkey,
      amountGwei: action === "withdraw" ? String(amountGwei) : null,
      balanceGwei: String(record.balanceGwei),
      availableGwei: String(available),
      /** What goes back through the deposit queue when it becomes compounding. */
      requeuedGwei: action === "compound" && record.balanceGwei > spec.minActivationGwei ? String(record.balanceGwei - spec.minActivationGwei) : "0",
      addressKind: facts.addressKind,
      tx: { chainId: this.config.chainId, from, to, data, value: String(value), gas: limit === null ? null : String(limit) },
      costWei: costWei === null ? null : String(costWei),
      walletBalanceWei: String(balance),
      neededWei: neededWei === null ? null : String(neededWei),
      enoughForFee: neededWei !== null && balance >= neededWei,
      payout: payout && { epoch: payout.epoch, time: epochTime(payout.epoch, chain.genesisTime, spec), sure: payout.sure },
      /** This validator's withdrawals already on their way: the page sends them back to `follow`. */
      before: mine.map((p) => `${p.epoch}:${p.amountGwei}`),
      /** The first block the request can be in. */
      fromBlock: latest + 1,
    };
  }

  /** How a sent request is doing (follow.ts has the rules). */
  async follow(q: FollowQuery): Promise<unknown> {
    const execution = await this.executionReady();
    const chain = await this.chain();
    const contract = q.action === "withdraw" ? WITHDRAWAL_CONTRACT : CONSOLIDATION_CONTRACT;
    const data = q.action === "withdraw" ? withdrawalData(q.pubkey, q.amountGwei!) : compoundingData(q.pubkey);
    const [record] = await chain.beacon.validators(chain.slot, [q.pubkey]);
    if (!record?.address) throw new Refused("unknown-validator");

    let hash = q.hash;
    let receipt = await execution.receipt(hash);
    if (!receipt) {
      const tx = await execution.transaction(hash);
      if (tx) return { stage: "waiting", nonce: tx.nonce };
      // Sped up in the wallet: the same request in another transaction with the same number.
      if (q.nonce !== null) {
        for (const r of await execution.requests(contract, q.fromBlock)) {
          if (r.source !== record.address || r.data !== data || (await execution.transaction(r.hash))?.nonce !== q.nonce) continue;
          hash = r.hash;
          receipt = await execution.receipt(hash);
        }
        if (!receipt && (await execution.finalNonce(record.address)) > q.nonce) return { stage: "cancelled", final: true };
      }
      if (!receipt) return { stage: "not-found" };
    }

    const found = receipt;
    const final = await execution.finalBlock().then((n) => found.blockNumber <= n, () => false);
    const say = (stage: Stage, extra: Record<string, unknown> = {}) => ({ stage, final, block: found.blockNumber, ...(hash !== q.hash && { hash }), ...extra });
    if (!receipt.ok) return say("failed");
    // The contract logs every request it takes: who asked (20 bytes), then exactly the calldata.
    const wanted = record.address + data.slice(2);
    if (!receipt.logs.some((l) => l.address === contract && l.data === wanted)) return say("different");

    // The owner's other requests for this validator since then, in the order the beacon chain takes them.
    const asked = (await execution.requests(contract, Math.min(q.fromBlock, receipt.blockNumber))).filter((r) => r.source === record.address && r.data.startsWith(record.pubkey) && !/^0{16}$/.test(r.data.slice(98)));
    const place = asked.findIndex((r) => r.hash === hash);
    if (place < 0) return say("processing");

    // The contract first, the beacon chain after it: what was handed over by then is visible in its state.
    const settled = (await execution.blockNumber()) - SETTLE_BLOCKS;
    const handedOver = receipt.blockNumber <= settled && ((await execution.requestQueueLength(contract, settled)) === 0);
    const later = handedOver ? await execution.block(settled + 2) : null;
    const now = await this.chain();
    const caughtUp = later !== null && now.slot >= this.slotAt(later.time, now);
    const [[fresh], partials, mined] = await Promise.all([
      now.beacon.validators(now.slot, [q.pubkey]),
      q.action === "withdraw" ? now.beacon.pendingPartials(now.slot) : [],
      execution.block(receipt.blockNumber),
    ]);
    if (!fresh || !mined) return say("processing");
    const minedEpoch = Math.floor(this.slotAt(mined.time, now) / now.spec.slotsPerEpoch);
    const r = judge({
      action: q.action,
      amountGwei: q.amountGwei,
      mine: partials.filter((p) => p.index === fresh.index),
      before: q.before,
      seen: q.seen === null ? null : parsePartialKey(q.seen),
      asked: q.action === "withdraw" ? asked.map((a) => BigInt(`0x${a.data.slice(98)}`)) : [],
      place,
      compounding: fresh.type === "compounding",
      leaving: fresh.exitEpoch !== null || fresh.slashed,
      epoch: now.epoch,
      earliestPayout: minedEpoch + 1 + now.spec.maxSeedLookahead + now.spec.withdrawabilityDelay,
      handedOver: handedOver && caughtUp,
    });
    // The page reads the list again when a request moves on: not the one from before.
    if (r.stage === "accepted" || r.stage === "paid") this.forgetViews();
    return say(r.stage, r.entry && { entry: { epoch: r.entry.epoch, amountGwei: String(r.entry.amountGwei), time: epochTime(r.entry.epoch, now.genesisTime, now.spec) } });
  }

  private slotAt(time: number, net: Network): number {
    return Math.floor((time - net.genesisTime) / net.spec.secondsPerSlot);
  }
}

export interface FollowQuery {
  hash: string;
  action: Action;
  pubkey: string;
  amountGwei: bigint | null;
  before: string[];
  seen: string | null;
  /** The first block the request can be in. */
  fromBlock: number;
  /** The transaction's number in the wallet, once the node has seen it. */
  nonce: number | null;
}

function factsOf(r: BeaconValidator, mine: PendingPartial[], addressKind: ValidatorFacts["addressKind"]): ValidatorFacts {
  return {
    status: r.status,
    balanceGwei: r.balanceGwei,
    effectiveGwei: r.effectiveGwei,
    type: r.type,
    activationEpoch: r.activationEpoch,
    exitEpoch: r.exitEpoch,
    slashed: r.slashed,
    pendingWithdrawalGwei: mine.reduce((sum, p) => sum + p.amountGwei, 0n),
    addressKind,
  };
}

function unknownView(pubkey: string, index: string | null, keyIn: string[]): ValidatorView {
  const reason: Verdict = { ok: false, reason: "unknown-validator" };
  return {
    pubkey,
    index,
    keyIn,
    status: null,
    type: null,
    address: null,
    addressKind: "unknown",
    balanceGwei: "0",
    effectiveGwei: "0",
    availableGwei: "0",
    pendingDepositGwei: "0",
    pendingWithdrawals: [],
    merging: false,
    withdraw: reason,
    compound: reason,
  };
}
