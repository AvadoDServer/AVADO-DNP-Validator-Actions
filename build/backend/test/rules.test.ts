import assert from "node:assert/strict";
import { test } from "node:test";
import { availableGwei, canCompound, canWithdraw, compoundingData, gasLimit, normalizePubkey, parseCredentials, requestFee, withdrawalData, type Spec, type ValidatorFacts } from "../src/rules";

const ETH = 10n ** 9n;
const PK = `0x${"ab".repeat(48)}`;
const spec: Spec = { secondsPerSlot: 12, slotsPerEpoch: 32, minActivationGwei: 32n * ETH, maxCompoundingGwei: 2048n * ETH, shardCommitteePeriod: 256, withdrawabilityDelay: 256, maxSeedLookahead: 4, exitChurnGwei: 256_000_000_000n, pendingPartialsLimit: 10, gloasEpoch: null };
const v = (over: Partial<ValidatorFacts> = {}): ValidatorFacts => ({ status: "active_ongoing", balanceGwei: 40n * ETH, effectiveGwei: 40n * ETH, type: "compounding", activationEpoch: 100, exitEpoch: null, slashed: false, pendingWithdrawalGwei: 0n, addressKind: "wallet", ...over });

test("withdrawal data: pubkey, then the amount in gwei as 8 bytes big-endian", () => {
  assert.equal(withdrawalData(PK, 1_000_000_000n), `${PK}000000003b9aca00`);
  assert.equal(withdrawalData(PK, 1n), `${PK}0000000000000001`);
  assert.equal((withdrawalData(PK, (1n << 64n) - 1n).length - 2) / 2, 56);
});

test("an amount of 0 (a full exit), below 0, too large or not a bigint is refused", () => {
  for (const bad of [0n, -1n, 1n << 64n, 0 as never, 1.5 as never, "1" as never, undefined as never]) assert.throws(() => withdrawalData(PK, bad));
});

test("compounding data is the same pubkey twice", () => {
  assert.equal(compoundingData(PK), `${PK}${PK.slice(2)}`);
  assert.throws(() => compoundingData("0x12"));
});

test("pubkeys", () => {
  assert.equal(normalizePubkey("AB".repeat(48)), PK);
  for (const bad of ["", "0x", PK + "a", PK.slice(0, -1), null, 5]) assert.equal(normalizePubkey(bad), null);
});

test("credentials", () => {
  const addr = "1".repeat(40);
  assert.deepEqual(parseCredentials(`0x01${"0".repeat(22)}${addr}`), { type: "execution", address: `0x${addr}` });
  assert.deepEqual(parseCredentials(`0x02${"0".repeat(22)}${addr}`), { type: "compounding", address: `0x${addr}` });
  assert.equal(parseCredentials(`0x00${"9".repeat(62)}`).type, "bls");
  assert.equal(parseCredentials(`0x03${"0".repeat(22)}${addr}`).type, "other");
});

test("what can be taken out: everything above 32 ETH that is not on its way already", () => {
  assert.equal(availableGwei(v(), spec), 8n * ETH);
  assert.equal(availableGwei(v({ pendingWithdrawalGwei: 3n * ETH }), spec), 5n * ETH);
  assert.equal(availableGwei(v({ pendingWithdrawalGwei: 9n * ETH }), spec), 0n);
  assert.equal(availableGwei(v({ balanceGwei: 31n * ETH }), spec), 0n);
  assert.equal(availableGwei(v({ effectiveGwei: 31n * ETH }), spec), 0n);
  assert.equal(availableGwei(v({ type: "execution" }), spec), 0n);
});

test("canWithdraw mirrors process_withdrawal_request", () => {
  const reason = (x: ValidatorFacts, epoch = 1000, queue = 0) => {
    const r = canWithdraw(x, spec, epoch, queue);
    return r.ok ? "ok" : r.reason;
  };
  assert.equal(reason(v()), "ok");
  assert.equal(reason(v({ status: null })), "unknown-validator");
  assert.equal(reason(v({ status: "pending_queued", activationEpoch: null })), "not-active-yet");
  assert.equal(reason(v({ status: "active_exiting", exitEpoch: 2000 })), "exiting");
  assert.equal(reason(v({ status: "active_slashed", slashed: true, exitEpoch: 2000 })), "exiting");
  assert.equal(reason(v({ status: "withdrawal_done", exitEpoch: 50 })), "exiting");
  assert.equal(reason(v({ type: "bls" })), "old-credentials");
  assert.equal(reason(v({ type: "execution" })), "not-compounding");
  assert.equal(reason(v({ balanceGwei: 32n * ETH })), "nothing-to-take");
  assert.equal(reason(v(), 1000, 10), "queue-full");
  assert.equal(reason(v(), 355), "too-new");
  assert.equal(reason(v(), 356), "ok");
  assert.deepEqual(canWithdraw(v(), spec, 355, 0), { ok: false, reason: "too-new", epoch: 356 });
});

test("canCompound mirrors is_valid_switch_to_compounding_request: no minimum age", () => {
  assert.equal(canCompound(v({ type: "execution", activationEpoch: 999 })).ok, true);
  assert.deepEqual(canCompound(v()), { ok: false, reason: "already-compounding" });
  assert.deepEqual(canCompound(v({ type: "bls" })), { ok: false, reason: "old-credentials" });
  assert.deepEqual(canCompound(v({ type: "execution", status: "active_exiting", exitEpoch: 5 })), { ok: false, reason: "exiting" });
});

test("the fee formula of EIP-7002 / EIP-7251", () => {
  // first values from the formula in the EIP, computed by hand and by the Launchpad's code
  assert.equal(requestFee(0n), 1n);
  assert.equal(requestFee(20n), 3n);
  assert.equal(requestFee(100n), 357n);
  assert.equal(requestFee(400n), 16542427319n);
});

test("gas limit: room for a longer queue, more from a day before Glamsterdam", () => {
  assert.equal(gasLimit(100_000n, 1000, spec), 200_000n);
  assert.equal(gasLimit(400_000n, 1000, spec), 500_000n);
  const g = { ...spec, gloasEpoch: 2000 };
  assert.equal(gasLimit(100_000n, 1774, g), 200_000n);
  assert.equal(gasLimit(100_000n, 1775, g), 800_000n);
  assert.equal(gasLimit(1_000_000n, 3000, g), 1_250_000n);
});
