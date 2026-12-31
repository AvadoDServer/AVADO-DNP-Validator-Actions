import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import { createLogger } from "../src/log";
import { Nodes } from "../src/nodes";
import { FAR_FUTURE_EPOCH, WITHDRAWAL_CONTRACT } from "../src/rules";
import { Service } from "../src/service";

export const ETH = 10n ** 9n;
export const key = (n: number): string => `0x${n.toString(16).padStart(96, "a")}`;
export const ADDRESS = "0x1111111111111111111111111111111111111111";
export const CONTRACT_ADDRESS = "0x2222222222222222222222222222222222222222";
export const HASH = `0x${"ab".repeat(32)}`;

export interface FakeValidator {
  index: number;
  pubkey: string;
  prefix: "00" | "01" | "02";
  address: string;
  balance: bigint;
  effective: bigint;
  status: string;
  activation: string;
  exit: string;
  slashed: boolean;
}

export const validator = (index: number, over: Partial<FakeValidator> = {}): FakeValidator => ({
  index,
  pubkey: key(index),
  prefix: "02",
  address: ADDRESS,
  balance: 40n * ETH,
  effective: 40n * ETH,
  status: "active_ongoing",
  activation: "100",
  exit: FAR_FUTURE_EPOCH,
  slashed: false,
  ...over,
});

/** A box with one beacon node, one execution node and one client with keys, all of it in this object. */
export class FakeBox {
  headSlot = 320_000; // epoch 10000
  syncing = false;
  elOffline = false;
  chainId = 1;
  genesisTime = 1_606_824_023;
  gloasEpoch = FAR_FUTURE_EPOCH;
  validators: FakeValidator[] = [];
  keys: string[] = [];
  partials: Array<{ index: number; amount: bigint; epoch: number }> = [];
  deposits: Array<{ pubkey: string; amount: bigint }> = [];
  merges: Array<[number, number]> = [];
  exits: number[] = [];
  brokenPaths = new Set<string>();
  code: Record<string, string> = {};
  excess = 0n;
  fee: bigint | null = null;
  balance = 10n ** 18n;
  gas: bigint | "revert" = 100_000n;
  receipts: Record<string, { block: number; ok: boolean; logs: Array<{ address: string; data: string }>; position?: number }> = {};
  /** Transactions the node knows, in a block or not: their number in the wallet. */
  nonces: Record<string, number> = {};
  mempool = new Set<string>();
  /** The first block that can still change, and the number of the wallet's final transactions. */
  final = 0;
  finalNonce = 0;
  block = 1000;
  queue = { head: 0n, tail: 0n };
  calls: string[] = [];
  onCall: ((path: string) => void) | null = null;
  rpc: Array<{ method: string; params: any[] }> = [];

  slotTime = (slot: number) => this.genesisTime + slot * 12;

  beacon(url: URL): { status: number; body: unknown } {
    const p = url.pathname;
    if ([...this.brokenPaths].some((b) => p.endsWith(b))) return { status: 500, body: { message: "broken" } };
    const data = (d: unknown) => ({ status: 200, body: { execution_optimistic: false, finalized: false, data: d } });
    if (p === "/eth/v1/node/syncing") return data({ head_slot: String(this.headSlot), sync_distance: this.syncing ? "5000" : "0", is_syncing: this.syncing, is_optimistic: false, el_offline: this.elOffline });
    if (p === "/eth/v1/beacon/genesis") return data({ genesis_time: String(this.genesisTime) });
    if (p === "/eth/v1/config/spec")
      return data({
        DEPOSIT_CHAIN_ID: String(this.chainId),
        SECONDS_PER_SLOT: "12",
        SLOTS_PER_EPOCH: "32",
        MIN_ACTIVATION_BALANCE: "32000000000",
        MAX_EFFECTIVE_BALANCE_ELECTRA: "2048000000000",
        SHARD_COMMITTEE_PERIOD: "256",
        MIN_VALIDATOR_WITHDRAWABILITY_DELAY: "256",
        MAX_SEED_LOOKAHEAD: "4",
        PENDING_PARTIAL_WITHDRAWALS_LIMIT: "134217728",
        MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT: "256000000000",
        GLOAS_FORK_EPOCH: this.gloasEpoch,
      });
    if (p.startsWith("/eth/v1/beacon/states/") && !p.startsWith(`/eth/v1/beacon/states/${this.headSlot}/`)) return { status: 404, body: { message: "not that state" } };
    if (p.endsWith("/validators")) {
      if (url.searchParams.get("status") === "active_exiting") return data(this.exits.map((e, i) => this.record(validator(900 + i, { status: "active_exiting", exit: String(e) }))));
      const ids = new Set((url.searchParams.get("id") ?? "").split(","));
      return data(this.validators.filter((v) => ids.has(v.pubkey) || ids.has(String(v.index))).map((v) => this.record(v)));
    }
    if (p.endsWith("/pending_partial_withdrawals")) return data(this.partials.map((x) => ({ validator_index: String(x.index), amount: String(x.amount), withdrawable_epoch: String(x.epoch) })));
    if (p.endsWith("/pending_deposits")) return data(this.deposits.map((x) => ({ pubkey: x.pubkey, withdrawal_credentials: `0x02${"0".repeat(62)}`, amount: String(x.amount), signature: `0xc0${"0".repeat(190)}`, slot: "0" })));
    if (p.endsWith("/pending_consolidations")) return data(this.merges.map(([s, t]) => ({ source_index: String(s), target_index: String(t) })));
    return { status: 404, body: { message: "not found" } };
  }

