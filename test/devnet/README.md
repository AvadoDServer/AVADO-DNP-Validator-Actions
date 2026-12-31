# Local Ethereum devnet for Validator Actions

    ./up.sh            # Electra + Fulu from genesis, 2 s slots, about 45 s until it runs
    ./up.sh gloas      # the same, and Gloas/Amsterdam (Glamsterdam) at epoch 2, 3 s slots
    ./down.sh          # removes containers, volumes, network, .run/ and env.json
    ./down.sh --images # also removes the images that up.sh had to download

Needs Docker, Node 22 and curl. Everything listens on 127.0.0.1 only. One variant at a time.
`env.json` (written by up.sh) holds the URLs, keymanager token (new on every start), chain id, slot time,
withdrawal address with its devnet key, and the public keys by group. The groups are set in `groups.json`.

| | host | inside docker network `va-devnet` |
|---|---|---|
| geth RPC / WS | 18545 / 18546 | geth:8545 / 8546 |
| Teku / Nimbus / Lighthouse / Prysm beacon API | 15051 / 15052 / 15053 / 15054 | teku:5051, nimbus:5052, lighthouse:5052, prysm:3500 |
| Teku keymanager (http) | 15055 | teku-vc:5052 |

Mainnet preset, so limits, churn and queues are the real ones. Only these differ from mainnet: slot time,
SHARD_COMMITTEE_PERIOD 2 (256), MIN_VALIDATOR_WITHDRAWABILITY_DELAY 1 (256). A payout takes 5 + 1 epochs = 6 to 7 minutes.
All 94 validators run on one Teku validator client; the four beacon nodes share one geth.

Settings: `SLOT_MS`, `GLOAS_EPOCH`, `GENESIS_DELAY`, `CLIENTS="nimbus"` (fewer nodes), `TEKU_IMAGE` and the other image names.

Tools (no dependencies):
- `lib/eth.mjs`: signing, RPC and beacon helpers
- `lib/watch.mjs <seconds> <out.jsonl> <indices> [first slot]`: prints every change slot by slot
- `experiments.mjs`: every kind of request, good and bad (use a fresh devnet)
- `genesis-switch.mjs`: run together with up.sh; switches a 0x01 validator that still holds 40 ETH
- `fee-rise.mjs`: 40 requests at once, shows the fee and the queue
- `fixtures.mjs`: saves the answers of all beacon clients in `fixtures/` (not in git)

What we learned with it: [FINDINGS.md](FINDINGS.md).

The mnemonic and private keys in `groups.json` are the public test keys every local Ethereum devnet uses. Never send real ETH to them.
