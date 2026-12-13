#!/usr/bin/env bash
# Build the Dinghy engine image and CLI from this checkout, then run a dinghy
# command in the project in the current directory using that CLI and image.
#
# Run it from the project's app home directory, for example:
#
#   cd /path/to/project
#   ~/github/dinghydev/dinghy/tasks/end-to-end-local-testing.sh render
#
# Nothing in the project is edited and nothing is installed into ~/.dinghy. The
# built CLI is run from this checkout, and the engine version is passed as an
# environment variable, which takes priority over the project's .dinghyrc.
#
# Stages:
#   1. Parse options
#   2. Preflight checks
#   3. Run check-projects, then build engine image and CLI (skipped with
#      --skip-build)
#   4. Resolve CLI and engine image
#   5. Run the built CLI in the project
#   6. Report project changes
#   7. Save or compare the project's output folder (with --save-output or
#      --compare-output)

set -euo pipefail

engine_repo=dinghydev/dinghy

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

usage() {
  cat <<'EOF'
Usage: end-to-end-local-testing.sh [options] [--] [dinghy args...]

Run from the app home directory of the project to test. Builds the engine
image and the CLI from this dinghy checkout, then runs `dinghy <args>` with
that CLI in the current directory. Default args: info --engine-command

Options:
  --skip-build            Skip the build and use the CLI and engine version
                          remembered from the last run of this script that
                          built
  --skip-checks           Do not run check-projects before the build. It takes
                          a while and formats code and regenerates docs in
                          place.
  --save-output DIR       After the run, copy the project's output folder to
                          DIR, replacing what is there
  --compare-output DIR    After the run, compare the project's output folder
                          with DIR (saved earlier with --save-output) and fail
                          if they differ
  --help                  Show this help

Terraform working files (.terraform, .terraform.lock.hcl, tf.plan*) are left
out when saving and comparing output, as render does not write them.

Put -- before dinghy args that start with a dash, for example: -- -h

The built CLI and its engine version are remembered in
<repo>/build/end-to-end-local-testing/.

Environment:
  DINGHY_REPO   Path to the dinghy checkout
                (default: the parent folder of this script's folder)
EOF
}

log() { echo "==> $*" >&2; }
warn() { echo "WARNING: $*" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not found"; }

# ---------------------------------------------------------------------------
# Stage 1: Parse options
# ---------------------------------------------------------------------------

skip_build=false
skip_checks=false
save_output=""
compare_output=""
while [ $# -gt 0 ]; do
  case "$1" in
    --help) usage; exit 0 ;;
    --skip-build) skip_build=true; shift ;;
    --skip-checks) skip_checks=true; shift ;;
    --save-output)
      [ $# -ge 2 ] || die "--save-output needs a folder"
      save_output="$2"; shift 2 ;;
    --compare-output)
      [ $# -ge 2 ] || die "--compare-output needs a folder"
      compare_output="$2"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ $# -gt 0 ]; then
  dinghy_args=("$@")
else
  dinghy_args=(info --engine-command)
fi

# ---------------------------------------------------------------------------
# Stage 2: Preflight checks
# ---------------------------------------------------------------------------

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="${DINGHY_REPO:-$(cd "$script_dir/.." && pwd -P)}"
project="$(pwd -P)"

[ -d "$repo/tasks" ] && [ -d "$repo/cli" ] ||
  die "$repo is not a dinghy checkout (set DINGHY_REPO)"
# CI=true makes `docker build` push images.
[ "${CI:-}" != "true" ] || die "CI=true is set, unset it before running locally"

# Same platform names as cli/download/install.sh
case "$(uname -sm)" in
  "Darwin x86_64") target=x86_64-apple-darwin ;;
  "Darwin arm64") target=aarch64-apple-darwin ;;
  "Linux aarch64") target=aarch64-unknown-linux-gnu ;;
  "Linux x86_64") target=x86_64-unknown-linux-gnu ;;
  *) die "unsupported platform $(uname -sm)" ;;
esac

need docker
need jq
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"
if [ -n "$save_output" ]; then
  need rsync
fi
if [ -n "$compare_output" ]; then
  [ -d "$compare_output" ] || die "$compare_output not found, save it first with --save-output"
fi
if [ "$skip_build" = false ]; then
  need deno
  need zip
fi

# ---------------------------------------------------------------------------
# Stage 3: Run check-projects, then build engine image and CLI (skipped with
# --skip-build)
# ---------------------------------------------------------------------------

