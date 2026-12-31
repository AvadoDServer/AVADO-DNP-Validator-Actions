/** The box's execution client over JSON-RPC, read only: nothing here can send a transaction. */
import { fetchJson, NodeError, type FetchLike } from "./fetch-json";

export interface Receipt {
  blockNumber: number;
  blockHash: string;
  /** false: it was mined, but failed (nothing was asked for, only gas was paid). */
  ok: boolean;
  /** What contracts reported in it: address and data, lower case. */
  logs: Array<{ address: string; data: string }>;
}

/** A request as the contract logged it: who asked, and exactly the calldata. */
export interface LoggedRequest {
  block: number;
  position: number;
  hash: string;
  source: string;
  data: string;
}

export interface CallTx {
  from?: string;
  to: string;
  data?: string;
  /** wei */
  value?: bigint;
}

/** The node says the call would fail (as opposed to: the node did not answer). */
export class RevertError extends NodeError {}

const hex = (v: bigint) => `0x${v.toString(16)}`;

function big(value: unknown, what: string): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) throw new NodeError(`${what}: not a number`);
  return BigInt(value);
}

export class Execution {
  private id = 0;
  constructor(
    readonly url: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async call(method: string, params: unknown[], timeoutMs = 10_000): Promise<unknown> {
    const { status, data } = await fetchJson(this.url, { body: { jsonrpc: "2.0", id: ++this.id, method, params }, timeoutMs, fetch: this.fetchImpl });
    const r = data as { result?: unknown; error?: { code?: number; message?: string } } | undefined;
    if (r?.error) {
      const text = `${method}: ${String(r.error.message ?? "error").slice(0, 200)}`;
      // 3 = execution reverted; Nethermind and older Geth answer -32000 / -32015 with the word in the text
      if (r.error.code === 3 || r.error.code === -32015 || /revert|insufficient funds|always failing/i.test(text)) throw new RevertError(text);
      throw new NodeError(text);
    }
    if (status !== 200 || r?.result === undefined) throw new NodeError(`${method}: HTTP ${status}, no result`, status);
    return r.result;
  }

  async chainId(): Promise<number> {
    return Number(big(await this.call("eth_chainId", [], 5_000), "eth_chainId"));
  }

  async syncing(): Promise<boolean> {
    return (await this.call("eth_syncing", [], 5_000)) !== false;
  }

  async blockNumber(): Promise<number> {
    return Number(big(await this.call("eth_blockNumber", []), "eth_blockNumber"));
  }

  /** Unix time (seconds) and hash of a block. */
  async block(number: number | "latest"): Promise<{ number: number; time: number; hash: string; baseFee: bigint } | null> {
    const b = (await this.call("eth_getBlockByNumber", [number === "latest" ? "latest" : hex(BigInt(number)), false])) as Record<string, unknown> | null;
    if (!b) return null;
    return {
      number: Number(big(b.number, "block")),
      time: Number(big(b.timestamp, "block time")),
      hash: String(b.hash).toLowerCase(),
      baseFee: b.baseFeePerGas === undefined ? 0n : big(b.baseFeePerGas, "base fee"),
    };
  }

  async balance(address: string): Promise<bigint> {
    return big(await this.call("eth_getBalance", [address, "latest"]), "eth_getBalance");
  }

  /**
   * "contract" when the address has code of its own (a Safe, a Rocket Pool minipool, Lido's vault).
   * An ordinary wallet that uses EIP-7702 has the 23-byte code 0xef0100 + address: it still signs
   * for itself, so it stays a wallet.
   */
  async addressKind(address: string): Promise<"wallet" | "contract"> {
    const code = String(await this.call("eth_getCode", [address, "latest"])).toLowerCase();
    return code === "0x" || /^0xef0100[0-9a-f]{40}$/.test(code) ? "wallet" : "contract";
  }

  /** What a request costs now, asked from the contract itself: a call without data returns its fee in wei. */
  async requestFee(contract: string): Promise<bigint> {
    const r = await this.call("eth_call", [{ to: contract }, "latest"]);
    if (typeof r !== "string" || !/^0x[0-9a-f]{64}$/i.test(r)) throw new NodeError("the network's request contract gave no fee");
    return BigInt(r);
  }

  /** The contract's own counter behind the fee (storage slot 0). */
  async requestExcess(contract: string): Promise<bigint> {
    return big(await this.call("eth_getStorageAt", [contract, "0x0", "latest"]), "eth_getStorageAt");
  }

  /** How many requests the contract still has to hand to the beacon chain at the end of this block (its queue's tail - head). */
  async requestQueueLength(contract: string, block: number): Promise<number> {
    const [head, tail] = await Promise.all(["0x2", "0x3"].map((slot) => this.call("eth_getStorageAt", [contract, slot, hex(BigInt(block))])));
    return Number(big(tail, "queue tail") - big(head, "queue head"));
  }

  async estimateGas(tx: CallTx): Promise<bigint> {
    return big(await this.call("eth_estimateGas", [{ from: tx.from, to: tx.to, data: tx.data, value: tx.value === undefined ? undefined : hex(tx.value) }]), "eth_estimateGas");
  }

  async priorityFee(): Promise<bigint> {
    return big(await this.call("eth_maxPriorityFeePerGas", []), "eth_maxPriorityFeePerGas");
  }

  async receipt(hash: string): Promise<Receipt | null> {
    const r = (await this.call("eth_getTransactionReceipt", [hash])) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      blockNumber: Number(big(r.blockNumber, "receipt block")),
      blockHash: String(r.blockHash).toLowerCase(),
      ok: r.status === "0x1",
      logs: (Array.isArray(r.logs) ? r.logs : []).map((l: { address?: unknown; data?: unknown }) => ({ address: String(l?.address).toLowerCase(), data: String(l?.data).toLowerCase() })),
    };
  }

  /** The transaction, in a block or waiting for one; null when the node does not know it. */
  async transaction(hash: string): Promise<{ from: string; nonce: number } | null> {
    const t = (await this.call("eth_getTransactionByHash", [hash])) as Record<string, unknown> | null;
    return t && { from: String(t.from).toLowerCase(), nonce: Number(big(t.nonce, "nonce")) };
  }

  /** How many transactions of this address are in blocks that can no longer change. */
  async finalNonce(address: string): Promise<number> {
    return Number(big(await this.call("eth_getTransactionCount", [address, "finalized"]), "eth_getTransactionCount"));
  }

  /** The last block that can no longer change. */
  async finalBlock(): Promise<number> {
    const b = (await this.call("eth_getBlockByNumber", ["finalized", false])) as Record<string, unknown> | null;
    if (!b) throw new NodeError("no final block yet");
    return Number(big(b.number, "block"));
  }

  /** Every request the contract took from this block on, oldest first. */
  async requests(contract: string, fromBlock: number): Promise<LoggedRequest[]> {
    const logs = await this.call("eth_getLogs", [{ address: contract, fromBlock: hex(BigInt(Math.max(0, fromBlock))), toBlock: "latest" }], 20_000);
    if (!Array.isArray(logs)) throw new NodeError("eth_getLogs: not a list");
    return logs
      .filter((l) => l?.removed !== true)
      .map((l) => {
        const data = String(l.data).toLowerCase();
        return {
          block: Number(big(l.blockNumber, "log block")),
          position: Number(big(l.logIndex, "log index")),
          hash: String(l.transactionHash).toLowerCase(),
          source: data.slice(0, 42),
          data: `0x${data.slice(42)}`,
        };
      })
      .sort((a, b) => a.block - b.block || a.position - b.position);
  }
}
