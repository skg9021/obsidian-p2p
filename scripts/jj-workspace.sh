#!/usr/bin/env bash
set -euo pipefail

# Manage isolated jj workspaces inside .workspaces/ for parallel chat threads.
# Usage:
#   scripts/jj-workspace.sh create <slug> [--base <rev>] [--prefix <feat|fix|chore|...>]
#   scripts/jj-workspace.sh delete <name>
#   scripts/jj-workspace.sh list
#   scripts/jj-workspace.sh prune

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACES_DIR="$REPO_ROOT/.workspaces"

die() {
  echo "error: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  scripts/jj-workspace.sh create <slug> [--base <rev>] [--prefix <feat|fix|chore>]
  scripts/jj-workspace.sh delete <name>
  scripts/jj-workspace.sh list
  scripts/jj-workspace.sh prune

Commands:
  create   Create a new jj workspace in .workspaces/<name>, symlink node_modules,
           and create a dedicated bookmark (default: feat/<slug>, base: main).
  delete   Forget the jj workspace and remove .workspaces/<name>.
  list     List active jj workspaces and .workspaces/ directories.
  prune    Forget and remove workspaces whose bookmarks are merged into main@origin
           or have merged GitHub PRs (when gh is available).
EOF
}

require_jj() {
  command -v jj >/dev/null 2>&1 || die "jj is not installed or not in PATH"
  [[ -d "$REPO_ROOT/.jj" ]] || die "no .jj directory found in $REPO_ROOT"
}