if [ "$skip_build" = false ]; then
  if [ "$skip_checks" = false ]; then
    log "Running check-projects"
    (cd "$repo/tasks" && deno task check-projects) || die "check-projects failed"
  fi
  log "Building engine image from $repo"
  (
    cd "$repo/tasks"
    deno task prepare-build
    deno run -A ../cli/src/index.ts docker build --repo "$engine_repo" --app-home ../
  )
  # The CLI is built after the image because it bakes in .versions.json.
  log "Building CLI for $target"
  (cd "$repo/tasks" && deno task "cli-build-$target")
fi

# ---------------------------------------------------------------------------
# Stage 4: Resolve CLI and engine image
# ---------------------------------------------------------------------------

# The CLI and engine version are remembered together, because .versions.json and
# build/cli are overwritten by every other build in the checkout.
state_dir="$repo/build/end-to-end-local-testing"

if [ "$skip_build" = true ]; then
  { [ -f "$state_dir/version" ] && [ -x "$state_dir/dinghy" ]; } ||
    die "no remembered build in $state_dir, run once without --skip-build"
  version="$(cat "$state_dir/version")"
  log "Using remembered build from $state_dir"
else
  [ -f "$repo/.versions.json" ] ||
    die "$repo/.versions.json not found after the build"
  version="$(jq -r .release "$repo/.versions.json")"
fi
{ [ -n "$version" ] && [ "$version" != null ]; } ||
  die "could not determine the engine version"

image="$engine_repo:engine-$version"
if ! docker image inspect "$image" >/dev/null 2>&1; then
  # The build skips images that already exist in the registry (for example a
  # commit that CI has released), so pull it in that case.
  log "Image $image not found locally, pulling it"
  docker pull "$image" >&2 ||
    die "image $image not found locally or remotely, run without --skip-build"
fi

if [ "$skip_build" = false ]; then
  built_cli="$repo/build/cli/$target/dinghy"
  [ -x "$built_cli" ] || die "$built_cli not found after the build"
  mkdir -p "$state_dir"
  cp "$built_cli" "$state_dir/dinghy"
  printf '%s\n' "$version" >"$state_dir/version"
  log "Remembered build in $state_dir"
fi
dinghy_bin="$state_dir/dinghy"

log "CLI: $dinghy_bin"
log "Engine image: $image (created $(docker image inspect -f '{{.Created}}' "$image"))"
log "Project: $project"

# ---------------------------------------------------------------------------
# Stage 5: Run the built CLI in the project
# ---------------------------------------------------------------------------

in_git=false
before=""
if git -C "$project" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  in_git=true
  before="$(git -C "$project" status --porcelain)"
fi

export DINGHY_ENGINE_VERSION="$version"
export DINGHY_ENGINE_REPO="$engine_repo"
export DINGHY_UPDATE_CHECK_SKIP=1
export APP_HOME="$project"

# Files in output/ newer than this marker were written by this run.
run_marker="$(mktemp)"
trap 'rm -f "$run_marker"' EXIT

log "Running: dinghy ${dinghy_args[*]}"
status=0
"$dinghy_bin" "${dinghy_args[@]}" || status=$?
log "dinghy exited with status $status"

# ---------------------------------------------------------------------------
# Stage 6: Report project changes
# ---------------------------------------------------------------------------

if [ "$in_git" = true ]; then
  after="$(git -C "$project" status --porcelain)"
  if [ "$before" = "$after" ]; then
    log "Project git status unchanged (ignored files such as output/ are not shown)"
  else
    warn "project git status changed during the run:"
    diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") >&2 || true
  fi
fi

# ---------------------------------------------------------------------------
# Stage 7: Save or compare the project's output folder (with --save-output or
# --compare-output)
# ---------------------------------------------------------------------------

output_excludes=(.terraform .terraform.lock.hcl 'tf.plan*')

if { [ -n "$save_output" ] || [ -n "$compare_output" ]; } && [ "$status" -ne 0 ]; then
  warn "dinghy failed, so output/ is not saved or compared"
  exit "$status"
fi

if [ -n "$save_output" ] || [ -n "$compare_output" ]; then
  [ -d "$project/output" ] || die "$project/output not found"
  if [ -z "$(find "$project/output" -type f -newer "$run_marker" -print -quit)" ]; then
    die "dinghy wrote nothing to output/, so there is nothing new to save or compare"
  fi
fi

if [ -n "$save_output" ]; then
  mkdir -p "$save_output"
  rsync -a --delete "${output_excludes[@]/#/--exclude=}" \
    "$project/output/" "$save_output/"
  log "Saved output to $save_output"
fi

if [ -n "$compare_output" ]; then
  if diff -r "${output_excludes[@]/#/--exclude=}" "$compare_output" "$project/output" >&2; then
    log "Output matches $compare_output"
  else
    warn "output differs from $compare_output"
    status=1
  fi
fi

exit "$status"
