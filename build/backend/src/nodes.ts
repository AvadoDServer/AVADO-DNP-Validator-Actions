/**
 * Which Ethereum clients are on this box, and which of them to ask.
 *
 * The packages and their addresses are the ones the Rocket Pool package uses (build/scripts/lib.sh
 * and src/reconcile/clients.ts there). Mainnet only.
 */
import { Beacon, type SyncState } from "./beacon";
import type { Config } from "./config";
import { Execution } from "./execution";
import { fetchJson, NodeError, type FetchLike } from "./fetch-json";
import { errorMessage, type Logger } from "./log";
import { normalizePubkey } from "./rules";
import { WampClient, WampError, type WampCaller } from "./wamp";

export interface ConsensusPackage {
  name: string;
  packageName: string;
  beaconUrl: string;
  /** The package with the validator keys (Prysm keeps them in a second package). */
  keysPackageName: string;
  /** Its keymanager API; the package adds the password itself. Only read from here. */
  keymanagerUrl: string;
}

export interface ExecutionPackage {
  name: string;
  packageName: string;
  url: string;
}

const PKG = "avado.dnp.dappnode.eth";

export const CONSENSUS: readonly ConsensusPackage[] = [
  { name: "Teku", packageName: `teku.${PKG}`, beaconUrl: "http://teku.my.ava.do:5051", keysPackageName: `teku.${PKG}`, keymanagerUrl: "http://teku.my.ava.do:9999/keymanager" },
  { name: "Nimbus", packageName: `nimbus.${PKG}`, beaconUrl: "http://nimbus.my.ava.do:5052", keysPackageName: `nimbus.${PKG}`, keymanagerUrl: "http://nimbus.my.ava.do:9999/keymanager" },
  { name: "Lighthouse", packageName: `lighthouse.${PKG}`, beaconUrl: "http://lighthouse.my.ava.do:5052", keysPackageName: `lighthouse.${PKG}`, keymanagerUrl: "http://lighthouse.my.ava.do:9999/keymanager" },
  { name: "Prysm", packageName: `prysm-beacon-chain-mainnet.${PKG}`, beaconUrl: "http://prysm-beacon-chain-mainnet.my.ava.do:3500", keysPackageName: `eth2validator.${PKG}`, keymanagerUrl: "http://eth2validator.my.ava.do:9999/keymanager" },
];

export const EXECUTION: readonly ExecutionPackage[] = [
  { name: "Geth", packageName: "ethchain-geth.public.dappnode.eth", url: "http://ethchain-geth.my.ava.do:8545" },
  { name: "Nethermind", packageName: "avado-dnp-nethermind.public.dappnode.eth", url: "http://avado-dnp-nethermind.my.ava.do:8545" },
  { name: "Reth", packageName: `reth-mainnet.${PKG}`, url: "http://reth-mainnet.my.ava.do:8545" },
];

export interface InstalledPackage {
  name: string;
  running: boolean;
}

/** DAPPMANAGER listPackages: a JSON string holding {success, message, result}. Throws on any failure. */
export async function listInstalledPackages(wamp: WampCaller): Promise<InstalledPackage[]> {
  const raw = await wamp.call("listPackages.dappmanager.dnp.dappnode.eth", undefined, undefined, 20_000);
  let env: unknown = raw;
  if (typeof raw === "string") {
    try {
      env = JSON.parse(raw);
    } catch {
      throw new WampError("listPackages: the reply is not JSON", "rejected");
    }
  }
  const { success, result } = (env ?? {}) as { success?: unknown; result?: unknown };
  if (success !== true || !Array.isArray(result)) throw new WampError("listPackages failed", "rejected");
  const byName = new Map<string, InstalledPackage>();
  for (const p of result as Array<{ name?: unknown; running?: unknown }>) {
    if (typeof p?.name !== "string") continue;
    byName.set(p.name, { name: p.name, running: (byName.get(p.name)?.running ?? false) || p.running === true });
  }
  return [...byName.values()];
}

export type NodeState = "ready" | "syncing" | "offline" | "missing" | "wrong-chain";

export interface BeaconChoice {
  name: string | null;
  state: NodeState;
  beacon: Beacon | null;
  sync: SyncState | null;
}

export interface ExecutionChoice {
  name: string | null;
  state: NodeState;
  execution: Execution | null;
}

export interface KeySource {
  name: string;
  /** "stopped": the package is installed but does not run. "error": it runs but does not answer. */
  state: "ok" | "stopped" | "error";
  pubkeys: string[];
}

const RANK: Record<NodeState, number> = { ready: 0, syncing: 1, "wrong-chain": 2, offline: 3, missing: 4 };

/** Up to this many slots behind still counts as in sync (about 1.5 minutes). */
const MAX_LAG_SLOTS = 8;

/** Remembers a value for a while; concurrent callers share one read. A failure is not remembered. */
export function cached<T>(ms: number, read: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  let at = 0;
  let value: Promise<T> | null = null;
  return () => {
    if (value && now() - at < ms) return value;
    at = now();
    const p = read();
    value = p;
    p.catch(() => {
      if (value === p) value = null;
    });
    return p;
  };
}

