#!/bin/bash
# Stops a running FIS experiment and returns the resources to their prior state.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
source "$REPO_DIR/scripts/lib/deployment-guard.sh"
export AWS_REGION="$CDK_DEFAULT_REGION"

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <experimentId>" >&2
  exit 1
fi

aws fis stop-experiment --id "$1"
echo "Stop requested for $1"
