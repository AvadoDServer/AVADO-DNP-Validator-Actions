// Puts 40 harmless requests (unknown public key) into one block and prints how the fee and the queue react.
import { env, send, receipt, feeOf, rpc, addressOf, beacon, sleep, WITHDRAWAL, withdrawalData } from './lib/eth.mjs'
const W = env().otherPrivateKey, n = 40
let nonce = Number(await rpc('eth_getTransactionCount', [addressOf(W), 'pending']))
const from = Number(await rpc('eth_blockNumber')), h = []
for (let i = 0; i < n; i++) h.push(await send(W, { to: WITHDRAWAL, data: withdrawalData('0x' + 'cd'.repeat(48), 1n), value: 100n, gas: 200000n, nonce: nonce++ }))
const r = await Promise.all(h.map((x) => receipt(x))), per = {}
for (const x of r) per[Number(x.blockNumber)] = (per[Number(x.blockNumber)] ?? 0) + 1
console.log('mined per block', JSON.stringify(per), 'reverted', r.filter((x) => x.status !== '0x1').length)
await sleep(20000)
const to = Number(await rpc('eth_blockNumber'))
for (let b = from; b <= to; b++) { const tag = '0x' + b.toString(16); console.log('block', b, 'fee after it', BigInt(await rpc('eth_call', [{ to: WITHDRAWAL, data: '0x' }, tag])).toString(), 'excess', Number(await rpc('eth_getStorageAt', [WITHDRAWAL, '0x0', tag])), 'waiting', Number(await rpc('eth_getStorageAt', [WITHDRAWAL, '0x3', tag])) - Number(await rpc('eth_getStorageAt', [WITHDRAWAL, '0x2', tag]))) }
