import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { compoundingData, CONSOLIDATION_CONTRACT, WITHDRAWAL_CONTRACT, withdrawalData } from "../src/rules";
import { ADDRESS, CONTRACT_ADDRESS, ETH, HASH, key, startHarness, validator, type Harness } from "./helpers";

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(() => h.close());

const prepare = (pubkey: string, amountGwei: bigint | string | null, action = "withdraw") =>
  h.get(`/api/prepare?action=${action}&pubkey=${pubkey}${amountGwei === null ? "" : `&amountGwei=${amountGwei}`}`);

test("status: both nodes, the chain and the version", async () => {
  const r = await h.get("/api/status");
  assert.equal(r.status, 200);
  assert.equal(r.json.version, "0.1.0");
  assert.equal(r.json.https, false);
  assert.equal(r.json.beacon.state, "ready");
  assert.equal(r.json.execution.state, "ready");
  h.box.syncing = true;
  assert.equal((await h.get("/api/status")).json.beacon.state, "syncing");
});

test("validators: keys on the box plus added ones, with what can be done", async () => {
  const { box } = h;
  box.validators = [validator(1), validator(2, { prefix: "01", balance: 32_010_000_000n, effective: 32n * ETH }), validator(3, { address: CONTRACT_ADDRESS }), validator(4, { activation: "9999" })];
  box.keys = [key(1), key(2), key(50)];
  box.code[CONTRACT_ADDRESS] = "0x6080";
  box.partials = [{ index: 1, amount: 3n * ETH, epoch: 10_100 }, { index: 77, amount: ETH, epoch: 10_100 }];
  box.deposits = [{ pubkey: key(1), amount: 2n * ETH }, { pubkey: key(9), amount: 5n * ETH }];
  const r = await h.get(`/api/validators?extra=3,${key(4)},12345`);
  assert.equal(r.status, 200, r.json?.error);
  const by = Object.fromEntries(r.json.validators.map((v: any) => [v.index ?? v.pubkey, v]));

  assert.equal(by[1].availableGwei, String(5n * ETH));
  assert.equal(by[1].pendingDepositGwei, String(2n * ETH));
  assert.deepEqual(by[1].pendingWithdrawals.map((p: any) => [p.amountGwei, p.epoch]), [[String(3n * ETH), 10_100]]);
  assert.equal(by[1].pendingWithdrawals[0].time, (1_606_824_023 + 10_100 * 384) * 1000);
  assert.deepEqual(by[1].withdraw, { ok: true });
  assert.deepEqual(by[1].keyIn, ["Test node"]);

  assert.equal(by[2].withdraw.reason, "not-compounding");
  assert.deepEqual(by[2].compound, { ok: true });
  assert.equal(by[3].addressKind, "contract");
  assert.deepEqual(by[3].keyIn, []);
  assert.equal(by[4].withdraw.reason, "too-new");
  assert.equal(by[4].withdraw.epoch, 9999 + 256);
  assert.equal(by[key(50)].withdraw.reason, "unknown-validator");
  assert.equal(by[12345].status, null);
});

test("validators: a queue that cannot be read is an error or 'unknown', never 'empty'", async () => {
  h.box.validators = [validator(1)];
  h.box.keys = [key(1)];
  h.box.brokenPaths.add("/pending_deposits");
  const r = await h.get("/api/validators");
  assert.equal(r.status, 200);
  assert.equal(r.json.validators[0].pendingDepositGwei, null);
  h.box.brokenPaths.add("/pending_partial_withdrawals");
  await h.close();
  const box = h.box;
  h = await startHarness(box);
  assert.equal((await h.get("/api/validators")).status, 502);
});

test("prepare a withdrawal: the exact transaction from the withdrawal address", async () => {
  h.box.validators = [validator(1)];
  h.box.partials = [{ index: 1, amount: ETH, epoch: 10_050 }];
  h.box.exits = [10_300, 10_900, 10_400];
  const r = await prepare(key(1), 1_500_000_001n);
  assert.equal(r.status, 200, r.json?.error);
  assert.deepEqual(r.json.tx, { chainId: 1, from: ADDRESS, to: WITHDRAWAL_CONTRACT, data: withdrawalData(key(1), 1_500_000_001n), value: "357", gas: "200000" });
  assert.deepEqual(r.json.before, [`10050:${ETH}`]);
  assert.equal(r.json.availableGwei, String(7n * ETH));
  assert.equal(r.json.enoughForFee, true);
  // waits behind the last validator in the exit queue, then 256 epochs
  assert.equal(r.json.payout.epoch, 10_900 + 256);
  // the estimate was made for exactly this transaction
  const est = h.box.rpc.find((c) => c.method === "eth_estimateGas")!.params[0];
  assert.deepEqual(est, { from: ADDRESS, to: WITHDRAWAL_CONTRACT, data: r.json.tx.data, value: "0x165" });
});

