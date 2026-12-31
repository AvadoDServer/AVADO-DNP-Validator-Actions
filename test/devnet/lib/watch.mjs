// Follows the chain slot by slot and prints every change for the given validators.
// node lib/watch.mjs <seconds> <out.jsonl> <index,index,…> [first slot]
import { appendFileSync, writeFileSync } from 'node:fs'
import { beacon, env, sleep } from './eth.mjs'
const [seconds, out, list, first] = process.argv.slice(2)
const ids = new Set(list.split(',')), e = env(), last = {}
writeFileSync(out, '')
const log = (slot, kind, data) => { const l = JSON.stringify({ slot, epoch: Math.floor(slot / e.slotsPerEpoch), t: slot * e.secondsPerSlot, kind, ...data }); console.log(l); appendFileSync(out, l + '\n') }
let next = first ? Number(first) : Number((await beacon('/eth/v1/beacon/headers/head')).data.header.message.slot)
const changed = (slot, key, v) => { const s = JSON.stringify(v); if (last[key] !== s) { last[key] = s; return true } return false }
for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
  const head = Number((await beacon('/eth/v1/beacon/headers/head').catch(() => null))?.data.header.message.slot ?? 0)
  if (head < next) { await sleep(400); continue }
  const slot = next++
  try {
    const block = (await beacon(`/eth/v2/beacon/blocks/${slot}`)).data.message.body
    // Since Gloas the payload travels in its own envelope, and block N carries the requests of block N-1.
    const env2 = block.execution_payload ? null : (await beacon(`/eth/v1/beacon/execution_payload_envelopes/${slot}`).catch(() => null))?.data.message
    const payload = block.execution_payload ?? env2?.payload, req = block.execution_requests ?? block.parent_execution_requests
    for (const w of payload?.withdrawals ?? []) if (ids.has(w.validator_index)) log(slot, 'block.withdrawal', { index: w.validator_index, amount: w.amount, address: w.address, el: payload.block_number })
    for (const k of ['deposits', 'withdrawals', 'consolidations']) for (const r of req?.[k] ?? []) log(slot, `block.request.${k}`, r)
  } catch (x) { if (!String(x).includes('404')) log(slot, 'error', { x: String(x) }) }
  const st = `/eth/v1/beacon/states/${slot}`
  const [v, pp, pd, pc] = await Promise.all([`${st}/validators?id=${list}`, `${st}/pending_partial_withdrawals`, `${st}/pending_deposits`, `${st}/pending_consolidations`].map((p) => beacon(p).then((r) => r.data, () => null)))
  if (!v) continue
  for (const x of v) {
    const w = x.validator, big = { status: x.status, eff: w.effective_balance, cred: w.withdrawal_credentials.slice(0, 4), exit: w.exit_epoch, withdrawable: w.withdrawable_epoch }
    const old = last[`b${x.index}`] ?? x.balance; last[`b${x.index}`] = x.balance
    if (changed(slot, `v${x.index}`, big) || Math.abs(Number(x.balance) - Number(old)) > 5e7) log(slot, 'validator', { index: x.index, balance: x.balance, before: old, ...big })
  }
  if (changed(slot, 'pp', pp)) log(slot, 'pending_partial_withdrawals', { list: pp })
  if (changed(slot, 'pd', pd)) log(slot, 'pending_deposits', { list: pd?.map((d) => ({ ...d, pubkey: d.pubkey.slice(0, 12), withdrawal_credentials: d.withdrawal_credentials.slice(0, 4), signature: d.signature.slice(0, 12) })) })
  if (changed(slot, 'pc', pc)) log(slot, 'pending_consolidations', { list: pc })
}
