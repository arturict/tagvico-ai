#!/bin/sh
# Changes a Docker Compose installation between the current Tagvico and the Blood version.
# Run it in the folder that holds your Compose file:
#   /path/to/tagvico-ai/scripts/switch-version.sh blood    the Blood version (pre-alpha)
#   /path/to/tagvico-ai/scripts/switch-version.sh node     back to the current version
#   /path/to/tagvico-ai/scripts/switch-version.sh status
# It only adds or removes docker-compose.blood.yml in COMPOSE_FILE in .env. Data, settings, port
# and address stay the same. Before going to Blood it copies the data folder.
set -eu

source=$(cd "$(dirname "$0")/.." && pwd)
overlay=docker-compose.blood.yml
[ "$source" = "$PWD" ] || overlay=$source/$overlay

saved() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"'" || true; }
# Replaces one setting of .env and keeps every other line and the file's permissions.
save() {
  touch .env
  rest=$(grep -v "^$1=" .env || true)
  { [ -z "$rest" ] || printf '%s\n' "$rest"; [ -z "$2" ] || printf '%s=%s\n' "$1" "$2"; } > .env.switch
  cat .env.switch > .env
  rm -f .env.switch
}

if [ -n "${COMPOSE_FILE:-}" ]; then
  echo "COMPOSE_FILE is set in this shell and would win over .env. Unset it first." >&2
  exit 1
fi
files=$(saved COMPOSE_FILE)
own=$(printf '%s' "$files" | tr ':' '\n' | grep -v 'docker-compose\.blood\.yml$' | paste -sd: -)
if [ "$own" = "$files" ]; then now=node; else now=blood; fi

if [ -z "$own" ]; then
  # What Compose picks by itself, because COMPOSE_FILE turns that off.
  for name in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do
    [ -f "$name" ] || continue
    own=$name
    stem=${name%.*}
    for extra in "$stem.override.yml" "$stem.override.yaml"; do [ ! -f "$extra" ] || { own=$own:$extra; break; }; done
    break
  done
fi
if [ -z "$own" ]; then echo "There is no Compose file in $PWD. Run this in the folder of your Tagvico installation." >&2; exit 1; fi

case "${1:-status}" in
  status)
    echo "This installation is set to: $now"
    ;;
  blood)
    [ "$now" = node ] || { echo "Already set to blood."; exit 0; }
    if [ -n "$(docker compose ps -aq tagvico-ai 2>/dev/null)" ]; then
      docker compose stop tagvico-ai
      copy=tagvico-backup-$(date +%Y%m%d-%H%M%S)
      (umask 077 && mkdir "$copy")
      docker compose cp tagvico-ai:/app/data "$copy/"
      echo "Your data was copied to $PWD/$copy. It contains your keys; keep it private."
    fi
    save COMPOSE_FILE "$own:$overlay"
    [ "$source" = "$PWD" ] || save TAGVICO_SOURCE "$source"
    if ! docker compose up -d --build tagvico-ai; then
      echo "The Blood version did not start. Going back to the current version." >&2
      save COMPOSE_FILE "$files"
      save TAGVICO_SOURCE ""
      docker compose up -d tagvico-ai
      exit 1
    fi
    echo "Tagvico now runs the Blood version (pre-alpha). Back: $0 node"
    ;;
  node)
    [ "$now" = blood ] || { echo "Already set to node."; exit 0; }
    # A list Compose would find by itself needs no setting.
    case "$own" in *:*) save COMPOSE_FILE "$own" ;; compose.y*ml|docker-compose.y*ml) save COMPOSE_FILE "" ;; *) save COMPOSE_FILE "$own" ;; esac
    save TAGVICO_SOURCE ""
    docker compose up -d tagvico-ai
    echo "Tagvico now runs the current version."
    ;;
  *)
    echo "Use: $0 blood | node | status" >&2
    exit 2
    ;;
esac
