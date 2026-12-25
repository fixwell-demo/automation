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

# The workflows that not every installation runs: without its group of variables one is imported,
# but not published, as n8n would show a trigger that cannot work as active.
MAILBOX_WORKFLOW_ID=fixwellMailbox001
REPORT_WORKFLOW_ID=fixwellReport0001

# "<id> <group>" of each, the group as build-credentials.cjs names it.
GATED_WORKFLOWS="$MAILBOX_WORKFLOW_ID mailbox
$REPORT_WORKFLOW_ID google"

# What the group $1 configures.
group_subject() {
  case $1 in
    mailbox) echo 'a mailbox' ;;
    google) echo 'a Google sheet' ;;
  esac
}

left_out_line() {
  case $1 in
    mailbox) echo 'not published: Mailbox intake (no mailbox configured)' ;;
    google) echo 'not published: Nightly report (no Google sheet configured)' ;;
  esac
}

# Takes the ids, one per line, and the name of a command that prints "yes" or "no" for a group:
# whether it is configured. Asks only for the gated workflows among the ids.
# Sets $published to the ids to publish and $left_out to the lines to print for the others, each
# ending in a newline. Any other answer: returns 1, with the reason in $unclear.
# shellcheck disable=SC2034 # the variables are read by the scripts that source this file
select_published() {
  published=$1
  left_out=''
  unclear=''
  while read -r id group; do
    printf '%s\n' "$1" | grep -qxF "$id" || continue
    # Closed, or the command would read the rest of the list below.
    answer=$("$2" "$group" </dev/null) || answer=''
    case $answer in
      yes) ;;
      no)
        published=$(printf '%s\n' "$published" | { grep -vxF "$id" || true; })
        left_out="$left_out$(left_out_line "$group")
"
        ;;
      *)
        unclear="could not tell whether $(group_subject "$group") is configured"
        return 1
        ;;
    esac
  done <<EOF
$GATED_WORKFLOWS
EOF
}

# Unpublishes every workflow that n8n has published and no workflow file holds: the import leaves
# such a workflow as it was. A file that is present but not published is not one of them. Takes the
# ids of the files, one per line; needs n8n_cli. Call it between the import and the publishing.
# On a failure: returns 1, with the reason in $problem.
# shellcheck disable=SC2034 # $problem is read by the scripts that source this file
unpublish_stale() {
  output=$(n8n_cli list:workflow --active=true --onlyId) || {
    problem="listing the active workflows failed:
$output"
    return 1
  }
  # The CLI mixes log lines, which have spaces, into the list. An id can have been chosen by hand,
  # so it is not held to the form of the ids n8n makes.
  # Assumes that n8n 3.7.6 prints one id per line here and nothing else that matches this pattern.
  for stale in $(printf '%s\n' "$output" | grep -E '^[A-Za-z0-9_-]+$' | grep -vxF "$1"); do
    output=$(n8n_cli unpublish:workflow --id="$stale") || {
      reason=''
      case $output in
        *"\"$stale\" not found"*)
          reason=' n8n has no workflow with this id: the list of active workflows may contain a line that is not an id.'
          ;;
      esac
      problem="unpublishing $stale failed:$reason
$output"
      return 1
    }
    printf 'unpublished: %s (not in the repository)\n' "$stale"
  done
}
