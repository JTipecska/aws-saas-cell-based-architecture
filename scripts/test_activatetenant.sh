#!/bin/bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <cellId> <tenantId>" >&2
  exit 1
fi

CELL_ID=$1
TENANT_ID=$2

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

TENANT_STATUS=$(jq -n \
  --arg cellId "$CELL_ID" \
  --arg tenantId "$TENANT_ID" \
  '{CellId: $cellId, TenantId: $tenantId}' \
  | curl --fail-with-body -sS --request PUT \
      --url "${CELL_MANAGEMENT_API_ENDPOINT}ActivateTenant" \
      --header "Authorization: Bearer ${ID_TOKEN}" \
      --header 'content-type: application/json' \
      --data @- \
  | jq -r '.Status // empty')

if [[ "$TENANT_STATUS" != "ACTIVE" ]]; then
  echo "ActivateTenant did not return ACTIVE status" >&2
  exit 1
fi

echo "TENANT STATUS: $TENANT_STATUS"