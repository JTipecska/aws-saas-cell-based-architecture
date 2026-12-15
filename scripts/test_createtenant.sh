#!/bin/bash
set -euo pipefail

if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo "Usage: $0 <cellId> <tenantName> <tenantEmail> <tenantTier> [tenantId]" >&2
  exit 1
fi

CELL_ID=$1
TENANT_NAME=$2
TENANT_EMAIL=$3
TENANT_TIER=$4
REQUESTED_TENANT_ID=${5:-}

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

echo "Deploying tenant $TENANT_NAME in cell $CELL_ID"

TENANT_ID=$(jq -n \
  --arg cellId "$CELL_ID" \
  --arg tenantName "$TENANT_NAME" \
  --arg tenantEmail "$TENANT_EMAIL" \
  --arg tenantTier "$TENANT_TIER" \
  --arg tenantId "$REQUESTED_TENANT_ID" \
  '{CellId: $cellId, TenantName: $tenantName, TenantEmail: $tenantEmail, TenantTier: $tenantTier}
    + (if $tenantId == "" then {} else {TenantId: $tenantId} end)' \
  | curl --fail-with-body -sS --request POST \
      --url "${CELL_MANAGEMENT_API_ENDPOINT}AssignTenantToCell" \
      --header "Authorization: Bearer ${ID_TOKEN}" \
      --header 'content-type: application/json' \
      --data @- \
  | jq -r '.TenantId // empty')

if [[ -z "$TENANT_ID" ]]; then
  echo "AssignTenantToCell did not return a TenantId" >&2
  exit 1
fi

echo "$TENANT_ID" > tenant_id.txt
echo "TENANT ID: $TENANT_ID"

TENANT_STATUS="creating"
while [[ "$TENANT_STATUS" != "available" && "$TENANT_STATUS" != "failed" ]]; do
  sleep 30
  ensure_management_token_fresh
  TENANT_STATUS=$(curl --fail-with-body -sS --request GET \
    --url "${CELL_MANAGEMENT_API_ENDPOINT}DescribeTenant?CellId=${CELL_ID}&TenantId=${TENANT_ID}" \
    --header "Authorization: Bearer ${ID_TOKEN}" \
    --header 'Accept: application/json' \
    | jq -r '.Status // "unknown"')
  echo "CellId ${CELL_ID}, TenantID ${TENANT_ID}, status ${TENANT_STATUS}"
done

if [[ "$TENANT_STATUS" != "available" ]]; then
  exit 1
fi