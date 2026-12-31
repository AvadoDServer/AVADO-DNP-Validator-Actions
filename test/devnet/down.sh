#!/bin/bash
# Removes what up.sh created: containers, volumes, networks, .run*/ and env*.json.
#   ./down.sh          every devnet of this folder
#   ./down.sh fulu     only the default one; ./down.sh gloas only that one (or another INSTANCE name)
#   ./down.sh --images everything, and the images that up.sh had to download
set -euo pipefail
cd "$(dirname "$0")"
one() {
  local P=label=com.docker.compose.project=va-devnet$1 ids vols nets
  ids="$(docker ps -aq --filter $P)"; [ -z "$ids" ] || docker rm -f -v $ids >/dev/null
  vols="$(docker volume ls -q --filter $P)"; [ -z "$vols" ] || docker volume rm $vols >/dev/null
  nets="$(docker network ls -q --filter $P)"; [ -z "$nets" ] || docker network rm $nets >/dev/null
  rm -rf ".run$1" "env$1.json"; echo "va-devnet$1 removed"
}
case "${1:-all}" in
  all|--images)
    names="$( (ls -d .run* 2>/dev/null | sed 's/^\.run//'; docker ps -a --format '{{.Label "com.docker.compose.project"}}' | grep '^va-devnet' | sed 's/^va-devnet//') | sort -u)"
    [ -n "$names" ] && while IFS= read -r n; do one "$n"; done <<< "$names" || one "" ;;
  fulu) one "" ;;
  *) one "-$1" ;;
esac
if [ "${1:-}" = "--images" ] && [ -f .pulled-images ]; then
  while read -r i; do docker image rm "$i" >/dev/null && echo "removed $i"; done < .pulled-images; rm -f .pulled-images
fi