  private record(v: FakeValidator) {
    return {
      index: String(v.index),
      balance: String(v.balance),
      status: v.status,
      validator: {
        pubkey: v.pubkey,
        withdrawal_credentials: `0x${v.prefix}${"0".repeat(22)}${v.address.slice(2)}`,
        effective_balance: String(v.effective),
        slashed: v.slashed,
        activation_eligibility_epoch: v.activation,
        activation_epoch: v.activation,
        exit_epoch: v.exit,
        withdrawable_epoch: v.exit,
      },
    };
  }

  execution(method: string, params: any[]): unknown {
    this.rpc.push({ method, params });
    const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
    switch (method) {
      case "eth_chainId": return hex(this.chainId);
      case "eth_syncing": return false;
      case "eth_blockNumber": return hex(this.block);
      case "eth_getBlockByNumber": {
        const n = params[0] === "latest" ? this.block : params[0] === "finalized" ? this.final : Number(params[0]);
        return { number: hex(n), hash: HASH, timestamp: hex(this.slotTime(this.headSlot - (this.block - n))), baseFeePerGas: hex(10n ** 9n) };
      }
      case "eth_getBalance": return hex(this.balance);
      case "eth_getCode": return this.code[params[0]] ?? "0x";
      case "eth_call": return `0x${(this.fee ?? 1n).toString(16).padStart(64, "0")}`;
      case "eth_getStorageAt": return `0x${(params[1] === "0x0" ? this.excess : params[1] === "0x2" ? this.queue.head : this.queue.tail).toString(16).padStart(64, "0")}`;
      case "eth_estimateGas":
        if (this.gas === "revert") throw Object.assign(new Error("execution reverted"), { code: 3 });
        return hex(this.gas);
      case "eth_maxPriorityFeePerGas": return hex(10n ** 8n);
      case "eth_getTransactionReceipt": {
        const r = this.receipts[params[0]];
        return r ? { blockNumber: hex(r.block), blockHash: HASH, status: r.ok ? "0x1" : "0x0", from: ADDRESS, to: WITHDRAWAL_CONTRACT, logs: r.logs } : null;
      }
      case "eth_getTransactionByHash": return this.receipts[params[0]] || this.mempool.has(params[0]) ? { from: ADDRESS, nonce: hex(this.nonces[params[0]] ?? 5) } : null;
      case "eth_getTransactionCount": return hex(this.finalNonce);
      case "eth_getLogs":
        return Object.entries(this.receipts)
          .filter(([, r]) => r.ok && r.block >= Number(params[0].fromBlock))
          .flatMap(([hash, r]) => r.logs.filter((l) => l.address === params[0].address).map((l) => ({ ...l, blockNumber: hex(r.block), logIndex: hex(r.position ?? 0), transactionHash: hash, removed: false })));
      default: throw Object.assign(new Error(`method ${method} not found`), { code: -32601 });
    }
  }
}

export interface Harness {
  box: FakeBox;
  config: Config;
  root: string;
  logs: string[];
  base: string;
  request(method: string, p: string, opts?: { headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>;
  get(p: string): Promise<{ status: number; json: any }>;
  close(): Promise<void>;
}

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

export async function startHarness(box = new FakeBox()): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), "va-backend-"));
  const uiDir = path.join(root, "ui");
  await mkdir(path.join(uiDir, "assets"), { recursive: true });
  await writeFile(path.join(uiDir, "index.html"), "<!doctype html><title>VA</title>");
  await writeFile(path.join(uiDir, "assets", "app-123.js"), "console.log(1)");
  await writeFile(path.join(uiDir, "favicon.svg"), "<svg/>");

  const node = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      box.calls.push(`${req.method} ${url.pathname}${url.search}`);
      box.onCall?.(url.pathname);
      const reply = (status: number, b: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(b));
      };
      if (url.pathname === "/rpc") {
        const { id, method, params } = JSON.parse(body);
        try {
          return reply(200, { jsonrpc: "2.0", id, result: box.execution(method, params) });
        } catch (e) {
          return reply(200, { jsonrpc: "2.0", id, error: { code: (e as { code?: number }).code ?? -32000, message: (e as Error).message } });
        }
      }
      if (url.pathname === "/km/eth/v1/keystores") return reply(200, { data: box.keys.map((k) => ({ validating_pubkey: k, readonly: false })) });
      if (url.pathname === "/km/eth/v1/remotekeys") return reply(404, { message: "no" });
      const r = box.beacon(url);
      reply(r.status, r.body);
    });
  });
  const nodePort = await listen(node);
  const config = loadConfig({
    UI_DIR: uiDir,
    HTTPS_PORT: "0",
    PACKAGE_VERSION: "0.1.0",
    BEACON_URL: `http://127.0.0.1:${nodePort}`,
    EXECUTION_URL: `http://127.0.0.1:${nodePort}/rpc`,
    KEYMANAGER_URL: `http://127.0.0.1:${nodePort}/km`,
  });
  const logs: string[] = [];
  const logger = createLogger((_l, line) => logs.push(line));
  const app = http.createServer(createApp(config, logger, new Service(config, logger, new Nodes(config, logger))));
  const port = await listen(app);

  const request: Harness["request"] = (method, p, opts = {}) =>
    new Promise((resolve, reject) => {
      // path is sent as it is (fetch would normalise ../)
      const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: opts.headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      req.end(opts.body);
    });
  return {
    box,
    config,
    root,
    logs,
    base: `http://127.0.0.1:${port}`,
    request,
    get: (p) => request("GET", p, { headers: { "X-Avado-Request": "1" } }),
    async close() {
      app.closeAllConnections();
      node.closeAllConnections();
      await Promise.all([new Promise((r) => app.close(r)), new Promise((r) => node.close(r))]);
      await rm(root, { recursive: true, force: true });
    },
  };
}
