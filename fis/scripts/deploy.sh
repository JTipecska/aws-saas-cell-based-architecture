#!/bin/bash
# Deploys the example FIS experiment templates for one cell.
#
# Required environment: EXPECTED_ACCOUNT, EXPECTED_REGION, CONFIRM_ACCOUNT
# Required arguments: <cellId> <tenantId> [targetAz]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

source "$REPO_DIR/scripts/lib/deployment-guard.sh"

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: $0 <cellId> <tenantId> [targetAz]" >&2
  exit 1
fi

CELL_ID=$1
TENANT_ID=$2
TARGET_AZ=${3:-}

TARGET_GROUP_ARN=$(aws cloudformation describe-stacks --stack-name "Cell-$CELL_ID-Tenant-$TENANT_ID" \
  --query "Stacks[0].Outputs[?ExportName=='CellTargetGroupArn-$CELL_ID-$TENANT_ID'].OutputValue | [0]" --output text)
if [[ -z "$TARGET_GROUP_ARN" || "$TARGET_GROUP_ARN" == "None" ]]; then
  echo "Target group export not found. Create the tenant with the current cell app plane first." >&2
  exit 1
fi

cd "$REPO_DIR"
CONTEXT=(--context "cellId=$CELL_ID" --context "tenantId=$TENANT_ID" --context "targetGroupArn=$TARGET_GROUP_ARN")
if [[ -n "$TARGET_AZ" ]]; then
  CONTEXT+=(--context "targetAz=$TARGET_AZ")
fi

npx cdk deploy --app "npx ts-node --prefer-ts-exts fis/bin/fis.ts" \
  "${CONTEXT[@]}" \
  --require-approval "${REQUIRE_APPROVAL:-broadening}" \
  --outputs-file fis/fis-outputs.json \
  FisExperiments

echo "Templates deployed. Run one with: bash fis/scripts/run-experiment.sh <scenario>"
