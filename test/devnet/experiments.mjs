// Sends every kind of request once. Watch the result with lib/watch.mjs.
import { env, send, receipt, feeOf, WITHDRAWAL, CONSOLIDATION, withdrawalData as wd, consolidationData as cd, rpc, addressOf, beacon, sleep } from './lib/eth.mjs'
const e = env(), W = e.withdrawalPrivateKey, O = e.otherPrivateKey, k = (g, n = 0) => e.validators[g].pubkeys[n], ETH = 1000000000n
let nonce = Number(await rpc('eth_getTransactionCount', [addressOf(W), 'pending']))
const jobs = []
async function go(name, to, data, { key = W, fee, gas } = {}) {
  const value = fee ?? (await feeOf(to)) + 9n
  try { const h = await send(key, { to, data, value, gas, nonce: key === W ? nonce : undefined }); if (key === W) nonce++; jobs.push([name, h]) }
  catch (x) { console.log(JSON.stringify({ name, refused: x.message })) }
}
const epoch = async () => Math.floor(Number((await beacon('/eth/v1/beacon/headers/head')).data.header.message.slot) / e.slotsPerEpoch)
const start = Math.max(2, e.variant === 'gloas' ? Number(e.gloasForkEpoch) + 1 : 0)
for (let i = 0; (await epoch()) < start && i < start * e.slotsPerEpoch * e.secondsPerSlot + 30; i++) await sleep(1000)
await go('partial 5 ETH, 0x02 with 100', WITHDRAWAL, wd(k('compounding_100'), 5n * ETH))
await go('wrong address, 1 ETH', WITHDRAWAL, wd(k('compounding_40', 1), ETH), { key: O })
await go('0x01 validator, 1 ETH', WITHDRAWAL, wd(k('eth1_32', 0), ETH))
await go('more than the excess: 20 of 8', WITHDRAWAL, wd(k('compounding_40', 2), 20n * ETH))
await go('two in a row: 5 of 8', WITHDRAWAL, wd(k('compounding_40', 3), 5n * ETH))
await go('two in a row: another 5', WITHDRAWAL, wd(k('compounding_40', 3), 5n * ETH))
await go('468 of 500 (over the churn)', WITHDRAWAL, wd(k('compounding_500'), 468n * ETH))
await go('partial, then full exit: 1 ETH', WITHDRAWAL, wd(k('compounding_40', 4), ETH))
await go('partial, then full exit: amount 0', WITHDRAWAL, wd(k('compounding_40', 4), 0n))
await go('amount 0 on 0x01', WITHDRAWAL, wd(k('eth1_32', 2), 0n))
await go('amount 0 on 0x02', WITHDRAWAL, wd(k('compounding_40', 5), 0n))
await go('unknown public key', WITHDRAWAL, wd('0x' + 'ab'.repeat(48), ETH))
await go('switch, wrong address', CONSOLIDATION, cd(k('eth1_32', 3), k('eth1_32', 3)), { key: O })
await go('switch, same block: withdraw 1 ETH', WITHDRAWAL, wd(k('eth1_32', 1), ETH))
await go('switch to compounding', CONSOLIDATION, cd(k('eth1_32', 1), k('eth1_32', 1)))
await go('fee 0', WITHDRAWAL, wd(k('compounding_40', 6), ETH), { fee: 0n })
await go('fee 0, sent anyway', WITHDRAWAL, wd(k('compounding_40', 6), ETH), { fee: 0n, gas: 200000n })
await go('data too short', WITHDRAWAL, k('compounding_40', 6))
for (const [name, h] of jobs) { const r = await receipt(h); console.log(JSON.stringify({ name, block: Number(r.blockNumber), status: r.status, gas: Number(r.gasUsed), logs: r.logs.length, log0: r.logs[0]?.data, topics: r.logs[0]?.topics.length, hash: h })) }
console.log('fees now', await feeOf(WITHDRAWAL), await feeOf(CONSOLIDATION))
await sleep(3000)
await go('after the switch: withdraw 1 ETH from 32', WITHDRAWAL, wd(k('eth1_32', 1), ETH)); await go('switch a second time', CONSOLIDATION, cd(k('eth1_32', 1), k('eth1_32', 1)))
await go('switch a 0x02', CONSOLIDATION, cd(k('compounding_32', 1), k('compounding_32', 1)))
await go('switch a third time (3rd in one block)', CONSOLIDATION, cd(k('eth1_32', 4), k('eth1_32', 4)))
for (const [name, h] of jobs.slice(-4)) { const r = await receipt(h); console.log(JSON.stringify({ name, block: Number(r.blockNumber), status: r.status, gas: Number(r.gasUsed) })) }
console.log('fees now', await feeOf(WITHDRAWAL), await feeOf(CONSOLIDATION))
