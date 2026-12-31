# What the devnet showed (2026-12-31)

geth 1.17.12, Teku 26.12.1, Nimbus 26.12.1, Lighthouse 9.0.0, Prysm 7.5.0. Mainnet preset, 2 s slots (Gloas run: 3 s).
All amounts are gwei. "Slot 66" etc. count from genesis; 32 slots = 1 epoch.

## 1. A correct partial withdrawal (5 ETH from a 0x02 validator with 100 ETH)

| when | what is visible |
|---|---|
| slot 66 (epoch 2), mined | receipt status 1, one log from the predeploy: owner (20) + pubkey (48) + amount (8), no topics. The block's `execution_requests.withdrawals` has the request |
| same slot | `pending_partial_withdrawals`: `{validator_index 72, amount 5000000000, withdrawable_epoch 8}`. Balance and status unchanged (`active_ongoing`) |
| slots 67 to 255 | nothing changes; the validator keeps earning on the full balance |
| slot 256 = first slot of epoch 8 | paid: exactly 5000000000 in the block's `withdrawals` (plain balance credit, no transaction); balance 100.016 to 95.019 ETH; the pending entry disappears in the same slot |
| slot 288 | `effective_balance` follows to 95 ETH |

380 s from mined to paid. `withdrawable_epoch` = request epoch + 5 + MIN_VALIDATOR_WITHDRAWABILITY_DELAY; on mainnet + 261 epochs = 27.8 h, **plus the exit queue**.
468 ETH in one request got epoch 11 instead of 8 (128 ETH of churn per epoch here), and a 1 ETH request of another
validator right behind it also got epoch 11. So always take the date from `withdrawable_epoch`, never compute it.

## 2. Requests that are ignored

Every one of these has **receipt status 1, the same log and an entry in the block's `execution_requests`**. The only
sign is that nothing appears in `pending_partial_withdrawals` in that slot:

- sent from a wrong address
- partial withdrawal on a 0x01 validator
- validator younger than SHARD_COMMITTEE_PERIOD
- unknown public key
- amount 0 (full exit) while the validator still has a pending partial withdrawal
- partial withdrawal when nothing is left above 32 ETH + pending
- switch to compounding from a wrong address (credentials stay 0x01)
- switching a validator that is already 0x02 (first or second time): no effect at all

An amount above the excess is **reduced, not refused**: 20 ETH asked with 8 available gave `amount 8001758789`
(balance - 32 ETH at that moment, rewards included), and exactly that was paid. Two requests of 5 ETH on 8 ETH gave 5000000000 + 3001127058.

What reverts already in `eth_estimateGas` ("execution reverted"): fee too low, data of the wrong length. Nothing else does:
the estimate is no check of the validator.

## 3. Switch to compounding

- Credentials are 0x02 in the state of the slot in which the request is processed; status stays `active_ongoing`.
- 0x01 with 40.0 ETH, switched in slot 3: balance 32.000001255 in the same slot, and `pending_deposits` got
  `{pubkey, withdrawal_credentials 0x02…, amount 8000000000, signature 0xc000…00, slot 0}` (that signature and slot 0 mark it as internal).
  Credited at the next epoch start (slot 32): balance 40.0004, effective 40 ETH. On mainnet it waits in the real deposit queue.
- Without extra ETH only the rewards since the last sweep move (here 830263 gwei).
- An identical neighbour that was not switched had its 8.000003012 ETH paid out by the normal sweep in slot 5.
- `pending_consolidations` stays empty: a switch never shows up there.
- Withdrawal in the **same block** as the switch: ignored (withdrawals are processed before consolidations).
  Three slots later: accepted, but 1 ETH became **4518 gwei**, because the extra was still in the deposit queue or not there.
  So offer "Take out" only from the current balance after the switch.

## 4. Amount 0