validate_slug() {
  local val="$1"
  [[ -n "$val" ]] || die "slug/name cannot be empty"
  [[ "$val" != *".."* ]] || die "invalid slug/name '$val': must not contain '..'"
  [[ "$val" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || die "invalid slug/name '$val'"
}

cmd_create() {
  require_jj
  local raw_slug=""
  local base_rev="main"
  local prefix="feat"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --base)
        [[ $# -ge 2 ]] || die "--base requires a value"
        base_rev="$2"
        shift 2
        ;;
      --prefix)
        [[ $# -ge 2 ]] || die "--prefix requires a value"
        prefix="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "unknown option: $1"
        ;;
      *)
        [[ -z "$raw_slug" ]] || die "unexpected extra argument: $1"
        raw_slug="$1"
        shift
        ;;
    esac
  done

  validate_slug "$raw_slug"

  local bookmark ws_name
  if [[ "$raw_slug" == */* ]]; then
    bookmark="$raw_slug"
    ws_name="${raw_slug//\//-}"
  else
    bookmark="${prefix}/${raw_slug}"
    ws_name="$raw_slug"
  fi

  local ws_dir="$WORKSPACES_DIR/$ws_name"
  [[ ! -e "$ws_dir" ]] || die "workspace directory already exists: $ws_dir"

  mkdir -p "$WORKSPACES_DIR"

  # Fallback to main@origin if local 'main' bookmark does not exist
  if [[ "$base_rev" == "main" ]]; then
    if ! jj -R "$REPO_ROOT" log -r "main" --no-graph -T 'change_id' >/dev/null 2>&1; then
      base_rev="main@origin"
    fi
  fi

  # Ensure node_modules (including symlink) and .workspaces/ are locally excluded
  # even when branching from commits that still have 'node_modules/' with a trailing slash.
  local common_git_dir
  if common_git_dir="$(git -C "$REPO_ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
    [[ "$common_git_dir" = /* ]] || common_git_dir="$REPO_ROOT/$common_git_dir"
    local exclude_file="$common_git_dir/info/exclude"
    mkdir -p "$(dirname "$exclude_file")"
    touch "$exclude_file"
    grep -qxF "node_modules" "$exclude_file" || echo "node_modules" >> "$exclude_file"
    grep -qxF ".workspaces/" "$exclude_file" || echo ".workspaces/" >> "$exclude_file"
  fi

  jj -R "$REPO_ROOT" workspace add "$ws_dir" --name "$ws_name" -r "$base_rev"

  if [[ -d "$REPO_ROOT/node_modules" && ! -e "$ws_dir/node_modules" ]]; then
    ln -s "$REPO_ROOT/node_modules" "$ws_dir/node_modules"
  fi

  if jj -R "$ws_dir" bookmark list "$bookmark" 2>/dev/null | grep -q "^${bookmark}:"; then
    jj -R "$ws_dir" bookmark set "$bookmark" -r @
  else
    jj -R "$ws_dir" bookmark create "$bookmark" -r @
  fi

  cat <<EOF
Created jj workspace:
  Name:      $ws_name
  Path:      $ws_dir
  Bookmark:  $bookmark
  Base:      $base_rev

Next steps:
  1. Work inside: $ws_dir
  2. Describe:    jj -R "$ws_dir" describe -m "<type>: <summary>"
  3. Push:        jj -R "$ws_dir" git push -b "$bookmark"
  4. Open PR:     gh pr create --base "${base_rev%@origin}" --head "$bookmark" --title "..." --body "..."
  5. Cleanup:     scripts/jj-workspace.sh delete "$ws_name"
EOF
}

cmd_delete() {
  require_jj
  local ws_name="${1:-}"
  validate_slug "$ws_name"
  ws_name="${ws_name//\//-}"

  local ws_dir="$WORKSPACES_DIR/$ws_name"

  if jj -R "$REPO_ROOT" workspace list 2>/dev/null | grep -q "^${ws_name}:"; then
    jj -R "$REPO_ROOT" workspace forget "$ws_name"
    echo "Forgot jj workspace: $ws_name"
  else
    echo "Note: jj workspace '$ws_name' was not registered in jj."
  fi

  if [[ -e "$ws_dir" ]]; then
    if [[ -L "$ws_dir/node_modules" ]]; then
      rm -f "$ws_dir/node_modules"
    fi
    rm -rf "$ws_dir"
    echo "Removed directory: $ws_dir"
  else
    echo "Note: directory not found: $ws_dir"
  fi
}

cmd_list() {
  require_jj
  echo "=== jj workspaces ==="
  jj -R "$REPO_ROOT" workspace list
  echo ""
  echo "=== .workspaces/ directories ==="
  if [[ -d "$WORKSPACES_DIR" ]]; then
    ls -1A "$WORKSPACES_DIR" || true
  else
    echo "(none)"
  fi
}

cmd_prune() {
  require_jj
  [[ -d "$WORKSPACES_DIR" ]] || { echo "No .workspaces/ directory to prune."; exit 0; }

  jj -R "$REPO_ROOT" git fetch >/dev/null 2>&1 || true

  local pruned=0
  for ws_dir in "$WORKSPACES_DIR"/*; do
    [[ -d "$ws_dir" ]] || continue
    local ws_name
    ws_name="$(basename "$ws_dir")"

    local bookmarks
    bookmarks="$(jj -R "$ws_dir" log -r '@' --no-graph -T 'local_bookmarks.map(|b| b.name()).join(" ")' 2>/dev/null || true)"

    local should_prune=0
    for bm in $bookmarks; do
      # Check if bookmark commit is an ancestor of main@origin
      if jj -R "$REPO_ROOT" log -r "${bm} & ::main@origin" --no-graph -T 'change_id' 2>/dev/null | grep -q .; then
        should_prune=1
        break
      fi
      # Check if GitHub PR for this bookmark is merged (handles squash-merges)
      if command -v gh >/dev/null 2>&1; then
        local merged_count
        merged_count="$(gh pr list --head "$bm" --state merged --json number --jq 'length' 2>/dev/null || echo 0)"
        if [[ "$merged_count" -gt 0 ]]; then
          should_prune=1
          break
        fi
      fi
    done

    if [[ "$should_prune" -eq 1 ]]; then
      echo "Pruning merged workspace: $ws_name (bookmarks: $bookmarks)"
      cmd_delete "$ws_name"
      pruned=$((pruned + 1))
    fi
  done

  echo "Pruned $pruned workspace(s)."
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    create) cmd_create "$@" ;;
    delete) cmd_delete "$@" ;;
    list)   cmd_list "$@" ;;
    prune)  cmd_prune "$@" ;;
    -h|--help|"")
      usage
      exit 0
      ;;
    *)
      die "unknown command: $cmd (use create, delete, list, or prune)"
      ;;
  esac
}

main "$@"
