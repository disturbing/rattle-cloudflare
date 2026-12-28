#!/usr/bin/env bash
# Usage: rerun-unassigned.sh <owner/repository> <run> <attempt>
# Reruns the failed jobs of a run, if GitHub found no machine for any of them. DRY_RUN=1 only says what it would do.
set -euo pipefail
repository=$1 run=$2 attempt=$3

failed=$(gh api --paginate "repos/$repository/actions/runs/$run/attempts/$attempt/jobs?per_page=100" \
  --jq '.jobs[] | select(.conclusion != "success" and .conclusion != "skipped") | "\(.id) \(.name)"')
if [ -z "$failed" ]; then
  echo "no job failed"
  exit
fi
while read -r job name; do
  # A job that a person or a failed neighbour cancelled may have had no machine either. Only the annotation tells them apart.
  unassigned=$(gh api "repos/$repository/check-runs/$job/annotations" \
    --jq 'any(.[]; .message | contains("was not acquired by Runner"))')
  if [ "$unassigned" != true ]; then
    echo "no rerun: '$name' ended for another reason"
    exit
  fi
  echo "'$name' never got a machine"
done <<< "$failed"
if [ -n "${DRY_RUN:-}" ]; then
  echo "would rerun"
  exit
fi
gh api --silent -X POST "repos/$repository/actions/runs/$run/rerun-failed-jobs"
echo "rerun after attempt $attempt"
