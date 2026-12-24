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
