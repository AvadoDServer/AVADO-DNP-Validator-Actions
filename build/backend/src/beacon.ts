/** The standard beacon-node API (ethereum/beacon-APIs), only what this app reads. Works the same on Teku, Nimbus, Lighthouse and Prysm. */
import { fetchJson, NodeError, streamObjects, type FetchLike } from "./fetch-json";
import { FAR_FUTURE_EPOCH, parseCredentials, type CredentialType, type Spec } from "./rules";

export interface SyncState {
  headSlot: number;
  syncDistance: number;
  syncing: boolean;
  /** The beacon node has no working execution client. */
  elOffline: boolean;
  /** The head is not checked by the execution client yet. */
  optimistic: boolean;
}

export interface BeaconValidator {
  index: string;
  pubkey: string;
  status: string;
  balanceGwei: bigint;
  effectiveGwei: bigint;
  type: CredentialType;
  address: string | null;
  slashed: boolean;
  activationEpoch: number | null;
  exitEpoch: number | null;
}

export interface PendingPartial {
  index: string;
  amountGwei: bigint;
  /** The epoch from which it is paid out. */
  epoch: number;
}

/** An epoch as a number, or null for "never" (FAR_FUTURE_EPOCH). */
function epochOf(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new NodeError("a validator record has no epoch");
  return value === FAR_FUTURE_EPOCH ? null : Number(value);
}

function gwei(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new NodeError("an amount is not a number");
  return BigInt(value);
}

function parseValidator(raw: unknown): BeaconValidator {
  const r = raw as { index?: unknown; balance?: unknown; status?: unknown; validator?: Record<string, unknown> };
  const v = r?.validator;
  if (typeof r?.index !== "string" || typeof r.status !== "string" || typeof v?.pubkey !== "string" || typeof v.withdrawal_credentials !== "string") {
    throw new NodeError("a validator record is not complete");
  }
  const { type, address } = parseCredentials(v.withdrawal_credentials);
  return {
    index: r.index,
    pubkey: v.pubkey.toLowerCase(),
    status: r.status,
    balanceGwei: gwei(r.balance),
    effectiveGwei: gwei(v.effective_balance),
    type,
    address,
    slashed: v.slashed === true,
    activationEpoch: epochOf(v.activation_epoch),
    exitEpoch: epochOf(v.exit_epoch),
  };
}

