#!/bin/bash
#
# Sequenced teardown of TENANTS -> CELLS + DynamoDB metadata cleanup.
#
# WHY THIS ORDER:
#   * Tenant stacks (Cell-<cell>-Tenant-<tenant>) import exports from the cell
#     stack, so CloudFormation blocks cell deletion until the tenant stacks are
#     gone -> delete all tenants of a cell BEFORE the cell.
#   * Deleting a tenant stack triggers its DE-PROVISION custom resource
#     (DROP DATABASE/USER in the cell's Aurora).
#   * DynamoDB rows are NOT removed by stack deletion (the control-plane table
#     survives), so each row is deleted explicitly here.
#   * DeactivateTenant removes the CloudFront KeyValueStore routing entry, which
#     stack deletion does NOT clean up. Routing is removed first so no traffic
#     reaches a tenant while its resources are being deleted.
#
# CAUTION:
#   * Destroys REAL infrastructure (Aurora, ECS, VPC, ALB, Cognito). Irreversible.
#   * Does NOT delete the DynamoDB table or any control-plane stack.
#
# USAGE (one argument per cell, tenants space-separated after the colon):
#   EXPECTED_ACCOUNT=111122223333 EXPECTED_REGION=us-east-1 CONFIRM_ACCOUNT=111122223333 \
#   CELL_ADMIN_USERNAME=admin CELL_ADMIN_PASSWORD=... \
#     bash scripts/teardown-cells-tenants.sh "c864k22:ki43nd1gv tenant2" "d9p5vvx:"
set -euo pipefail

if [[ $# -eq 0 ]]; then
  echo "Usage: $0 \"<cellId>:<tenantId> <tenantId> ...\" [...]" >&2
  exit 1
fi

ID_PATTERN='^[a-z0-9][a-z0-9-]{0,63}$'
for e in "$@"; do
  [[ "$e" == *:* ]] || { echo "Each argument must be <cellId>:<tenantIds>: $e" >&2; exit 1; }
  [[ "${e%%:*}" =~ $ID_PATTERN ]] || { echo "Invalid cell ID in: $e" >&2; exit 1; }
  for t in ${e#*:}; do
    [[ "$t" =~ $ID_PATTERN ]] || { echo "Invalid tenant ID: $t" >&2; exit 1; }
  done
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/deployment-guard.sh"
source "$SCRIPT_DIR/lib/management-auth.sh"

TABLE=$(aws cloudformation list-stack-resources --stack-name "$MANAGEMENT_STACK_NAME" \
  --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table'].PhysicalResourceId | [0]" --output text)
API=$(aws cloudformation describe-stacks --stack-name "$MANAGEMENT_STACK_NAME" \
  --query "Stacks[0].Outputs[?contains(OutputKey,'CellManagementApiEndpoint')].OutputValue | [0]" --output text)
for value in "$TABLE" "$API"; do
  if [[ -z "$value" || "$value" == "None" ]]; then
    echo "Could not read the management stack $MANAGEMENT_STACK_NAME" >&2
    exit 1
  fi
done

echo "Will tear down in account $CDK_DEFAULT_ACCOUNT, Region $CDK_DEFAULT_REGION (tenants first, then cells):"
for e in "$@"; do echo "  cell ${e%%:*}  <- tenants: ${e#*:}"; done
read -r -p "Type DELETE to proceed: " c; [[ "$c" == "DELETE" ]] || { echo "aborted"; exit 1; }

ID_TOKEN=$(get_management_id_token)

delete_stack_and_wait() {
  local stack="$1"
  if aws cloudformation describe-stacks --stack-name "$stack" >/dev/null 2>&1; then
    echo "  deleting stack $stack ..."
    aws cloudformation delete-stack --stack-name "$stack"
    aws cloudformation wait stack-delete-complete --stack-name "$stack"
    echo "  $stack DELETE_COMPLETE"
  else
    echo "  stack $stack not found (skipping)"
  fi
}

ddb_delete() {
  echo "  removing DynamoDB row PK=$1"
  aws dynamodb delete-item --table-name "$TABLE" \
    --key "$(jq -cn --arg pk "$1" '{PK: {S: $pk}}')"
}

deactivate_tenant() {
  echo "  deactivating tenant $1 (remove CloudFront routing entry)"
  # Stop here if routing cannot be removed: deleting the tenant's resources
  # while it is still routed would send its traffic to a half-deleted cell.
  jq -cn --arg tenantId "$1" '{TenantId: $tenantId}' \
    | curl --fail-with-body -sS -X PUT --url "${API}DeactivateTenant" \
        -H "content-type: application/json" -H "Authorization: Bearer ${ID_TOKEN}" \
        --data @- >/dev/null
}

for e in "$@"; do
  cell="${e%%:*}"; tenants="${e#*:}"
  echo "== Cell $cell: remove tenants =="
  for t in $tenants; do
    echo "- tenant $t"
    deactivate_tenant "$t"
    delete_stack_and_wait "Cell-${cell}-Tenant-${t}"
    ddb_delete "${cell}#${t}"
  done
  echo "== Cell $cell: remove cell =="
  delete_stack_and_wait "Cell-${cell}"
  ddb_delete "$cell"
done
echo "Teardown complete."