export class Nodes {
  private readonly installed: () => Promise<InstalledPackage[] | null>;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly fetchImpl?: FetchLike,
    makeWamp: () => WampCaller = () => new WampClient({ url: config.wampUrl, realm: "dappnode_admin" }),
    private readonly optimisticRetryMs = 1_500,
  ) {
    const read = cached(30_000, async () => {
      const wamp = makeWamp();
      try {
        return await listInstalledPackages(wamp);
      } finally {
        wamp.close();
      }
    });
    // Without the list every known address is tried: a package that is not there does not answer.
    this.installed = () =>
      read().catch((e: unknown) => {
        this.logger.warn(`the list of installed apps could not be read: ${errorMessage(e)}`);
        return null;
      });
  }

  private async present<T>(all: readonly T[], packageOf: (t: T) => string): Promise<Array<{ item: T; running: boolean }>> {
    const list = await this.installed();
    if (!list) return all.map((item) => ({ item, running: true }));
    return all.flatMap((item) => {
      const p = list.find((x) => x.name === packageOf(item));
      return p ? [{ item, running: p.running }] : [];
    });
  }

  /** The best beacon node on the box: one that is in sync, else one that answers. */
  async beacon(): Promise<BeaconChoice> {
    const list = this.config.fixed
      ? [{ item: { name: "Test node", beaconUrl: this.config.fixed.beaconUrl }, running: true }]
      : await this.present(CONSENSUS, (c) => c.packageName);
    const choices = await Promise.all(
      list.map(async ({ item, running }): Promise<BeaconChoice> => {
        if (!running) return { name: item.name, state: "offline", beacon: null, sync: null };
        const beacon = new Beacon(item.beaconUrl, this.fetchImpl);
        try {
          let sync = await beacon.syncing();
          // A client in sync says "optimistic" for a moment while the execution client checks a new
          // block. Only when it says so twice is it really behind.
          if (sync.optimistic && !sync.syncing && !sync.elOffline) {
            await new Promise((r) => setTimeout(r, this.optimisticRetryMs));
            sync = await beacon.syncing();
          }
          const ready = !sync.syncing && !sync.elOffline && !sync.optimistic && sync.syncDistance <= MAX_LAG_SLOTS;
          return { name: item.name, state: ready ? "ready" : "syncing", beacon, sync };
        } catch {
          return { name: item.name, state: "offline", beacon: null, sync: null };
        }
      }),
    );
    return pick(choices) ?? { name: null, state: "missing", beacon: null, sync: null };
  }

  /** The best execution client on the box. */
  async execution(): Promise<ExecutionChoice> {
    const list = this.config.fixed
      ? [{ item: { name: "Test node", url: this.config.fixed.executionUrl }, running: true }]
      : await this.present(EXECUTION, (c) => c.packageName);
    const choices = await Promise.all(
      list.map(async ({ item, running }): Promise<ExecutionChoice> => {
        if (!running) return { name: item.name, state: "offline", execution: null };
        const execution = new Execution(item.url, this.fetchImpl);
        try {
          const [chainId, syncing] = await Promise.all([execution.chainId(), execution.syncing()]);
          if (chainId !== this.config.chainId) return { name: item.name, state: "wrong-chain", execution: null };
          return { name: item.name, state: syncing ? "syncing" : "ready", execution };
        } catch {
          return { name: item.name, state: "offline", execution: null };
        }
      }),
    );
    return pick(choices) ?? { name: null, state: "missing", execution: null };
  }

  /** The validator keys of every client on the box. Public keys only; this package never asks for more. */
  async keys(): Promise<KeySource[]> {
    const list = this.config.fixed
      ? this.config.fixed.keymanagerUrl
        ? [{ item: { name: "Test node", keymanagerUrl: this.config.fixed.keymanagerUrl }, running: true }]
        : []
      : await this.present(CONSENSUS, (c) => c.keysPackageName);
    const listed = this.config.fixed !== null || (await this.installed()) !== null;
    const sources = await Promise.all(
      list.map(async ({ item, running }): Promise<KeySource> => {
        if (!running) return { name: item.name, state: "stopped", pubkeys: [] };
        try {
          const [local, remote] = await Promise.all([
            this.pubkeys(`${item.keymanagerUrl}/eth/v1/keystores`),
            // Keys on a remote signer; clients without that feature answer an error.
            this.pubkeys(`${item.keymanagerUrl}/eth/v1/remotekeys`).catch(() => []),
          ]);
          return { name: item.name, state: "ok", pubkeys: [...new Set([...local, ...remote])] };
        } catch {
          return { name: item.name, state: "error", pubkeys: [] };
        }
      }),
    );
    // Not knowing what is installed, a client that does not answer is most likely not there.
    return listed ? sources : sources.filter((s) => s.state === "ok");
  }

  private async pubkeys(url: string): Promise<string[]> {
    const { status, data } = await fetchJson(url, { timeoutMs: 15_000, fetch: this.fetchImpl });
    const list = (data as { data?: unknown } | undefined)?.data;
    if (status !== 200 || !Array.isArray(list)) throw new NodeError(`keymanager: HTTP ${status}`, status);
    return list.flatMap((k: { validating_pubkey?: unknown; pubkey?: unknown }) => normalizePubkey(k?.validating_pubkey ?? k?.pubkey) ?? []);
  }
}

function pick<T extends { state: NodeState }>(choices: T[]): T | undefined {
  return [...choices].sort((a, b) => RANK[a.state] - RANK[b.state])[0];
}
