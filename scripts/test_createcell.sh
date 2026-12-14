#!/bin/bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <cellName> <cellSize> <waveNumber>" >&2
  exit 1
fi

CELL_NAME=$1
CELL_SIZE=$2
WAVE_NUMBER=$3

source "$(dirname "$0")/lib/management-auth.sh"
ID_TOKEN=$(get_management_id_token)

CELL_MANAGEMENT_API_ENDPOINT=$(aws cloudformation describe-stacks \
  --stack-name "$MANAGEMENT_STACK_NAME" \
  --query "Stacks[0].Outputs[?contains(OutputKey,'CellManagementApiEndpoint')].OutputValue" \
  --output text)

if [[ -z "$CELL_MANAGEMENT_API_ENDPOINT" || "$CELL_MANAGEMENT_API_ENDPOINT" == "None" ]]; then
  echo "Management API endpoint not found in stack $MANAGEMENT_STACK_NAME" >&2
  exit 1
fi

echo "Deploying Cell $CELL_NAME with Size $CELL_SIZE"

CELL_ID=$(jq -n \
  --arg name "$CELL_NAME" \
  --arg size "$CELL_SIZE" \
  --argjson wave "$WAVE_NUMBER" \
  '{CellName: $name, CellSize: $size, WaveNumber: $wave}' \
  | curl --fail-with-body -sS --request POST \
      --url "${CELL_MANAGEMENT_API_ENDPOINT}CreateCell" \
      --header "Authorization: Bearer ${ID_TOKEN}" \
      --header 'content-type: application/json' \
      --data @- \
  | jq -r '.CellId // empty')

if [[ -z "$CELL_ID" ]]; then
  echo "CreateCell did not return a CellId" >&2
  exit 1
fi

echo "$CELL_ID" > cell_id.txt
echo "CELL ID: $CELL_ID"
echo "Waiting for Cell to be created"
sleep 10

CELL_STATUS="creating"
while [[ "$CELL_STATUS" != "available" && "$CELL_STATUS" != "failed" ]]; do
  sleep 30
  ensure_management_token_fresh
  CELL_STATUS=$(curl --fail-with-body -sS --request GET \
    --url "${CELL_MANAGEMENT_API_ENDPOINT}DescribeCell?CellId=${CELL_ID}" \
    --header "Authorization: Bearer ${ID_TOKEN}" \
    --header 'Accept: application/json' \
    | jq -r '.Status // "unknown"')
  echo "Cell ${CELL_ID}, status ${CELL_STATUS}"
done

if [[ "$CELL_STATUS" != "available" ]]; then
  exit 1
fi