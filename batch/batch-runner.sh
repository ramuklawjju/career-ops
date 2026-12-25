#!/usr/bin/env bash
set -euo pipefail

# career-ops batch runner — standalone orchestrator for claude -p workers
# Reads batch-input.tsv, delegates each offer to a claude -p worker,
# tracks state in batch-state.tsv for resumability.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BATCH_DIR="$SCRIPT_DIR"
INPUT_FILE="$BATCH_DIR/batch-input.tsv"
STATE_FILE="$BATCH_DIR/batch-state.tsv"
PROMPT_FILE="$BATCH_DIR/batch-prompt.md"
LOGS_DIR="$BATCH_DIR/logs"
TRACKER_DIR="$BATCH_DIR/tracker-additions"
REPORTS_DIR="$PROJECT_DIR/reports"
LOCK_FILE="$BATCH_DIR/batch-runner.pid"
STATE_LOCK="$BATCH_DIR/.state.lock"

# Defaults
PARALLEL=1
DRY_RUN=false
RETRY_FAILED=false
START_FROM=0
MAX_RETRIES=2
SKIP_PERMISSIONS=false

# What a worker may do without asking. Job pages are untrusted text, so a worker
# gets no general shell and can only write reports, PDFs and tracker lines.
WORKER_TOOLS=(
  "Read" "Glob" "Grep" "WebSearch" "WebFetch"
  "Edit(./reports/**)" "Edit(./output/**)" "Edit(./batch/tracker-additions/**)"
  "Bash(node generate-pdf.mjs *)"
)

usage() {
  cat <<'USAGE'
career-ops batch runner — process job offers in batch via claude -p workers
Uses your default Claude model (Claude Max subscription).

Usage: batch-runner.sh [OPTIONS]

Options:
  --parallel N         Number of parallel workers (default: 1)
  --dry-run            Show what would be processed, don't execute
  --retry-failed       Only retry offers marked as "failed" in state
  --start-from N       Start from offer ID N (skip earlier IDs)
  --max-retries N      Max retry attempts per offer (default: 2)
  --skip-permissions   Run workers with --dangerously-skip-permissions. Job pages
                       are untrusted, so use this only in a disposable sandbox.
  -h, --help           Show this help

Files:
  batch-input.tsv      Input offers (id, url, source, notes)
  batch-state.tsv      Processing state (auto-managed)
  batch-prompt.md      Prompt template for workers
  logs/                Per-offer logs
  tracker-additions/   Tracker lines for post-batch merge

Examples:
  # Dry run to see pending offers
  ./batch-runner.sh --dry-run

  # Process all pending
  ./batch-runner.sh

  # Retry only failed offers
  ./batch-runner.sh --retry-failed

  # Process 2 at a time starting from ID 10
  ./batch-runner.sh --parallel 2 --start-from 10
USAGE
}

need_number() {
  if [[ ! "${2:-}" =~ ^[0-9]+$ ]]; then
    echo "ERROR: $1 needs a whole number"
    exit 1
  fi
}

