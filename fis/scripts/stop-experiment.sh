#!/bin/bash
# Stops a running FIS experiment and returns the resources to their prior state.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <experimentId>" >&2
  exit 1
fi

aws fis stop-experiment --id "$1"
echo "Stop requested for $1"
