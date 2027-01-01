#!/bin/sh
# Changes a Docker Compose installation between the current Tagvico and the Blood version.
# Run it in the folder that holds your Compose file:
#   /path/to/tagvico-ai/scripts/switch-version.sh blood    the Blood version (pre-alpha)
#   /path/to/tagvico-ai/scripts/switch-version.sh node     back to the current version
#   /path/to/tagvico-ai/scripts/switch-version.sh status
# Data, settings, port and address stay the same. Before going to Blood it copies the data and
# compares the copy. It reports success only after the new version answered; if anything goes
# wrong before that, the version that ran before runs again. What stays is one setting:
# docker-compose.blood.yml in COMPOSE_FILE in .env.
set -eu

service=tagvico-ai
patience=${TAGVICO_SWITCH_TIMEOUT:-180}
source=$(cd "$(dirname "$0")/.." && pwd)
overlay=docker-compose.blood.yml
[ "$source" = "$PWD" ] || overlay=$source/$overlay

refuse() { echo "$1 Nothing was changed." >&2; exit 1; }

# .env gets both settings in one step: the whole new file is written and checked next to it, and
# then takes its place at once. So .env is always either the old or the new one.
# Its name is a new one each time, and only this one file is ever deleted again.
settings=$(readlink -f .env 2>/dev/null) || settings=$PWD/.env
draft=
drop_draft() { [ -z "$draft" ] || rm -f "$draft"; draft=; }
others() { sed -e '/^COMPOSE_FILE=/d' -e '/^TAGVICO_SOURCE=/d' "$1"; }
holds() {
  one=$(sed -n 's/^COMPOSE_FILE=//p' "$1") && two=$(sed -n 's/^TAGVICO_SOURCE=//p' "$1") && [ "$one" = "$2" ] && [ "$two" = "$3" ]
}
access() { ls -ldn "$1" | awk '{ print $1, $3, $4 }'; }

# Writes the draft with these values of COMPOSE_FILE and TAGVICO_SOURCE; an empty one is left out.
# Every other line stays, and so do the owner and the permissions. Only when the last line has no end
# does it get one, because a setting follows it.
draft_settings() {
  [ ! -L "$settings" ] && { [ -f "$settings" ] || [ ! -e "$settings" ]; } || return 1
  draft=$(mktemp "$settings.XXXXXX") || return 1
  if [ -f "$settings" ]; then from=$settings; cp -p "$settings" "$draft" || return 1; else from=/dev/null; fi
  files_=$1 source_=$2 awk '!/^(COMPOSE_FILE|TAGVICO_SOURCE)=/ { print }
    END { if (ENVIRON["files_"] != "") print "COMPOSE_FILE=" ENVIRON["files_"]; if (ENVIRON["source_"] != "") print "TAGVICO_SOURCE=" ENVIRON["source_"] }' "$from" > "$draft" || return 1
  old_lines=$(others "$from") && new_lines=$(others "$draft") && [ "$old_lines" = "$new_lines" ] && holds "$draft" "$1" "$2" || return 1
  [ "$from" = /dev/null ] || { old_access=$(access "$settings") && new_access=$(access "$draft") && [ -n "$old_access" ] && [ "$old_access" = "$new_access" ]; }
}
[ -z "${COMPOSE_FILE:-}" ] || refuse "COMPOSE_FILE is set in this shell and would win over .env. Unset it first."
files=
if [ -e .env ]; then
  files=$(sed -n 's/^COMPOSE_FILE=//p' .env 2>/dev/null) || refuse "$PWD/.env could not be read."
  files=$(printf '%s\n' "$files" | tail -n 1 | tr -d "\"'")
fi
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
[ -n "$own" ] || refuse "There is no Compose file in $PWD. Run this in the folder of your Tagvico installation."

# Docker Compose for one of the two versions, whatever .env says.
for_version() {
  version=$1
  shift
  if [ "$version" = blood ]; then COMPOSE_FILE="$own:$overlay" TAGVICO_SOURCE="$source" docker compose "$@"; else COMPOSE_FILE="$own" docker compose "$@"; fi
}
name_of() { if [ "$1" = blood ]; then echo "the Blood version (pre-alpha)"; else echo "the current version"; fi; }
container() { for_version "$1" ps -aq "$service"; }