test("prepare a withdrawal with an empty queue: 5 epochs and the fixed delay", async () => {
  h.box.validators = [validator(1)];
  assert.equal((await prepare(key(1), ETH)).json.payout.epoch, 10_000 + 5 + 256);
});

test("an amount of 0, or anything that is not a whole number of gwei, never gets a transaction", async () => {
  h.box.validators = [validator(1)];
  for (const bad of ["0", "00", "-1", "0.5", "1e9", "", "0x10", "01", " 1", "99999999999999999999", "NaN"]) {
    const r = await prepare(key(1), encodeURIComponent(bad));
    assert.equal(r.status, 400, bad);
    assert.equal(r.json.tx, undefined);
  }
  assert.equal((await prepare(key(1), null)).status, 400);
});

test("more than there is above 32 ETH is refused, exactly at the limit is fine", async () => {
  h.box.validators = [validator(1, { balance: 33_000_000_000n })];
  assert.equal((await prepare(key(1), ETH)).status, 200);
  const r = await prepare(key(1), ETH + 1n);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "too-much");
  assert.equal(r.json.availableGwei, String(ETH));
});

test("prepare refuses what the network would silently ignore", async () => {
  const { box } = h;
  box.code[CONTRACT_ADDRESS] = "0x60806040";
  box.validators = [
    validator(1, { prefix: "01" }),
    validator(2, { status: "active_exiting", exit: "10300" }),
    validator(3, { address: CONTRACT_ADDRESS }),
    validator(4, { prefix: "00" }),
    validator(5, { status: "pending_queued", activation: "18446744073709551615" }),
    validator(6, { balance: 32n * ETH }),
    validator(8, { prefix: "01", address: CONTRACT_ADDRESS }),
  ];
  const code = async (n: number, action?: string) => (await prepare(key(n), action ? null : ETH, action)).json.code;
  assert.equal(await code(1), "not-compounding");
  assert.equal(await code(2), "exiting");
  assert.equal(await code(3), "contract-address");
  assert.equal(await code(4), "old-credentials");
  assert.equal(await code(5), "not-active-yet");
  assert.equal(await code(6), "nothing-to-take");
  assert.equal(await code(7), "unknown-validator");
  assert.equal(await code(6, "compound"), "already-compounding");
  assert.equal(await code(8, "compound"), "contract-address");
});

test("prepare a switch to compounding: the same key twice, to the other contract", async () => {
  h.box.validators = [validator(2, { prefix: "01", balance: 32_010_000_000n })];
  const r = await prepare(key(2), null, "compound");
  assert.equal(r.status, 200, r.json?.error);
  assert.equal(r.json.tx.to, CONSOLIDATION_CONTRACT);
  assert.equal(r.json.tx.data, compoundingData(key(2)));
  assert.equal(r.json.requeuedGwei, "10000000");
  assert.equal(r.json.payout, null);
  assert.equal(r.json.amountGwei, null);
});

test("an ordinary wallet with EIP-7702 code still counts as a wallet", async () => {
  h.box.validators = [validator(1)];
  h.box.code[ADDRESS] = `0xef0100${"3".repeat(40)}`;
  assert.equal((await prepare(key(1), ETH)).status, 200);
  h.box.code[ADDRESS] = `0xef0100${"3".repeat(42)}`;
  assert.equal((await prepare(key(1), ETH)).json.code, "contract-address");
});

test("nodes not ready, or on another chain: no transaction", async () => {
  h.box.validators = [validator(1)];
  h.box.syncing = true;
  assert.equal((await prepare(key(1), ETH)).json.code, "beacon-syncing");
  h.box.syncing = false;
  h.box.elOffline = true;
  assert.equal((await prepare(key(1), ETH)).json.code, "beacon-syncing");
  h.box.elOffline = false;
  h.box.genesisTime += 1;
  assert.equal((await prepare(key(1), ETH)).json.code, "wrong-chain");
  h.box.genesisTime -= 1;
  h.box.chainId = 560048;
  assert.equal((await prepare(key(1), ETH)).json.code, "wrong-chain");
});

test("a busy network: more fee, up to a limit", async () => {
  h.box.validators = [validator(1)];
  h.box.excess = 400n;
  h.box.fee = 16542427319n;
  const r = await prepare(key(1), ETH);
  assert.equal(r.status, 200);
  assert.equal(r.json.tx.value, "5933467376577");
  h.box.excess = 500n;
  h.box.fee = 5933467376577n;
  assert.equal((await prepare(key(1), ETH)).json.tx.value, String(10n ** 14n));
  h.box.fee = 10n ** 14n + 1n;
  assert.equal((await prepare(key(1), ETH)).json.code, "busy");
});

