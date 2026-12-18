#!/bin/bash
set -euo pipefail

CELL_ID=${1:-}
TENANT_ID=${2:-}
TENANT_EMAIL=${3:-}

# Ensure a cell ID, tenant ID and tenant Email are provided
if [ $# -eq 3 ]; then
  echo "Updating tenant stack for cell $CELL_ID, tenant $TENANT_ID"
else
  echo "Need all three params: $0 <cellId> <tenantId> <tenant Email>"
  exit 1
fi

# Normally runs inside the provisioning CodeBuild project (non-interactive,
# scoped to one account by its role). Anywhere else, require the account
# guard and stop for approval of any IAM or security group broadening.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${CODEBUILD_BUILD_ID:-}" ]]; then
  REQUIRE_APPROVAL=never
else
  GUARD="$SCRIPT_DIR/../../../../scripts/lib/deployment-guard.sh"
  if [[ ! -f "$GUARD" ]]; then
    echo "Run this script from the provisioning pipeline, or from a full repository checkout" >&2
    exit 1
  fi
  source "$GUARD"
  REQUIRE_APPROVAL=broadening
fi
cd "$SCRIPT_DIR"

TABLE=$(aws cloudformation list-stack-resources --stack-name CellManagementSystem \
  --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table'].PhysicalResourceId" --output text)
CELL_SIZE=$(aws dynamodb get-item --table-name "$TABLE" \
  --key "$(jq -cn --arg pk "$CELL_ID" '{PK: {S: $pk}}')" \
  --query 'Item.cell_size.S' --output text)
PRIORITY=$(aws dynamodb get-item --table-name "$TABLE" \
  --key "$(jq -cn --arg pk "${CELL_ID}#${TENANT_ID}" '{PK: {S: $pk}}')" \
  --query 'Item.tenant_listener_priority.S' --output text)
IMAGE_VERSION=$(aws ssm get-parameter --name /saas/image-version --query 'Parameter.Value' --output text)
for value in "$CELL_SIZE" "$PRIORITY" "$IMAGE_VERSION"; do
  if [[ -z "$value" || "$value" == "None" ]]; then
    echo "Could not read cell size, listener priority or image version" >&2
    exit 1
  fi
done

cd ../cdk
echo "${PWD}"
npx tsc
npm install
npm run build
npx cdk synth --quiet

# Run the CDK deploy command with the correct parameters
npx cdk deploy "Cell-$CELL_ID-Tenant-$TENANT_ID"  --app "npx ts-node bin/app.ts" \
  -c cellId="$CELL_ID" \
  -c cellSize="$CELL_SIZE" \
  -c tenantId="$TENANT_ID" \
  -c tenantEmail="$TENANT_EMAIL" \
  -c tenantListenerPriorityBase="$PRIORITY" \
  -c productImageVersion="$IMAGE_VERSION" \
  --no-staging \
  --require-approval "$REQUIRE_APPROVAL" \
  --concurrency 10 \
  --asset-parallelism true
