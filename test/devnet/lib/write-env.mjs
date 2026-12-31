// Waits until the chain moves and writes env.json. Every wait has a limit.
import { readFileSync, writeFileSync } from 'node:fs'
const root = new URL('../', import.meta.url)
const g = JSON.parse(readFileSync(new URL('groups.json', root)))
const { OFFSET, PROJECT, RUN, ENV_FILE } = process.env, port = (p) => p + Number(OFFSET)
const wanted = ['teku', ...process.env.CLIENTS.split(/\s+/).filter(Boolean)]
const PORT = { teku: 15051, nimbus: 15052, lighthouse: 15053, prysm: 15054 }
const INNER = { teku: 5051, nimbus: 5052, lighthouse: 5052, prysm: 3500 }
const url = (c) => `http://127.0.0.1:${port(PORT[c])}`
const get = async (u) => { const r = await fetch(u, { signal: AbortSignal.timeout(3000) }); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json() }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, seconds, fn) {
  const end = Date.now() + seconds * 1000
  for (;;) { try { const v = await fn(); if (v) return v } catch {} if (Date.now() > end) { console.error(`gave up after ${seconds} s: ${what}`); return null } await sleep(1000) }
}
const head = async (c) => Number((await get(`${url(c)}/eth/v1/beacon/headers/head`)).data.header.message.slot)
if (!(await until('first blocks on Teku', 150, async () => (await head('teku')) >= 2))) process.exit(1)
const ok = await Promise.all(wanted.map((c) => until(`${c} follows the chain`, 90, async () => Math.abs((await head('teku')) - (await head(c))) <= 2 && (await head(c)) > 0)))
const spec = (await get(`${url('teku')}/eth/v1/config/spec`)).data
const genesis = (await get(`${url('teku')}/eth/v1/beacon/genesis`)).data
const vals = (await get(`${url('teku')}/eth/v1/beacon/states/head/validators`)).data
let i = 0
const pubkeys = {}
for (const x of g.groups) {
  pubkeys[x.name] = { about: x.about, credentials: x.prefix, owner: g.accounts[x.owner]?.address ?? x.owner, genesisBalanceEth: x.balanceEth, firstIndex: i, pubkeys: vals.slice(i, i + x.count).map((v) => v.validator.pubkey) }
  i += x.count
}
const versions = Object.fromEntries(await Promise.all(wanted.map(async (c) => [c, (await get(`${url(c)}/eth/v1/node/version`).catch(() => null))?.data.version ?? null])))
const env = {
  variant: process.env.VARIANT, chainId: Number(spec.DEPOSIT_CHAIN_ID), secondsPerSlot: Number(spec.SLOT_DURATION_MS ?? spec.SECONDS_PER_SLOT * 1000) / 1000,
  slotsPerEpoch: Number(spec.SLOTS_PER_EPOCH), genesisTime: Number(genesis.genesis_time), gloasForkEpoch: spec.GLOAS_FORK_EPOCH ?? null,
  executionRpc: `http://127.0.0.1:${port(18545)}`, executionWs: `ws://127.0.0.1:${port(18546)}`,
  beacon: Object.fromEntries(wanted.map((c) => [c, url(c)])), following: Object.fromEntries(wanted.map((c, n) => [c, Boolean(ok[n])])), versions,
  keymanager: { client: 'teku', url: `http://127.0.0.1:${port(15055)}`, token: readFileSync(new URL(`${RUN}/jwt/keymanager-token`, root), 'utf8') },
  docker: { network: PROJECT, executionRpc: 'http://geth:8545', keymanager: 'http://teku-vc:5052', beacon: Object.fromEntries(wanted.map((c) => [c, `http://${c}:${INNER[c]}`])) },
  withdrawalAddress: g.accounts.withdrawal.address, withdrawalPrivateKey: g.accounts.withdrawal.privateKey,
  otherAddress: g.accounts.otherOwner.address, otherPrivateKey: g.accounts.otherOwner.privateKey, feeRecipient: g.accounts.feeRecipient.address,
  validators: pubkeys,
}
writeFileSync(new URL(ENV_FILE, root), JSON.stringify(env, null, 2) + '\n')
console.log(`${ENV_FILE} written. Slot ${await head('teku')}; following: ${JSON.stringify(env.following)}`)