Full exit, for 0x01 and 0x02: `active_exiting` in the same slot, exit epoch 11, withdrawable 12 (behind the 468 ETH), never in
`pending_partial_withdrawals`. `exited_unslashed` at slot 352, `withdrawal_possible` at 384, whole balance paid in slot 385
(32000868275 and 40013131827). A few thousand gwei of late rewards were paid afterwards, so the balance is not exactly 0 at first.

## 5. Beacon API: four clients

Data of `validators`, `pending_partial_withdrawals`, `pending_deposits` and `pending_consolidations` is identical for the same slot.
All values are strings. The three pending endpoints work on all four, with the same fields, also for `finalized`, `justified`, `genesis` and slots.
Real answers of every client: run `fixtures.mjs`.

| | Teku | Nimbus | Lighthouse | Prysm |
|---|---|---|---|---|
| order of `validators` | as asked | by index | by index | as asked |
| the same id twice | once with GET, twice with POST | **400** "Non-unique validator identifier" | once | twice |
| most pubkeys in one GET | 656 (64 KB), then 414 or 431 | 1318 (128 KB), then 431 | 661 (64 KB), then 414 | 10653 (1 MB), then 431 |
| POST `validators` `{"ids":[…]}` | yes, 20000 ids fine | yes, 20000 | yes, 20000 | yes, 20000 |
| POST without a body | 200, all validators | 400 | 400 | 400 |
| POST on the pending endpoints | 404 | 404 | 400 | 405 |
| pending endpoints as SSZ | yes | always JSON | yes | yes |
| `config/spec` lacks | COMPOUNDING_WITHDRAWAL_PREFIX, FULL_EXIT_REQUEST_AMOUNT | – | – | – |

- `ids: []` means **all** validators on every client. Never send an empty list.
- Unknown pubkey or index: 200 and simply missing. `validators/{id}` (single): 404. A malformed id: 400. A future slot: 404.
- Match by pubkey, not by position, and remove duplicates first.
- `spec` has both SECONDS_PER_SLOT and SLOT_DURATION_MS on all four. None has FAR_FUTURE_EPOCH.
- DEPOSIT_CONTRACT_ADDRESS is checksummed on Teku and Prysm, lower case on Nimbus and Lighthouse.
- Keymanager (Teku): without or with a wrong token 401.

## Fee and queue

At most 16 withdrawal and 2 consolidation requests leave the queue per block. 40 withdrawal requests in two blocks: fee 1, 2, 8 wei, then
down again, 2 wei after ten blocks; the last ones entered the chain a block after their receipt. So look for the request in the next blocks too.

## Gas: do not trust estimate x 1.3

| | Fulu | Gloas |
|---|---|---|
| withdrawal request | 81855 to 135793 | 271995 to 575593 |
| consolidation request | 53522 to 158922 | 89122 to 686642 |

**A switch failed with out of gas in both runs** (118903 of 118903 on Fulu, 388011 of 388011 on Gloas) although the limit was the estimate + 30 %:
two others in the same block had moved the queue to a storage slot that was never used, which costs more. The highest use was 3 times the
lowest. Safe: limit = max(3 x estimate, 250000), re-estimated right before sending. Unused gas costs nothing. A fixed 200000 or 300000 fails after Gloas.

## Gloas (Glamsterdam) differences

- The receipt has **two logs**: first an ETH transfer log from 0xffff…fffe (EIP-7708), then the predeploy's. Pick the log by address, not `logs[0]`.
- Requests take effect one block later: mined in slot 97, in the state of slot 98 (`parent_execution_requests` in the block body).
- The beacon block no longer contains the payload; withdrawals are in `/eth/v1/beacon/execution_payload_envelopes/{slot}` (200 on all four).
- `validators` and the pending endpoints: same fields and values, `version` is `gloas`.
- Same rules and ignored cases as above. The 5 ETH mined in slot 97 (epoch 3) were paid in slot 288 (epoch 9): exactly 5000000000.
