import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, newPartials, parsePartialKey, type Evidence } from "../src/follow";

const p = (epoch: number, amountGwei: bigint) => ({ index: "7", epoch, amountGwei });
const base: Evidence = { action: "withdraw", amountGwei: 5n, mine: [], before: [], seen: null, asked: [5n], place: 0, compounding: true, leaving: false, epoch: 100, earliestPayout: 1000, handedOver: false };

test("a new entry in the queue is the request", () => {
  assert.deepEqual(judge({ ...base, mine: [p(400, 5n)] }), { stage: "accepted", entry: { epoch: 400, amountGwei: 5n } });
});

test("an entry that was there before is not, even with the same amount", () => {
  assert.equal(judge({ ...base, mine: [p(300, 5n)], before: ["300:5"] }).stage, "processing");
  assert.equal(judge({ ...base, mine: [p(300, 5n)], before: ["300:5"], handedOver: true }).stage, "ignored");
  // two identical ones, one of them new
  assert.equal(judge({ ...base, mine: [p(300, 5n), p(300, 5n)], before: ["300:5"] }).stage, "accepted");
});

test("the network may make it smaller, never larger", () => {
  assert.equal(judge({ ...base, mine: [p(400, 4n)] }).entry?.amountGwei, 4n);
  assert.equal(judge({ ...base, mine: [p(400, 6n)] }).stage, "unknown");
  assert.deepEqual(newPartials([p(300, 5n), p(400, 4n)], ["300:5"]), [p(400, 4n)]);
});

test("ignored only once everything was handed over", () => {
  assert.equal(judge(base).stage, "processing");
  assert.equal(judge({ ...base, handedOver: true }).stage, "ignored");
});

test("paid when the proven entry is gone and its time has come", () => {
  const seen = { epoch: 400, amountGwei: 5n };
  assert.equal(judge({ ...base, seen, mine: [p(400, 5n)], epoch: 399, handedOver: true }).stage, "accepted");
  assert.equal(judge({ ...base, seen, mine: [p(400, 5n)], epoch: 401, handedOver: true }).stage, "accepted");
  assert.equal(judge({ ...base, seen, epoch: 400, handedOver: true }).stage, "paid");
  // gone too early: a reorganised chain, not a payout
  assert.equal(judge({ ...base, seen, epoch: 399 }).stage, "processing");
});

test("too late to tell: unknown, unless every request still has its entry", () => {
  const late = { ...base, epoch: 1000, handedOver: true };
  assert.equal(judge(late).stage, "unknown");
  assert.equal(judge({ ...late, mine: [p(1100, 5n)] }).stage, "accepted");
  assert.equal(judge({ ...late, asked: [2n, 5n], place: 1, mine: [p(1100, 5n)] }).stage, "unknown");
});

test("compounding: accepted only when the validator is compounding", () => {
  const c: Evidence = { ...base, action: "compound", amountGwei: null, compounding: false };
  assert.equal(judge(c).stage, "processing");
  assert.equal(judge({ ...c, handedOver: true }).stage, "ignored");
  assert.equal(judge({ ...c, compounding: true }).stage, "accepted");
});

test("partial keys", () => {
  assert.deepEqual(parsePartialKey("400:5"), { epoch: 400, amountGwei: 5n });
  for (const bad of ["", "400", "400:-5", "a:5", "400:5:6"]) assert.equal(parsePartialKey(bad), null);
});