# Parse arguments
while [[ $# -gt 0 ]]; do
  case "$1" in
    --parallel) need_number "$1" "${2:-}"; PARALLEL=$((10#$2)); shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    --retry-failed) RETRY_FAILED=true; shift ;;
    --start-from) need_number "$1" "${2:-}"; START_FROM=$((10#$2)); shift 2 ;;
    --max-retries) need_number "$1" "${2:-}"; MAX_RETRIES=$((10#$2)); shift 2 ;;
    --skip-permissions) SKIP_PERMISSIONS=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1"; usage; exit 1 ;;
  esac
done

# Lock file to prevent double execution
acquire_lock() {
  if [[ -f "$LOCK_FILE" ]]; then
    local old_pid
    old_pid=$(cat "$LOCK_FILE")
    if kill -0 "$old_pid" 2>/dev/null; then
      echo "ERROR: Another batch-runner is already running (PID $old_pid)"
      echo "If this is stale, remove $LOCK_FILE"
      exit 1
    else
      echo "WARN: Stale lock file found (PID $old_pid not running). Removing."
      rm -f "$LOCK_FILE"
    fi
  fi
  if ! (set -o noclobber; echo $$ > "$LOCK_FILE") 2>/dev/null; then
    echo "ERROR: Another batch-runner has just started"
    exit 1
  fi
  # Only the owner of the lock may remove it, so set the trap after taking it
  trap release_lock EXIT
  rmdir "$STATE_LOCK" 2>/dev/null || true
}

release_lock() {
  rm -f "$LOCK_FILE"
}

# Serialize access to the state file between parallel workers.
# mkdir is atomic everywhere; flock does not exist on macOS.
lock_state() {
  local tries=0
  until mkdir "$STATE_LOCK" 2>/dev/null; do
    tries=$((tries + 1))
    if (( tries > 600 )); then
      echo "ERROR: Could not lock the state file. Remove $STATE_LOCK if no batch is running." >&2
      return 1
    fi
    sleep 0.05
  done
}

unlock_state() {
  rmdir "$STATE_LOCK"
}

# Validate prerequisites
check_prerequisites() {
  if [[ ! -f "$INPUT_FILE" ]]; then
    echo "ERROR: $INPUT_FILE not found. Add offers first."
    exit 1
  fi

  if [[ ! -f "$PROMPT_FILE" ]]; then
    echo "ERROR: $PROMPT_FILE not found."
    exit 1
  fi

  if ! command -v claude &>/dev/null; then
    echo "ERROR: 'claude' CLI not found in PATH."
    exit 1
  fi

  mkdir -p "$LOGS_DIR" "$TRACKER_DIR" "$REPORTS_DIR"
}

# Initialize state file if it doesn't exist
init_state() {
  if [[ ! -f "$STATE_FILE" ]]; then
    printf 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries\n' > "$STATE_FILE"
  fi
}

# Get status of an offer from state file
get_status() {
  local id="$1"
  if [[ ! -f "$STATE_FILE" ]]; then
    echo "none"
    return
  fi
  local status
  status=$(awk -F'\t' -v id="$id" '$1 == id { print $3 }' "$STATE_FILE")
  echo "${status:-none}"
}

# Get retry count for an offer
get_retries() {
  local id="$1"
  if [[ ! -f "$STATE_FILE" ]]; then
    echo "0"
    return
  fi
  local retries
  retries=$(awk -F'\t' -v id="$id" '$1 == id { print $9 }' "$STATE_FILE")
  echo "${retries:-0}"
}

# Calculate next report number
next_report_num() {
  local max_num=0
  if [[ -d "$REPORTS_DIR" ]]; then
    for f in "$REPORTS_DIR"/*.md; do
      [[ -f "$f" ]] || continue
      local basename
      basename=$(basename "$f")
      local num="${basename%%-*}"
      [[ "$num" =~ ^[0-9]+$ ]] || continue
      num=$((10#$num)) # Remove leading zeros for arithmetic
      if (( num > max_num )); then
        max_num=$num
      fi
    done
  fi
  # Also check state file for assigned report numbers
  if [[ -f "$STATE_FILE" ]]; then
    while IFS=$'\t' read -r _ _ _ _ _ rnum _ _ _; do
      [[ "$rnum" =~ ^[0-9]+$ ]] || continue
      local n=$((10#$rnum))
      if (( n > max_num )); then
        max_num=$n
      fi
    done < "$STATE_FILE"
  fi
  printf '%03d' $((max_num + 1))
}

# Update or insert state for an offer. Call only while holding the state lock.
update_state() {
  local id="$1" url="$2" status="$3" started="$4" completed="$5" report_num="$6" score="$7" error="$8" retries="$9"

  if [[ ! -f "$STATE_FILE" ]]; then
    init_state
  fi

  local tmp="$STATE_FILE.tmp"
  local found=false

  # Write header
  head -1 "$STATE_FILE" > "$tmp"

  # Process existing lines
  while IFS=$'\t' read -r sid surl sstatus sstarted scompleted sreport sscore serror sretries; do
    [[ "$sid" == "id" ]] && continue  # skip header
    if [[ "$sid" == "$id" ]]; then
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
        "$id" "$url" "$status" "$started" "$completed" "$report_num" "$score" "$error" "$retries" >> "$tmp"
      found=true
    else
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
        "$sid" "$surl" "$sstatus" "$sstarted" "$scompleted" "$sreport" "$sscore" "$serror" "$sretries" >> "$tmp"
    fi
  done < "$STATE_FILE"

  if [[ "$found" == "false" ]]; then
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$id" "$url" "$status" "$started" "$completed" "$report_num" "$score" "$error" "$retries" >> "$tmp"
  fi

  mv "$tmp" "$STATE_FILE"
}

# Read a simple field from the JSON summary at the end of a worker log
json_field() {
  local name="$1" file="$2"
  sed -nE "s/.*\"${name}\"[[:space:]]*:[[:space:]]*\"?([^\",}]*).*/\1/p" "$file" 2>/dev/null | tail -1
}

# Process a single offer
process_offer() {
  local id="$1" url="$2" source="$3" notes="$4"

  local date
  date=$(date +%Y-%m-%d)
  local started_at
  started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  local retries
  retries=$(get_retries "$id")
  local jd_file="/tmp/batch-jd-${id}.txt"

  # Reserve the report number and record it in one step, so that no other
  # worker can pick the same number
  local report_num
  lock_state
  report_num=$(next_report_num)
  update_state "$id" "$url" "processing" "$started_at" "-" "$report_num" "-" "-" "$retries"
  unlock_state

  echo "--- Processing offer #$id: $url (report $report_num, attempt $((retries + 1)))"

  # Build the prompt with placeholders replaced
  local prompt
  prompt="Procesa esta oferta de empleo. Ejecuta el pipeline completo: evaluación A-F + report .md + PDF + tracker line."
  prompt="$prompt URL: $url"
  prompt="$prompt JD file: $jd_file"
  prompt="$prompt Report number: $report_num"
  prompt="$prompt Date: $date"
  prompt="$prompt Batch ID: $id"

  local log_file="$LOGS_DIR/${report_num}-${id}.log"

  # Prepare system prompt with placeholders resolved
  local resolved_prompt="$BATCH_DIR/.resolved-prompt-${id}.md"
  # "&", "|" and "\\" are special in a sed replacement, and "&" is common in URLs
  local safe_url
  safe_url=$(printf '%s' "$url" | sed 's/[&|\\]/\\&/g')
  sed \
    -e "s|{{URL}}|${safe_url}|g" \
    -e "s|{{JD_FILE}}|${jd_file}|g" \
    -e "s|{{REPORT_NUM}}|${report_num}|g" \
    -e "s|{{DATE}}|${date}|g" \
    -e "s|{{ID}}|${id}|g" \
    "$PROMPT_FILE" > "$resolved_prompt"

  local -a permissions=(--permission-mode dontAsk --allowedTools "${WORKER_TOOLS[@]}")
  if [[ "$SKIP_PERMISSIONS" == "true" ]]; then
    permissions=(--dangerously-skip-permissions)
  fi

  # Launch claude -p worker (uses default model from Claude Max subscription)
  local exit_code=0
  claude -p \
    --append-system-prompt-file "$resolved_prompt" \
    "${permissions[@]}" \
    -- "$prompt" \
    > "$log_file" 2>&1 || exit_code=$?

  # Cleanup resolved prompt
  rm -f "$resolved_prompt"

  local completed_at
  completed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

  # Exit code 0 only means that claude ran. The offer is done when the worker did
  # not report a failure and its report exists.
  local error_msg=""
  if (( exit_code != 0 )); then
    error_msg="exit code $exit_code: $(tail -5 "$log_file" 2>/dev/null || true)"
  elif [[ "$(json_field status "$log_file")" == "failed" ]]; then
    error_msg="worker reported failure: $(json_field error "$log_file")"
  elif ! compgen -G "$REPORTS_DIR/${report_num}-*.md" > /dev/null; then
    error_msg="worker finished without writing report $report_num"
  fi

  if [[ -z "$error_msg" ]]; then
    local score
    score=$(json_field score "$log_file")
    [[ "$score" =~ ^[0-9]+(\.[0-9]+)?$ ]] || score="-"

    lock_state
    update_state "$id" "$url" "completed" "$started_at" "$completed_at" "$report_num" "$score" "-" "$retries"
    unlock_state
    echo "    ✅ #$id completed (score: $score, report: $report_num)"
  else
    retries=$((retries + 1))
    error_msg=$(printf '%s' "$error_msg" | tr '\t\r\n' '   ' | cut -c1-200)
    lock_state
    update_state "$id" "$url" "failed" "$started_at" "$completed_at" "$report_num" "-" "$error_msg" "$retries"
    unlock_state
    echo "    ❌ #$id failed (attempt $retries): $error_msg"
  fi
}

# Merge tracker additions into applications.md
merge_tracker() {
  echo ""
  echo "=== Merging tracker additions ==="
  node "$PROJECT_DIR/merge-tracker.mjs" || echo "⚠️  Merge failed. Tracker lines are still in $TRACKER_DIR"
  echo ""
  echo "=== Verifying pipeline integrity ==="
  node "$PROJECT_DIR/verify-pipeline.mjs" || echo "⚠️  Verification found issues (see above)"
}

# Print summary
print_summary() {
  echo ""
  echo "=== Batch Summary ==="

  if [[ ! -f "$STATE_FILE" ]]; then
    echo "No state file found."
    return
  fi

  local total=0 completed=0 failed=0 pending=0
  local score_sum=0 score_count=0

  while IFS=$'\t' read -r sid _ sstatus _ _ _ sscore _ _; do
    [[ "$sid" == "id" ]] && continue
    total=$((total + 1))
    case "$sstatus" in
      completed) completed=$((completed + 1))
        if [[ "$sscore" != "-" && -n "$sscore" ]]; then
          score_sum=$(awk -v a="$score_sum" -v b="$sscore" 'BEGIN { print a + b }')
          score_count=$((score_count + 1))
        fi
        ;;
      failed) failed=$((failed + 1)) ;;
      *) pending=$((pending + 1)) ;;
    esac
  done < "$STATE_FILE"

  echo "Total: $total | Completed: $completed | Failed: $failed | Pending: $pending"

  if (( score_count > 0 )); then
    local avg
    avg=$(awk -v s="$score_sum" -v n="$score_count" 'BEGIN { printf "%.1f", s / n }')
    echo "Average score: $avg/5 ($score_count scored)"
  fi
}

# Main
main() {
  # Workers use paths relative to the project root
  cd "$PROJECT_DIR"
  check_prerequisites

  if [[ "$DRY_RUN" == "false" ]]; then
    acquire_lock
  fi

  init_state

  # Count input offers (skip header, ignore blank lines)
  local total_input
  total_input=$(grep -v '^id[[:space:]]' "$INPUT_FILE" | grep -c '[^[:space:]]' || true)
  total_input="${total_input:-0}"

  if (( total_input == 0 )); then
    echo "No offers in $INPUT_FILE. Add offers first."
    exit 0
  fi

  echo "=== career-ops batch runner ==="
  echo "Parallel: $PARALLEL | Max retries: $MAX_RETRIES"
  echo "Input: $total_input offers"
  echo ""

  # Build list of offers to process
  local -a pending_ids=()
  local -a pending_urls=()
  local -a pending_sources=()
  local -a pending_notes=()

  # "|| -n" keeps the last offer when the file has no trailing newline
  while IFS=$'\t' read -r id url source notes || [[ -n "$id" ]]; do
    [[ "$id" == "id" ]] && continue  # skip header
    url="${url%$'\r'}"
    [[ -z "$id" || -z "$url" ]] && continue
    if [[ ! "$id" =~ ^[0-9]+$ ]]; then
      echo "SKIP: \"$id\" is not a numeric offer ID"
      continue
    fi

    # Skip if before start-from
    if (( 10#$id < START_FROM )); then
      continue
    fi

    local status
    status=$(get_status "$id")

    if [[ "$RETRY_FAILED" == "true" ]]; then
      # Only process failed offers
      if [[ "$status" != "failed" ]]; then
        continue
      fi
      # Check retry limit
      local retries
      retries=$(get_retries "$id")
      if (( retries >= MAX_RETRIES )); then
        echo "SKIP #$id: max retries ($MAX_RETRIES) reached"
        continue
      fi
    else
      # Skip completed offers
      if [[ "$status" == "completed" ]]; then
        continue
      fi
      # Skip failed offers that hit retry limit (unless --retry-failed)
      if [[ "$status" == "failed" ]]; then
        local retries
        retries=$(get_retries "$id")
        if (( retries >= MAX_RETRIES )); then
          echo "SKIP #$id: failed and max retries reached (raise --max-retries to try again)"
          continue
        fi
      fi
    fi

    pending_ids+=("$id")
    pending_urls+=("$url")
    pending_sources+=("$source")
    pending_notes+=("$notes")
  done < "$INPUT_FILE"

  local pending_count=${#pending_ids[@]}

  if (( pending_count == 0 )); then
    echo "No offers to process."
    print_summary
    exit 0
  fi

  echo "Pending: $pending_count offers"
  echo ""

  # Dry run: just list
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "=== DRY RUN (no processing) ==="
    for i in "${!pending_ids[@]}"; do
      local status
      status=$(get_status "${pending_ids[$i]}")
      echo "  #${pending_ids[$i]}: ${pending_urls[$i]} [${pending_sources[$i]}] (status: $status)"
    done
    echo ""
    echo "Would process $pending_count offers"
    exit 0
  fi

  # Process offers
  if (( PARALLEL <= 1 )); then
    # Sequential processing
    for i in "${!pending_ids[@]}"; do
      process_offer "${pending_ids[$i]}" "${pending_urls[$i]}" "${pending_sources[$i]}" "${pending_notes[$i]}"
    done
  else
    for i in "${!pending_ids[@]}"; do
      while (( $(jobs -rp | wc -l) >= PARALLEL )); do
        sleep 1
      done
      process_offer "${pending_ids[$i]}" "${pending_urls[$i]}" "${pending_sources[$i]}" "${pending_notes[$i]}" &
    done
    wait
  fi

  # Merge tracker additions
  merge_tracker

  # Print summary
  print_summary
}

main "$@"