test("a wallet without ETH for the network fee, and a call that would fail", async () => {
  h.box.validators = [validator(1)];
  h.box.balance = 0n;
  h.box.gas = "revert";
  const r = await prepare(key(1), ETH);
  assert.equal(r.status, 200);
  assert.equal(r.json.enoughForFee, false);
  assert.equal(r.json.tx.gas, null);
  h.box.balance = 10n ** 18n;
  assert.equal((await prepare(key(1), ETH)).json.code, "would-fail");
});

const logOf = (n: number, amount: bigint, source = ADDRESS) => [{ address: WITHDRAWAL_CONTRACT, data: `0x${source.slice(2)}${withdrawalData(key(n), amount).slice(2)}` }];
const followUrl = (over: Record<string, string | number> = {}) =>
  `/api/follow?${new URLSearchParams(Object.entries({ hash: HASH, action: "withdraw", pubkey: key(1), amountGwei: String(ETH), fromBlock: 900, ...over }).map(([k, v]) => [k, String(v)]))}`;
const follow = async (over?: Record<string, string | number>) => (await h.get(followUrl(over))).json;
const HASH2 = `0x${"cd".repeat(32)}`;

test("follow a withdrawal: waiting, in a block, accepted, paid", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  assert.equal((await follow()).stage, "not-found");
  box.mempool.add(HASH);
  assert.deepEqual([(await follow()).stage, (await follow()).nonce], ["waiting", 5]);

  box.receipts[HASH] = { block: 999, ok: true, logs: logOf(1, ETH) };
  assert.equal((await follow()).stage, "processing");
  box.partials = [{ index: 1, amount: ETH, epoch: 10_300 }];
  const ok = await follow();
  assert.deepEqual([ok.stage, ok.entry.epoch, ok.final], ["accepted", 10_300, false]);
  box.final = 999;
  assert.equal((await follow()).final, true);
  box.partials = [];
  box.headSlot = 10_301 * 32;
  assert.equal((await follow({ seen: `10300:${ETH}` })).stage, "paid");
  // a validator that is leaving: a queued withdrawal may be dropped without a payout
  box.validators = [validator(1, { status: "active_exiting", exit: "10400" })];
  assert.equal((await follow({ seen: `10300:${ETH}` })).stage, "unknown");
});

test("follow: failed, not this request, and ignored by the network", async () => {
  const { box } = h;
  box.validators = [validator(1), validator(2, { prefix: "01" })];
  box.receipts[HASH] = { block: 900, ok: false, logs: [] };
  assert.deepEqual([(await follow()).stage, (await follow()).final], ["failed", false]);
  // it worked, but the contract logged another amount, another validator, another sender, or nothing
  for (const logs of [logOf(1, 2n * ETH), logOf(3, ETH), logOf(1, ETH, CONTRACT_ADDRESS), []]) {
    box.receipts[HASH] = { block: 900, ok: true, logs };
    assert.equal((await follow()).stage, "different");
  }
  box.receipts[HASH] = { block: 900, ok: true, logs: logOf(1, ETH) };
  box.queue = { head: 5n, tail: 9n };
  assert.equal((await follow()).stage, "processing", "still in the contract's queue");
  box.queue = { head: 0n, tail: 0n };
  assert.equal((await follow()).stage, "ignored");
});

test("follow: two requests of 5 with 8 available get 5 and 3, and each knows its own", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  box.receipts[HASH2] = { block: 950, ok: true, logs: logOf(1, 5n * ETH), position: 1 };
  box.receipts[HASH] = { block: 950, ok: true, logs: logOf(1, 5n * ETH), position: 7 };
  box.partials = [{ index: 1, amount: 5n * ETH, epoch: 10_300 }, { index: 1, amount: 3n * ETH, epoch: 10_300 }];
  assert.equal((await follow({ hash: HASH2, amountGwei: String(5n * ETH) })).entry.amountGwei, String(5n * ETH));
  assert.equal((await follow({ amountGwei: String(5n * ETH) })).entry.amountGwei, String(3n * ETH));
  // only the first one was taken
  box.partials = box.partials.slice(0, 1);
  assert.equal((await follow({ hash: HASH2, amountGwei: String(5n * ETH) })).stage, "accepted");
  assert.equal((await follow({ amountGwei: String(5n * ETH) })).stage, "ignored");
});

