#!/bin/bash
# Starts the devnet. Usage: ./up.sh [fulu|gloas]   (default fulu)
#   fulu   Electra and Fulu from genesis
#   gloas  the same, and Gloas/Amsterdam (Glamsterdam) at epoch GLOAS_EPOCH (default 2)
# Both can run at the same time: gloas uses its own ports (+1000), .run-gloas/ and env-gloas.json.
# INSTANCE=name PORT_OFFSET=2000 SUBNET=172.31.79 ./up.sh   starts one more, with env-name.json.
# Settings (environment): SLOT_MS, GLOAS_EPOCH, GENESIS_DELAY, CLIENTS="nimbus lighthouse prysm"
set -euo pipefail
cd "$(dirname "$0")"
VARIANT="${1:-fulu}"
FAR=18446744073709551615
case "$VARIANT" in
  fulu)  SLOT_MS="${SLOT_MS:-2000}"; GLOAS=$FAR; INSTANCE="${INSTANCE:-}"; OFF="${PORT_OFFSET:-0}"; SUBNET="${SUBNET:-172.31.77}" ;;
  gloas) SLOT_MS="${SLOT_MS:-3000}"; GLOAS="${GLOAS_EPOCH:-2}"; INSTANCE="${INSTANCE:-gloas}"; OFF="${PORT_OFFSET:-1000}"; SUBNET="${SUBNET:-172.31.78}" ;;
  *) echo "usage: $0 [fulu|gloas]" >&2; exit 2 ;;
esac
SUFFIX="${INSTANCE:+-$INSTANCE}"; PROJECT="va-devnet$SUFFIX"; RUN=".run$SUFFIX"; ENV_FILE="env$SUFFIX.json"
CLIENTS="${CLIENTS-nimbus lighthouse prysm}"
GENESIS_DELAY="${GENESIS_DELAY:-40}"
CHAIN_ID=3151908
GENERATOR=ethpandaops/ethereum-genesis-generator:6.2.13
KEYTOOL=ethpandaops/eth2-val-tools:latest
export GETH_IMAGE="${GETH_IMAGE:-ethereum/client-go:v1.17.12}"
export TEKU_IMAGE="${TEKU_IMAGE:-consensys/teku:26.12.1}"
export NIMBUS_IMAGE="${NIMBUS_IMAGE:-statusim/nimbus-eth2:multiarch-v26.12.1}"
export LIGHTHOUSE_IMAGE="${LIGHTHOUSE_IMAGE:-sigp/lighthouse:v9.0.0}"
export PRYSM_IMAGE="${PRYSM_IMAGE:-offchainlabs/prysm-beacon-chain:v7.5.0}"

for t in docker node curl; do command -v $t >/dev/null || { echo "missing: $t" >&2; exit 1; }; done
if [ -n "$(docker ps -aq --filter label=com.docker.compose.project=$PROJECT)" ]; then
  echo "$PROJECT already exists. Run ./down.sh $INSTANCE first." >&2; exit 1
fi
rm -rf "$RUN" "$ENV_FILE"; mkdir -p $RUN/config $RUN/jwt $RUN/out

# Images that were not here before, so that ./down.sh --images removes only those.
for i in $GENERATOR $KEYTOOL $GETH_IMAGE $TEKU_IMAGE $NIMBUS_IMAGE $LIGHTHOUSE_IMAGE $PRYSM_IMAGE; do
  docker image inspect "$i" >/dev/null 2>&1 || { echo "pulling $i"; docker pull -q "$i" >/dev/null; echo "$i" >> .pulled-images; }
done

SLOT_MS=$SLOT_MS GLOAS=$GLOAS GENESIS_DELAY=$GENESIS_DELAY CHAIN_ID=$CHAIN_ID node lib/genesis-values.mjs > $RUN/config/values.env
MNEMONIC="$(node -p 'require("./groups.json").mnemonic')"
TOTAL="$(node -p 'require("./groups.json").groups.reduce((a,g)=>a+g.count,0)')"
FEE="$(node -p 'require("./groups.json").accounts.feeRecipient.address')"

echo "keys: $TOTAL"
docker run --rm -v "$PWD/$RUN/out:/out" --entrypoint /app/eth2-val-tools $KEYTOOL \
  keystores --insecure --prysm-pass password --out-loc /out/keys --source-mnemonic "$MNEMONIC" --source-min 0 --source-max "$TOTAL" >/dev/null
mv $RUN/out/keys $RUN/keys
# A new token on every start; the app must read it from env.json.
printf '0x%s' "$(node -p 'require("crypto").randomBytes(32).toString("hex")')" > $RUN/jwt/keymanager-token

echo "genesis ($VARIANT, ${SLOT_MS} ms slots)"
docker run --rm -v "$PWD/$RUN/config/values.env:/config/values.env:ro" -v "$PWD/$RUN/out:/data" $GENERATOR all > $RUN/genesis.log 2>&1 \
  || { tail -20 $RUN/genesis.log >&2; exit 1; }
mv $RUN/out/metadata $RUN/net; cp $RUN/out/jwt/jwtsecret $RUN/jwt/jwtsecret
echo 0 > $RUN/net/deposit_contract_block.txt; echo 0 > $RUN/net/deploy_block.txt

cat > $RUN/compose.env <<EOF
PROJECT=$PROJECT
SUBNET=$SUBNET
RUN=./$RUN
$(for p in 15051 15052 15053 15054 15055 18545 18546; do echo "PORTS_$p=$((p + OFF))"; done)
CHAIN_ID=$CHAIN_ID
FEE_RECIPIENT=$FEE
TEKU_ENR=
GETH_IMAGE=$GETH_IMAGE
TEKU_IMAGE=$TEKU_IMAGE
NIMBUS_IMAGE=$NIMBUS_IMAGE
LIGHTHOUSE_IMAGE=$LIGHTHOUSE_IMAGE
PRYSM_IMAGE=$PRYSM_IMAGE
EOF
DC="docker compose -p $PROJECT --env-file $RUN/compose.env"
$DC up -d --quiet-pull geth teku > $RUN/compose.log 2>&1 || { tail -5 $RUN/compose.log >&2; exit 1; }
ENR=""
for _ in $(seq 60); do
  ENR="$(curl -s -m 2 http://127.0.0.1:$((15051 + OFF))/eth/v1/node/identity | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data.enr)}catch{}})' || true)"
  [ -n "$ENR" ] && break; sleep 1
done
[ -n "$ENR" ] || { echo "Teku did not start:" >&2; $DC logs --tail 20 teku >&2; exit 1; }
sed -i.bak "s|^TEKU_ENR=.*|TEKU_ENR=$ENR|" $RUN/compose.env && rm -f $RUN/compose.env.bak
$DC up -d --quiet-pull teku-vc $CLIENTS > $RUN/compose.log 2>&1 || { tail -5 $RUN/compose.log >&2; exit 1; }
VARIANT=$VARIANT CLIENTS="$CLIENTS" OFFSET=$OFF PROJECT=$PROJECT RUN=$RUN ENV_FILE=$ENV_FILE node lib/write-env.mjs