export class Beacon {
  constructor(
    readonly url: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async get(path: string, timeoutMs?: number): Promise<unknown> {
    const { status, data } = await fetchJson(`${this.url}${path}`, { timeoutMs, fetch: this.fetchImpl });
    if (status !== 200) throw new NodeError(`${path.split("?")[0]}: HTTP ${status}`, status);
    const d = (data as { data?: unknown } | undefined)?.data;
    if (d === undefined) throw new NodeError(`${path.split("?")[0]}: no data`, status);
    return d;
  }

  async syncing(): Promise<SyncState> {
    const d = (await this.get("/eth/v1/node/syncing", 5_000)) as Record<string, unknown>;
    return {
      headSlot: Number(d.head_slot),
      syncDistance: Number(d.sync_distance),
      syncing: d.is_syncing !== false,
      elOffline: d.el_offline === true,
      optimistic: d.is_optimistic === true,
    };
  }

  async genesisTime(): Promise<number> {
    const d = (await this.get("/eth/v1/beacon/genesis")) as { genesis_time?: unknown };
    const t = Number(d.genesis_time);
    if (!Number.isInteger(t) || t <= 0) throw new NodeError("genesis: no time");
    return t;
  }

  async spec(): Promise<Spec & { depositChainId: number }> {
    const d = (await this.get("/eth/v1/config/spec")) as Record<string, unknown>;
    const n = (key: string): number => {
      const v = Number(d[key]);
      if (!Number.isSafeInteger(v) || v < 0 || d[key] === undefined) throw new NodeError(`spec: no ${key}`);
      return v;
    };
    // Fulu and later networks may state the slot in milliseconds only.
    const secondsPerSlot = d.SECONDS_PER_SLOT !== undefined ? n("SECONDS_PER_SLOT") : n("SLOT_DURATION_MS") / 1000;
    return {
      depositChainId: n("DEPOSIT_CHAIN_ID"),
      secondsPerSlot,
      slotsPerEpoch: n("SLOTS_PER_EPOCH"),
      minActivationGwei: gwei(d.MIN_ACTIVATION_BALANCE),
      maxCompoundingGwei: gwei(d.MAX_EFFECTIVE_BALANCE_ELECTRA),
      shardCommitteePeriod: n("SHARD_COMMITTEE_PERIOD"),
      withdrawabilityDelay: n("MIN_VALIDATOR_WITHDRAWABILITY_DELAY"),
      maxSeedLookahead: n("MAX_SEED_LOOKAHEAD"),
      exitChurnGwei: gwei(d.MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT),
      pendingPartialsLimit: n("PENDING_PARTIAL_WITHDRAWALS_LIMIT"),
      gloasEpoch: d.GLOAS_FORK_EPOCH === undefined ? null : epochOf(d.GLOAS_FORK_EPOCH),
    };
  }

  /**
   * The records of the given pubkeys or indices. Ids the chain does not know are simply missing from
   * the answer. `slot`, here and below: the block all reads of one answer are about, so that a
   * balance and the queues always belong together.
   */
  async validators(slot: number, ids: string[]): Promise<BeaconValidator[]> {
    const out: BeaconValidator[] = [];
    // 20 pubkeys make an address of about 2 KB, which every client takes.
    for (let i = 0; i < ids.length; i += 20) {
      const part = ids.slice(i, i + 20);
      const raw = await this.get(`/eth/v1/beacon/states/${slot}/validators?id=${part.join(",")}`, 20_000);
      if (!Array.isArray(raw)) throw new NodeError("validators: not a list");
      const wanted = new Set(part.map((x) => x.toLowerCase()));
      for (const r of raw) {
        const v = parseValidator(r);
        // Only what was asked for: a node that ignored the filter must not show other people's validators.
        if (wanted.has(v.pubkey) || wanted.has(v.index)) out.push(v);
      }
    }
    return out;
  }

  private async stream(path: string, onItem: (o: Record<string, unknown>) => void): Promise<void> {
    try {
      await streamObjects(`${this.url}${path}`, onItem, { fetch: this.fetchImpl });
    } catch (e) {
      throw new NodeError(`${path.split("?")[0]}: ${e instanceof Error ? e.message : String(e)}`, e instanceof NodeError ? e.status : undefined);
    }
  }

  /**
   * The last epoch at which a validator now in the exit queue leaves, or null when nobody waits.
   * `merging`: validators that go into another one. They wait in a queue of their own.
   */
  async exitQueueEnd(slot: number, merging: ReadonlySet<string>): Promise<number | null> {
    let last: number | null = null;
    await this.stream(`/eth/v1/beacon/states/${slot}/validators?status=active_exiting`, (r) => {
      const e = epochOf((r.validator as Record<string, unknown> | undefined)?.exit_epoch);
      if (typeof r.index !== "string") throw new NodeError("a validator record is not complete");
      if (e !== null && !merging.has(r.index) && (last === null || e > last)) last = e;
    });
    return last;
  }

  async pendingPartials(slot: number): Promise<PendingPartial[]> {
    const out: PendingPartial[] = [];
    await this.stream(`/eth/v1/beacon/states/${slot}/pending_partial_withdrawals`, (p) => {
      out.push({ index: String(gwei(p.validator_index)), amountGwei: gwei(p.amount), epoch: Number(gwei(p.withdrawable_epoch)) });
    });
    return out;
  }

  /** Gwei waiting in the deposit queue, for the given pubkeys. */
  async pendingDeposits(slot: number, pubkeys: ReadonlySet<string>): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    await this.stream(`/eth/v1/beacon/states/${slot}/pending_deposits`, (d) => {
      if (typeof d.pubkey !== "string") throw new NodeError("a deposit has no public key");
      const key = d.pubkey.toLowerCase();
      if (pubkeys.has(key)) out.set(key, (out.get(key) ?? 0n) + gwei(d.amount));
    });
    return out;
  }

  /** Validators that are being merged into another one, or receive one. */
  async pendingConsolidations(slot: number): Promise<Array<{ source: string; target: string }>> {
    const out: Array<{ source: string; target: string }> = [];
    await this.stream(`/eth/v1/beacon/states/${slot}/pending_consolidations`, (c) => {
      out.push({ source: String(gwei(c.source_index)), target: String(gwei(c.target_index)) });
    });
    return out;
  }
}