# The data folder of a container, understood the way both versions understand TAGVICO_DATA_DIR:
# without spaces at the ends, from the working folder, and "data" when it is empty.
folder_of() {
  docker inspect -f '{{.Config.WorkingDir}}{{range .Config.Env}}{{println}}{{.}}{{end}}' "$1" | awk '
    NR == 1 { at = $0; next }
    sub(/^TAGVICO_DATA_DIR=/, "") { gsub(/^[[:space:]]+|[[:space:]]+$/, ""); dir = $0 }
    END {
      if (dir == "") dir = "data"
      if (dir !~ /^\//) dir = at "/" dir
      count = split(dir, parts, "/")
      for (i = 1; i <= count; i++) {
        if (parts[i] == "..") { if (kept > 0) kept-- } else if (parts[i] != "" && parts[i] != ".") names[++kept] = parts[i]
      }
      for (i = 1; i <= kept; i++) whole = whole "/" names[i]
      if (NR > 0) print (whole == "" ? "/" : whole)
    }'
}
# Where that folder really is: "volume <name>" or "bind <path>"; empty when it is on neither.
storage() {
  inside=$(folder_of "$1") && [ -n "$inside" ] || return 1
  docker inspect -f '{{range .Mounts}}{{.Destination}}|{{.Type}} {{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{println}}{{end}}' "$1" |
    inside=$inside awk 'index($0, ENVIRON["inside"] "|") == 1 { print substr($0, length(ENVIRON["inside"]) + 2) }'
}

# Waits until the right version answers inside its container. Gives up early when it keeps ending.
healthy() {
  end=$(($(date +%s) + patience))
  while [ "$(date +%s)" -lt "$end" ]; do
    at=$(container "$1") || at=
    if [ -n "$at" ]; then
      answer=$(docker exec "$at" sh -c 'curl -fsS -m 5 "http://localhost:${TAGVICO_AI_PORT:-${PORT:-3000}}/health"' 2>/dev/null) || answer=
      case "$answer" in *'"engine":"blood"'*) speaks=blood ;; *'"status":"healthy"'*) speaks=node ;; *) speaks= ;; esac
      [ "$speaks" != "$1" ] || return 0
      [ "$(docker inspect -f '{{.RestartCount}}' "$at" 2>/dev/null || echo 0)" -lt 3 ] || return 1
    fi
    sleep 2
  done
  return 1
}

# Puts back what was there before, says how that went, and ends.
undo() {
  trap '' INT TERM HUP
  set +e
  echo "$1 Going back to $(name_of "$now")." >&2
  [ -z "${copying:-}" ] || rm -rf "$copying"
  drop_draft
  case "$before" in
    running)
      if for_version "$now" up -d "$service" >&2 && healthy "$now"; then
        echo "$(name_of "$now") runs again. Your settings were not changed." >&2
      else
        echo "It did not start again. Look at: docker compose logs $service" >&2
      fi
      ;;
    stopped) for_version "$now" up --no-start "$service" >&2; echo "It was stopped before, so it stays stopped. Your settings were not changed." >&2 ;;
    none) for_version "$now" rm -sf "$service" >&2; echo "It had no container before, so none is left. Your data and settings were not changed." >&2 ;;
  esac
  [ -z "${copy:-}" ] || echo "The copy of your data is in $PWD/$copy." >&2
  exit 1
}

# Sets "why" to the reason if the current version must not go on from here. Versions after 3.5.1 wait
# for the answer about a new Paperless address as Blood does, and refuse what was made for an earlier
# Paperless. An older one would do neither.
too_old() {
  why=
  says=$(for_version blood run --rm --no-deps -T --entrypoint timeout "$service" 30 ./tagvico paperless-connection 2>/dev/null) || says=
  case "$says" in
    *"paperless-connection: ok"*"retired-credentials: still-set"*) why=$still_set ;;
    *"paperless-connection: ok"* | *"paperless-connection: none"*) return 1 ;;
    *) why=$unanswered ;;
  esac
  ! for_version node run --rm --no-deps -T --entrypoint sh "$service" -c 'grep -q assertSameConnection dist/services/paperlessConnection.js && [ -f dist/services/retiredCredentials.js ]' >/dev/null 2>&1
}
update="update the current version to one newer than 3.5.1, for example with: COMPOSE_FILE='$own' docker compose pull $service."
unanswered="The Paperless address was changed, and nobody has said yet whether it is still the same Paperless. The current version you would go back to is too old to wait for that answer, so it would write to the wrong documents. Do one of these first: open Tagvico and answer the question there; or set the old Paperless address again; or $update"
still_set="The settings of your container (API_KEY, or the accounts of the bots) still hold a key or token that was made for an earlier Paperless. The current version you would go back to is too old to refuse it, so it would open the new Paperless to whoever has it. Do one of these first: change it in your Compose file or .env; or $update"

