import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config";
import { NodeError, streamObjects } from "../src/fetch-json";
import { silentLogger } from "../src/log";
import { Nodes } from "../src/nodes";
import type { WampCaller } from "../src/wamp";

const wamp = (packages: Array<{ name: string; running: boolean }> | Error) => (): WampCaller => ({
  call: async () => {
    if (packages instanceof Error) throw packages;
    return JSON.stringify({ success: true, message: "", result: packages });
  },
  close: () => {},
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Answers by host name; every other host is not there. */
const net = (hosts: Record<string, (url: URL, body: any) => Response>) =>
  (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const f = hosts[`${url.hostname}:${url.port}`];
    if (!f) throw new TypeError("fetch failed");
    return f(url, init?.body ? JSON.parse(String(init.body)) : null);
  }) as unknown as typeof fetch;

const syncing = (behind: number) => () => json({ data: { head_slot: "100", sync_distance: String(behind), is_syncing: behind > 0, is_optimistic: false, el_offline: false } });
const chain = (id: number) => (_u: URL, b: any) => json({ jsonrpc: "2.0", id: b.id, result: b.method === "eth_chainId" ? `0x${id.toString(16)}` : false });
const PK = `0x${"ab".repeat(48)}`;

test("the client that is in sync is used, not the first one", async () => {
  const f = net({ "teku.my.ava.do:5051": syncing(900), "nimbus.my.ava.do:5052": syncing(0) });
  const n = new Nodes(loadConfig({}), silentLogger, f, wamp([{ name: "teku.avado.dnp.dappnode.eth", running: true }, { name: "nimbus.avado.dnp.dappnode.eth", running: true }]));
  const b = await n.beacon();
  assert.equal(b.name, "Nimbus");
  assert.equal(b.state, "ready");
});

test("nothing installed, installed but stopped, and on another chain", async () => {
  assert.equal((await new Nodes(loadConfig({}), silentLogger, net({}), wamp([])).beacon()).state, "missing");
  const stopped = await new Nodes(loadConfig({}), silentLogger, net({}), wamp([{ name: "teku.avado.dnp.dappnode.eth", running: false }])).beacon();
  assert.deepEqual([stopped.name, stopped.state], ["Teku", "offline"]);
  const other = new Nodes(loadConfig({}), silentLogger, net({ "ethchain-geth.my.ava.do:8545": chain(100) }), wamp([{ name: "ethchain-geth.public.dappnode.eth", running: true }]));
  const e = await other.execution();
  assert.deepEqual([e.state, e.execution], ["wrong-chain", null]);
});

test("Prysm's keys come from its validator package; a stopped client is reported, not hidden", async () => {
  const f = net({ "eth2validator.my.ava.do:9999": (u) => (u.pathname.endsWith("/keystores") ? json({ data: [{ validating_pubkey: PK }] }) : json({}, 500)) });
  const keys = await new Nodes(loadConfig({}), silentLogger, f, wamp([{ name: "eth2validator.avado.dnp.dappnode.eth", running: true }, { name: "teku.avado.dnp.dappnode.eth", running: false }])).keys();
  assert.deepEqual(keys, [{ name: "Teku", state: "stopped", pubkeys: [] }, { name: "Prysm", state: "ok", pubkeys: [PK] }]);
});

test("without the DAPPMANAGER's list every known address is tried", async () => {
  const f = net({ "teku.my.ava.do:5051": syncing(0), "teku.my.ava.do:9999": () => json({ data: [{ validating_pubkey: PK }] }) });
  const n = new Nodes(loadConfig({}), silentLogger, f, wamp(new Error("down")));
  assert.equal((await n.beacon()).name, "Teku");
  assert.deepEqual(await n.keys(), [{ name: "Teku", state: "ok", pubkeys: [PK] }]);
});

const streamed = (chunks: string[], status = 200) =>
  (async () => new Response(new ReadableStream({ start: (c) => (chunks.forEach((x) => c.enqueue(new TextEncoder().encode(x))), c.close()) }), { status })) as unknown as typeof fetch;
const collect = async (chunks: string[], status?: number) => {
  const out: unknown[] = [];
  await streamObjects("http://x", (o) => out.push(o), { fetch: streamed(chunks, status) });
  return out;
};

test("a streamed list is read whole, however it is cut", async () => {
  const text = JSON.stringify({ version: "fulu", data: [{ a: "1" }, { a: "2" }, { a: "3" }] });
  for (const size of [1, 7, 1000]) {
    const chunks = text.match(new RegExp(`.{1,${size}}`, "g"))!;
    assert.deepEqual(await collect(chunks), [{ a: "1" }, { a: "2" }, { a: "3" }], `chunks of ${size}`);
  }
  assert.deepEqual(await collect([JSON.stringify({ version: "fulu", finalized: false, data: [] })]), []);
  assert.deepEqual(await collect(['{"data":[]}']), []);
  const tricky = [{ a: "}],{\\\"", b: { c: [1, { d: "]" }] } }, { e: "é" }];
  for (const size of [1, 3]) assert.deepEqual(await collect(JSON.stringify({ data: tricky, x: 1 }).match(new RegExp(`[^]{1,${size}}`, "g"))!), tricky);
});

test("a cut-off, wrong or refused answer is an error, never an empty list", async () => {
  await assert.rejects(collect(['{"data":[{"a":"1"},{"a"']), NodeError);
  await assert.rejects(collect(['{"data":[{"a":"1"},']), NodeError);
  for (const bad of ['{"data":[{"a":"1"}', '{"data":[{"a":"1"}]', '{"data":[null]}', '{"data":[{"a":"1"},]}', '{"data":[{"a":"1"}{"a":"2"}]}', '{"data":["x"]}', '{"data":[]}}', '{"data":{}}']) await assert.rejects(collect([bad]), NodeError, bad);
  await assert.rejects(collect(['{"message":"no"}']), NodeError);
  await assert.rejects(collect([""]), NodeError);
  await assert.rejects(collect(['{"data":[]}'], 404), NodeError);
});

test("a client that says 'optimistic' once is in sync, one that keeps saying it is behind", async () => {
  const says = (...answers: boolean[]) => () => json({ data: { head_slot: "100", sync_distance: "0", is_syncing: false, is_optimistic: answers.length > 1 ? answers.shift() : answers[0], el_offline: false } });
  const nodes = (f: ReturnType<typeof says>) => new Nodes(loadConfig({}), silentLogger, net({ "teku.my.ava.do:5051": f }), wamp([{ name: "teku.avado.dnp.dappnode.eth", running: true }]), 1);
  assert.equal((await nodes(says(true, false)).beacon()).state, "ready");
  assert.equal((await nodes(says(true)).beacon()).state, "syncing");
});
