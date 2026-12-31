// Small devnet-only helpers without dependencies: keccak-256, EIP-1559 signing, JSON-RPC, beacon API.
// Not constant-time: never use this with a real key.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

const M64 = (1n << 64n) - 1n
const rotl = (x, n) => (n ? ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64 : x)
const RC = [], ROT = Array.from({ length: 25 }, () => 0)
{ let r = 1; for (let i = 0; i < 24; i++) { let c = 0n; for (let j = 0; j < 7; j++) { if (r & 1) c |= 1n << BigInt((1 << j) - 1); r = (r << 1) ^ (r >> 7 ? 0x171 : 0) } RC.push(c) }
  let x = 1, y = 0; for (let t = 0; t < 24; t++) { ROT[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; [x, y] = [y, (2 * x + 3 * y) % 5] } }
function f1600(s) {
  for (let r = 0; r < 24; r++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20])
    for (let i = 0; i < 25; i++) s[i] ^= c[(i + 4) % 5] ^ rotl(c[(i + 1) % 5], 1)
    const b = []
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y])
    for (let i = 0; i < 25; i++) { const y = i - (i % 5); s[i] = b[i] ^ (~b[y + ((i + 1) % 5)] & M64 & b[y + ((i + 2) % 5)]) }
    s[0] ^= RC[r]
  }
}
export function keccak(buf) {
  const rate = 136, p = Buffer.alloc((Math.floor(buf.length / rate) + 1) * rate); p.set(buf); p[buf.length] = 1; p[p.length - 1] |= 0x80
  const s = Array(25).fill(0n)
  for (let o = 0; o < p.length; o += rate) { for (let i = 0; i < rate / 8; i++) s[i] ^= p.readBigUInt64LE(o + i * 8); f1600(s) }
  const out = Buffer.alloc(32); for (let i = 0; i < 4; i++) out.writeBigUInt64LE(s[i], i * 8); return out
}

const P = 2n ** 256n - 2n ** 32n - 977n, N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n]
const mod = (a, m) => ((a % m) + m) % m
const inv = (a, m) => { let [x, y, u, v] = [mod(a, m), m, 1n, 0n]; while (x > 1n) { const q = y / x;[x, y, u, v] = [y - q * x, x, v - q * u, u] } return mod(u, m) }
const add = (a, b) => { if (!a) return b; if (!b) return a; if (a[0] === b[0] && a[1] !== b[1]) return null
  const l = a[0] === b[0] ? 3n * a[0] * a[0] * inv(2n * a[1], P) : (b[1] - a[1]) * inv(b[0] - a[0], P), x = mod(l * l - a[0] - b[0], P); return [x, mod(l * (a[0] - x) - a[1], P)] }
const mul = (p, k) => { let r = null; for (; k; k >>= 1n) { if (k & 1n) r = add(r, p); p = add(p, p) } return r }
const b32 = (x) => Buffer.from(x.toString(16).padStart(64, '0'), 'hex')
const big = (b) => BigInt('0x' + b.toString('hex'))
export const addressOf = (key) => { const q = mul(G, BigInt(key)); return '0x' + keccak(Buffer.concat([b32(q[0]), b32(q[1])])).subarray(12).toString('hex') }

const bytes = (v) => (typeof v === 'bigint' || typeof v === 'number') ? (BigInt(v) === 0n ? Buffer.alloc(0) : Buffer.from(BigInt(v).toString(16).replace(/^(.(..)*)$/, '0$1'), 'hex')) : Buffer.from(v.replace(/^0x/, ''), 'hex')
const len = (n, o) => n < 56 ? Buffer.from([o + n]) : Buffer.concat([Buffer.from([o + 55 + bytes(n).length]), bytes(n)])
export const rlp = (v) => { if (Array.isArray(v)) { const b = Buffer.concat(v.map(rlp)); return Buffer.concat([len(b.length, 0xc0), b]) } const b = bytes(v); return b.length === 1 && b[0] < 0x80 ? b : Buffer.concat([len(b.length, 0x80), b]) }

export function signTx(key, t) {
  const body = [t.chainId, t.nonce, t.tip, t.maxFee, t.gas, t.to, t.value, t.data, []]
  const z = big(keccak(Buffer.concat([Buffer.from([2]), rlp(body)]))), d = BigInt(key)
  for (;;) {
    const k = mod(big(randomBytes(32)), N), R = mul(G, k), r = mod(R[0], N); let s = mod(inv(k, N) * (z + r * d), N), odd = R[1] & 1n
    if (!r || !s || R[0] >= N) continue
    if (s > N / 2n) { s = N - s; odd ^= 1n }
    return '0x' + Buffer.concat([Buffer.from([2]), rlp([...body, odd, r, s])]).toString('hex')
  }
}

// DEVNET=gloas (or another INSTANCE name) selects env-gloas.json instead of env.json; OFFSET covers the time before that file exists.
const D = process.env.DEVNET, OFF = Number(process.env.OFFSET ?? (D === 'gloas' ? 1000 : 0))
export const suffix = D ? `-${D}` : ''
export const env = () => JSON.parse(readFileSync(new URL(`../env${suffix}.json`, import.meta.url)))
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function rpc(method, params = [], url = `http://127.0.0.1:${18545 + OFF}`) {
  const r = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) })).json()
  if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result
}
export async function beacon(path, url = `http://127.0.0.1:${15051 + OFF}`) {
  const r = await fetch(url + path, { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`${r.status} ${path}`); return r.json()
}
export const WITHDRAWAL = '0x00000961Ef480Eb55e80D19ad83579A64c007002', CONSOLIDATION = '0x0000BBdDc7CE488642fb579F8B00f3a590007251'
export const withdrawalData = (pubkey, gwei) => pubkey + BigInt(gwei).toString(16).padStart(16, '0')
export const consolidationData = (source, target) => source + target.slice(2)
export const feeOf = async (to) => BigInt(await rpc('eth_call', [{ to, data: '0x' }, 'latest']))
export async function send(key, { to, data = '0x', value = 0n, gas, nonce }) {
  const from = addressOf(key)
  nonce ??= Number(await rpc('eth_getTransactionCount', [from, 'pending']))
  gas ??= (BigInt(await rpc('eth_estimateGas', [{ from, to, data, value: '0x' + value.toString(16) }])) * 13n) / 10n
  const base = BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).baseFeePerGas)
  return rpc('eth_sendRawTransaction', [signTx(key, { chainId: Number(await rpc('eth_chainId')), nonce, tip: 1000000000n, maxFee: base * 2n + 1000000000n, gas, to, value, data })])
}
export async function receipt(hash, seconds = 30) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) { const r = await rpc('eth_getTransactionReceipt', [hash]); if (r) return r }
  throw new Error(`no receipt for ${hash} after ${seconds} s`)
}
