// Saves the real answers of every beacon client under fixtures/<client>/ (fixtures-gloas/ on the gloas variant) and probes limits and errors.
import { mkdirSync, writeFileSync } from 'node:fs'
import { env } from './lib/eth.mjs'
const e = env(), dir = e.variant === 'gloas' ? 'fixtures-gloas' : 'fixtures'
const all = Object.values(e.validators).flatMap((g) => g.pubkeys)
const pk = [e.validators.compounding_100.pubkeys[0], e.validators.eth1_32.pubkeys[0]], unknown = '0x' + 'ab'.repeat(48)
// Valid but unknown pubkeys for the size probes: 48 random-looking bytes with the compressed flag set.
const fake = (n) => Array.from({ length: n }, (_, i) => '0x8' + i.toString(16).padStart(95, '0'))
const S = '/eth/v1/beacon/states'
const sum = []
async function call(client, name, path, { post, accept, save = true } = {}) {
  const t = Date.now(); let r
  try { r = await fetch(e.beacon[client] + path, { method: post === undefined ? 'GET' : 'POST', headers: { ...(post !== undefined ? { 'content-type': 'application/json' } : {}), accept: accept ?? 'application/json' }, body: post === undefined ? undefined : JSON.stringify(post), signal: AbortSignal.timeout(15000) }) }
  catch (x) { sum.push({ client, name, status: 'no answer', error: String(x.cause ?? x) }); return }
  const text = await r.text(); let body; try { body = JSON.parse(text) } catch { body = text }
  const n = Array.isArray(body?.data) ? body.data.length : null
  sum.push({ client, name, status: r.status, n, keys: typeof body === 'object' ? Object.keys(body).join(',') : 'text', item: n ? Object.keys(body.data[0]).join(',') : undefined, error: r.status >= 400 ? text.slice(0, 160) : undefined, ms: Date.now() - t, type: r.headers.get('content-type'), version: r.headers.get('eth-consensus-version') })
  if (save) { mkdirSync(new URL(`${dir}/${client}/`, import.meta.url), { recursive: true }); writeFileSync(new URL(`${dir}/${client}/${name}.json`, import.meta.url), JSON.stringify({ request: { method: post === undefined ? 'GET' : 'POST', path: path.length > 400 ? path.slice(0, 400) + '…' : path, body: post }, status: r.status, contentType: r.headers.get('content-type'), consensusVersion: r.headers.get('eth-consensus-version'), body }, null, 2) + '\n') }
}
// One fixed slot, so that all clients answer about the same state.
const slot = Number((await (await fetch(e.beacon.teku + '/eth/v1/beacon/headers/head')).json()).data.header.message.slot) - 1
for (const c of Object.keys(e.beacon)) {
  await call(c, 'version', '/eth/v1/node/version'); await call(c, 'syncing', '/eth/v1/node/syncing'); await call(c, 'spec', '/eth/v1/config/spec'); await call(c, 'genesis', '/eth/v1/beacon/genesis')
  await call(c, 'validators_get', `${S}/${slot}/validators?id=${pk.join(',')}`)
  await call(c, 'validators_get_repeated', `${S}/${slot}/validators?id=${pk.join('&id=')}`)
  await call(c, 'validators_get_index', `${S}/${slot}/validators?id=72,0`)
  await call(c, 'validators_get_uppercase', `${S}/${slot}/validators?id=${'0x' + pk[0].slice(2).toUpperCase()}`)
  await call(c, 'validators_get_status', `${S}/${slot}/validators?status=withdrawal_possible,withdrawal_done`)
  await call(c, 'validators_unknown', `${S}/${slot}/validators?id=${unknown}`)
  await call(c, 'validators_unknown_and_known', `${S}/${slot}/validators?id=${unknown},${pk[0]}`)
  await call(c, 'validators_unknown_index', `${S}/${slot}/validators?id=999999`)
  await call(c, 'validators_bad_id', `${S}/${slot}/validators?id=abc`)
  await call(c, 'validators_post', `${S}/${slot}/validators`, { post: { ids: pk } })
  await call(c, 'validators_post_all', `${S}/${slot}/validators`, { post: { ids: all }, save: false })
  await call(c, 'validators_post_empty_ids', `${S}/${slot}/validators`, { post: { ids: [] }, save: false })
  await call(c, 'validator_single', `${S}/${slot}/validators/${pk[0]}`); await call(c, 'validator_single_unknown', `${S}/${slot}/validators/${unknown}`)
  for (const p of ['pending_partial_withdrawals', 'pending_consolidations', 'pending_deposits']) { await call(c, p, `${S}/${slot}/${p}`); await call(c, p + '_head', `${S}/head/${p}`); await call(c, p + '_post', `${S}/${slot}/${p}`, { post: {}, save: false }) }
  await call(c, 'future_slot', `${S}/${slot + 1000}/validators?id=0`)
  for (const n of [30, 64, 65, 100, 200, 500, 1000]) await call(c, `get_${n}_ids`, `${S}/head/validators?id=${[...all, ...fake(n)].slice(0, n).join(',')}`, { save: false })
  for (const n of [1000, 5000, 20000]) await call(c, `post_${n}_ids`, `${S}/head/validators`, { post: { ids: [...all, ...fake(n)].slice(0, n) }, save: false })
}
writeFileSync(new URL(`${dir}/summary.json`, import.meta.url), JSON.stringify({ slot, versions: e.versions, results: sum }, null, 1) + '\n')
const names = [...new Set(sum.map((s) => s.name))], cs = Object.keys(e.beacon)
for (const n of names) console.log(n.padEnd(34), cs.map((c) => { const s = sum.find((x) => x.name === n && x.client === c); return `${c}:${s.status}${s.n === null ? '' : `/${s.n}`}` }).join('  '))
