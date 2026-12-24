# Shared by scripts/import-workflows.sh, which sends it into the n8n container, and by the
# entrypoint of the deployed image (deploy/start.sh). POSIX sh, sourced or piped, never run.
# shellcheck shell=sh

# Prints "<file> <id>" for every workflow file in the directory $1.
list_ids() {
  for file in "$1"/*.json; do
    if [ ! -e "$file" ]; then
      echo "no .json file in $1" >&2
      exit 1
    fi
    # Two spaces of indent is the top level in the normalised format.
    id=$(sed -n 's/^  "id": "\([A-Za-z0-9]\{8,32\}\)",\{0,1\}$/\1/p' "$file")
    case $id in
      '' | *[!A-Za-z0-9]*)
        echo "$file: expected exactly one top-level \"id\" line" >&2
        exit 1
        ;;
    esac
    printf '%s %s\n' "$file" "$id"
  done
}

# The one workflow that not every installation runs: without a mailbox it is imported, but not
# published, as n8n would show a trigger that cannot connect as active.
MAILBOX_WORKFLOW_ID=fixwellMailbox001
# shellcheck disable=SC2034 # used by the scripts that source this file
MAILBOX_LEFT_OUT='not published: Mailbox intake (no mailbox configured)'

# Prints the ids of $1, one per line, that are to be published. $2 is what
# `build-credentials.cjs --has-mailbox` answered; any other value fails.
ids_to_publish() {
  case $2 in
    yes) printf '%s\n' "$1" ;;
    no) printf '%s\n' "$1" | { grep -vxF "$MAILBOX_WORKFLOW_ID" || true; } ;;
    *) return 1 ;;
  esac
}