test("follow: sped up or cancelled in the wallet", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  box.receipts[HASH2] = { block: 999, ok: true, logs: logOf(1, ETH) };
  box.nonces[HASH2] = 7;
  assert.equal((await follow({ nonce: 6 })).stage, "not-found", "another request of the owner, not a faster copy");
  const r = await follow({ nonce: 7 });
  assert.deepEqual([r.stage, r.hash], ["processing", HASH2]);
  delete box.receipts[HASH2];
  assert.equal((await follow({ nonce: 7 })).stage, "not-found");
  box.finalNonce = 8;
  assert.equal((await follow({ nonce: 7 })).stage, "cancelled");
});

test("follow: looked at again only after the payout: 'unknown', not 'ignored'", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  box.receipts[HASH] = { block: 900, ok: true, logs: logOf(1, ETH) };
  box.block = 900 + 300 * 32;
  assert.equal((await follow()).stage, "unknown");
});

test("a second request within minutes is refused, also from another browser", async () => {
  const { box } = h;
  box.validators = [validator(1), validator(2)];
  box.receipts[HASH] = { block: 997, ok: true, logs: logOf(1, ETH) };
  assert.equal((await prepare(key(1), ETH)).json.code, "just-asked");
  assert.equal((await prepare(key(2), ETH)).status, 200);
  box.block = 1010;
  const r = await prepare(key(1), ETH);
  assert.deepEqual([r.status, r.json.fromBlock], [200, 1011]);
  // Still waiting in the contract, because many people ask at once.
  box.queue = { head: 0n, tail: 20n };
  assert.equal((await prepare(key(1), ETH)).json.code, "just-asked");
});

test("the list is read again once a request is accepted, however long the last one took", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  const list = async () => (await h.get(`/api/validators?extra=${key(1)}`)).json.validators[0].pendingWithdrawals.length;
  assert.equal(await list(), 0);
  box.receipts[HASH] = { block: 990, ok: true, logs: logOf(1, ETH) };
  box.partials = [{ index: 1, amount: ETH, epoch: 10_300 }];
  assert.equal(await list(), 0, "still the remembered one");
  assert.equal((await follow()).stage, "accepted");
  assert.equal(await list(), 1);
});

test("no transaction when nobody can tell whether the address is a wallet", async () => {
  h.box.validators = [validator(1)];
  h.box.code[ADDRESS] = undefined as unknown as string;
  const old = h.box.execution.bind(h.box);
  h.box.execution = (m, p) => {
    if (m === "eth_getCode") throw new Error("busy");
    return old(m, p);
  };
  assert.equal((await prepare(key(1), ETH)).json.code, "no-execution");
});

test("the payout date: merges have a queue of their own, a large amount takes longer", async () => {
  const { box } = h;
  box.validators = [validator(1, { balance: 1000n * ETH, effective: 1000n * ETH })];
  box.exits = [10_050, 16_000]; // validators 900 and 901
  box.merges = [[901, 5]];
  assert.equal((await prepare(key(1), ETH)).json.payout.epoch, 10_050 + 256);
  assert.equal((await prepare(key(1), 600n * ETH)).json.payout.epoch, 10_050 + 2 + 256);
});

test("one answer is about one block, whatever happens meanwhile", async () => {
  const { box } = h;
  box.validators = [validator(1)];
  box.keys = [key(1)];
  await h.get("/api/validators");
  const slots = new Set(box.calls.filter((c) => c.includes("/states/")).map((c) => c.split("/")[5]));
  assert.deepEqual([...slots], [String(box.headSlot)]);
});

test("the API: only this box's names, only its own page, only GET", async () => {
  const st = async (headers: Record<string, string>, method = "GET") => (await h.request(method, "/api/status", { headers: { "X-Avado-Request": "1", ...headers } })).status;
  assert.equal((await h.request("GET", "/api/status")).status, 403, "no page of ours asks without the header");
  assert.equal((await h.request("GET", "/api/health")).status, 200);
  assert.equal(await st({}), 200);
  assert.equal(await st({ Host: "validator-actions.my.ava.do" }), 200);
  assert.equal(await st({ Host: "evil.example" }), 421);
  assert.equal(await st({ Host: "validator-actions.avadopackage.com" }), 421);
  assert.equal(await st({ "Sec-Fetch-Site": "same-origin" }), 200);
  assert.equal(await st({ "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await st({ "Sec-Fetch-Site": "same-site" }), 403);
  assert.equal(await st({}, "POST"), 405);
  assert.equal((await h.get("/api/nope")).status, 404);
  assert.equal((await h.get("/api/validators?extra=abc")).status, 400);
  assert.equal((await h.get(`/api/prepare?action=exit&pubkey=${key(1)}`)).status, 400);
});
