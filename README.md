# AVADO Validator Actions

Take ETH out of a compounding Ethereum validator without stopping it, or switch a validator to compounding. The owner confirms every request in their own wallet.

The page opens at http://validator-actions.my.ava.do (and on https once the box has its `*.my.ava.do` certificate). Ethereum mainnet only.

## What it does

| Action | Contract | Rules checked before the wallet opens |
|---|---|---|
| Take out ETH (EIP-7002) | `0x00000961Ef480Eb55e80D19ad83579A64c007002` | 0x02 credentials, active, not exiting or slashed, active for 256 epochs, at most the balance above 32 ETH minus what is already on its way |
| Switch to compounding (EIP-7251) | `0x0000BBdDc7CE488642fb579F8B00f3a590007251` | 0x01 credentials, active, not exiting or slashed |

The beacon chain silently ignores a request that breaks a rule, and the fee is lost. So the rules are checked when the page shows a validator, when the owner reviews the request, and once more right before the wallet opens. Afterwards the page follows the request: in a block, accepted by the beacon chain (never concluded from the receipt alone), paid out.

It does not exit validators, merge them, top them up or set a withdrawal address. Validators whose withdrawal address is a contract (Rocket Pool, Lido, a Safe) are shown without buttons.

## Safety

- **An amount of 0 means "exit the validator"** to the network. It is refused when the amount is typed (`AVADO-Client-UI/src/apps/actions/lib/amount.ts`), when the transaction is built (`build/backend/src/rules.ts`) and when the page checks the finished transaction (`lib/verifyTx.ts`).
- The backend builds the transaction, the page decodes it with code of its own and compares it with what the owner chose. If one byte differs, the wallet is never opened.
- The package has no keys, no volume and no state. It only reads: the beacon node, the execution client, and the public keys in the keymanager API of the clients. It answers only GET requests that are addressed to the box and come from its own page.
- Nothing leaves the box. The transaction is sent by the owner's wallet.

## How it is built

- `build/backend`: Node 22, TypeScript, no runtime dependencies. `GET /api/status`, `/api/validators`, `/api/prepare`, `/api/follow`, `/api/health`, and the page.
- The page is the Validator Actions app of [AVADO-Client-UI](https://github.com/AvadoDServer/AVADO-Client-UI) (`yarn build:actions`), built in `build/Dockerfile` from the commit in `CLIENT_UI_VERSION`.

## Tests

- Backend: `cd build/backend && yarn install --frozen-lockfile && yarn lint && yarn test`. The same runs in the image build, with the page's own tests.
- Local network: `test/devnet/up.sh` starts a private Ethereum network in Docker with Geth, Teku, Nimbus, Lighthouse and Prysm, and validators of every kind. Point the backend at it with `CHAIN_ID`, `BEACON_URL` and `EXECUTION_URL` (addresses in `test/devnet/env.json`). `test/devnet/down.sh` removes it. Its keys are public test keys.

## Release

A pull request builds the package; merging it (a merge commit, not a squash) releases that build. To change the page, merge it in AVADO-Client-UI first and put its commit in `CLIENT_UI_VERSION`.

## Licence

[GNU General Public License v3.0](LICENSE)
