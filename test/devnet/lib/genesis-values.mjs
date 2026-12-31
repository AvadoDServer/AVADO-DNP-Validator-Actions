// Turns groups.json into the values.env of ethpandaops/ethereum-genesis-generator.
import { readFileSync } from 'node:fs'
const g = JSON.parse(readFileSync(new URL('../groups.json', import.meta.url)))
const { SLOT_MS, GLOAS, GENESIS_DELAY, CHAIN_ID } = process.env
const owner = (o) => (o === null ? undefined : g.accounts[o]?.address ?? o)
const gwei = (eth) => Math.round(eth * 1e9)
let start = 0
const ranges = g.groups.map((x) => { const r = { ...x, start }; start += x.count; return r })
const [first, ...rest] = ranges
const extra = rest.map((x) => ({
  mnemonic: g.mnemonic, name: x.name, start: x.start, count: x.count,
  ...(owner(x.owner) ? { wd_address: owner(x.owner) } : {}),
  wd_prefix: x.prefix, balance: gwei(x.balanceEth), status: x.status ?? 0,
}))
const v = {
  PRESET_BASE: 'mainnet', CHAIN_ID, EL_AND_CL_MNEMONIC: g.mnemonic, NUMBER_OF_VALIDATORS: first.count,
  WITHDRAWAL_TYPE: first.prefix, WITHDRAWAL_ADDRESS: owner(first.owner), VALIDATOR_BALANCE: gwei(first.balanceEth),
  ADDITIONAL_VALIDATOR_MNEMONICS: JSON.stringify(extra),
  SLOT_DURATION_MS: SLOT_MS, GENESIS_TIMESTAMP: Math.floor(Date.now() / 1000), GENESIS_DELAY,
  // Mainnet waits 256 epochs for both; here a payout takes 5 + 1 epochs.
  SHARD_COMMITTEE_PERIOD: 2, MIN_VALIDATOR_WITHDRAWABILITY_DELAY: 1,
  ELECTRA_FORK_EPOCH: 0, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: GLOAS,
  GENESIS_GASLIMIT: 60000000, ETH1_FOLLOW_DISTANCE: 16,
}
for (const [k, x] of Object.entries(v)) console.log(`export ${k}='${x}'`)
