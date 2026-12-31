// Start it together with ./up.sh (DEVNET and OFFSET select another instance): right after block 1 it sends
//  - "switch to compounding" for a 0x01 validator that still holds 40 ETH (the sweep reaches it in slot 5)
//  - a partial withdrawal in epoch 0, too early (SHARD_COMMITTEE_PERIOD is 2)
import { readFileSync } from 'node:fs'
import { suffix, send, receipt, rpc, sleep, WITHDRAWAL, CONSOLIDATION, withdrawalData, consolidationData } from './lib/eth.mjs'
const g = JSON.parse(readFileSync(new URL('groups.json', import.meta.url))), W = g.accounts.withdrawal.privateKey
const first = (name) => { let i = 0; for (const x of g.groups) { if (x.name === name) return i; i += x.count } }
const began = Date.now()
for (;;) {
  if (Date.now() - began > 150e3) { console.error('no block 1 after 150 s'); process.exit(1) }
  if (Number(await rpc('eth_blockNumber').catch(() => 0)) >= 1) break
  await sleep(100)
}
const v = JSON.parse(readFileSync(new URL(`.run${suffix}/out/parsed/parsedConsensusGenesis.json`, import.meta.url))).validators
const a = v[first('eth1_40')].pubkey, b = v[first('compounding_40') + 7].pubkey
const h = [await send(W, { to: CONSOLIDATION, data: consolidationData(a, a), value: 10n, gas: 250000n, nonce: 0 }), await send(W, { to: WITHDRAWAL, data: withdrawalData(b, 1000000000n), value: 10n, gas: 250000n, nonce: 1 })]
for (const x of h) { const r = await receipt(x); console.log(JSON.stringify({ block: Number(r.blockNumber), status: r.status, gas: Number(r.gasUsed), hash: x })) }