change_to() {
  target=$1
  # A list Compose would find by itself needs no setting.
  if [ "$target" = blood ]; then
    keep=$own:$overlay
    if [ "$source" = "$PWD" ]; then from_source=; else from_source=$source; fi
  else
    from_source=
    case "$own" in *:*) keep=$own ;; compose.y*ml | docker-compose.y*ml) keep= ;; *) keep=$own ;; esac
  fi
  for_version node config -q && for_version blood config -q || refuse "Docker Compose cannot use these files."
  # Two changes at the same time would take the container away from each other.
  if command -v flock >/dev/null 2>&1; then
    [ -r "${own%%:*}" ] || refuse "The Compose file ${own%%:*} could not be read."
    exec 9< "${own%%:*}"
    flock -n -E 75 9 2>/dev/null || [ $? != 75 ] || refuse "Somebody is changing the version right now."
  fi
  id=$(container "$now") || refuse "Docker could not say whether Tagvico runs."
  case "$id" in *"
"*) refuse "There is more than one $service container." ;; esac
  # Better now than after Tagvico was stopped.
  trap 'drop_draft; exit 1' INT TERM HUP
  draft_settings "$keep" "$from_source" || { drop_draft; refuse "The setting in $settings could not be prepared. You need to be its owner and to have some free disk space."; }
  drop_draft
  trap - INT TERM HUP
  if [ "$target" = node ] && too_old; then refuse "$why"; fi
  # This takes minutes the first time, and Tagvico goes on running meanwhile.
  [ "$target" = node ] || for_version blood build "$service" || refuse "The Blood version could not be built."

  if [ -z "$id" ]; then before=none
  else
    up=$(docker inspect -f '{{.State.Running}}' "$id") || refuse "Docker could not say whether Tagvico runs."
    if [ "$up" = true ]; then before=running; else before=stopped; fi
  fi
  trap 'undo "The change was interrupted."' INT TERM HUP
  # Without a container, for example after "docker compose down", one is made but not started. It
  # shows which volume the data is on, whatever that is called.
  if [ "$before" = none ]; then
    for_version "$now" up --no-start --no-deps "$service" || undo "The place of your data could not be found."
    id=$(container "$now") && [ -n "$id" ] || undo "The place of your data could not be found."
  fi
  folder=$(folder_of "$id") || folder=
  place=$(storage "$id") || place=
  [ -n "$place" ] || undo "The data folder $folder is not on a volume of its own, so it could get lost."
  [ "$before" != running ] || for_version "$now" stop "$service" || undo "Tagvico could not be stopped."
  # Somebody may have changed the address until it stopped.
  if [ "$target" = node ] && too_old; then undo "$why"; fi

  if [ "$target" = blood ]; then
    copying=$(mktemp -d "tagvico-backup-$(date +%Y%m%d-%H%M%S)-XXXXXX") || { copying=; undo "The folder for a copy of your data could not be made."; }
    (umask 077 && docker cp "$id:$folder" - > "$copying/data.tar") || undo "Your data could not be copied."
    names=$(tar -tf "$copying/data.tar" 2>/dev/null) || undo "The copy of your data is not complete."
    printf '%s\n' "$names" | grep -q '/documents\.db$' || undo "There is no Tagvico data on $place. Start the current version once, or run this in the folder of your installation."
    docker cp "$id:$folder" - 2>/dev/null | cmp -s - "$copying/data.tar" || undo "The copy of your data is not the same as your data."
    copy=$copying
    copying=
    echo "Your data was copied to $PWD/$copy/data.tar and compared. It contains your keys; keep it private."
  fi

  for_version "$target" up --no-start "$service" || undo "$(name_of "$target") could not be prepared."
  id=$(container "$target") && [ -n "$id" ] || undo "$(name_of "$target") could not be prepared."
  [ "$(storage "$id")" = "$place" ] || undo "$(name_of "$target") would not use the same data."
  for_version "$target" up -d "$service" || undo "$(name_of "$target") did not start."
  if ! healthy "$target"; then
    echo "Its last lines:" >&2
    for_version "$target" logs --no-log-prefix --tail 8 "$service" >&2 || true
    undo "$(name_of "$target") did not answer."
  fi

  draft_settings "$keep" "$from_source" || undo "The setting in .env could not be prepared."
  trap '' INT TERM HUP
  mv -f "$draft" "$settings" || holds "$settings" "$keep" "$from_source" || undo "The setting in .env could not be saved."
  drop_draft
  trap - INT TERM HUP
}

case "${1:-status}" in
  status)
    echo "This installation is set to: $now"
    ;;
  blood | node)
    if [ "$now" = "$1" ]; then echo "Already set to $1. Start it with: docker compose up -d"; exit 0; fi
    change_to "$1"
    echo "Tagvico now runs $(name_of "$1"), and it answers."
    [ "$1" = node ] || cat <<END
It only reads for now. Open Tagvico and confirm there that no other Tagvico works on the same
Paperless: this version cannot find that out by itself.
Back: $0 node
END
    ;;
  *)
    echo "Use: $0 blood | node | status" >&2
    exit 2
    ;;
esac
