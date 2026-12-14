#!/bin/bash
# SAMPLE APPLICATION TEST. Calls the sample product service through the cell
# router as the tenant's admin user, to show that routing and tenant checks work.
#
# It sets a new random password on the tenant admin user (the user is created
# with a temporary password), so run it only against a test account.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <cellId> <tenantId>" >&2
  exit 1
fi

CELL_ID=$1
TENANT_ID=$2
if [[ ! "$CELL_ID" =~ ^[a-z0-9][a-z0-9-]{0,63}$ || ! "$TENANT_ID" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]]; then
  echo "cellId and tenantId must be lowercase letters, digits or hyphens" >&2
  exit 1
fi

source "$(dirname "$0")/lib/deployment-guard.sh"

CELL_STACK_NAME="Cell-$CELL_ID"
CELL_ROUTER_STACK="CellRouter"
USER="tenantadmin-$TENANT_ID"

stack_output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?$2].OutputValue | [0]" --output text
}

USER_POOL_ID=$(stack_output "$CELL_STACK_NAME" "ExportName=='CellUserPoolId-$CELL_ID'")
CLIENT_ID=$(stack_output "$CELL_STACK_NAME" "ExportName=='CellAppClientId-$CELL_ID'")
# The router distribution is global, so its stack lives in us-east-1.
ROUTER_ENDPOINT=$(AWS_REGION=us-east-1 stack_output "$CELL_ROUTER_STACK" "contains(OutputKey,'DistributionUrl')")

for value in "$USER_POOL_ID" "$CLIENT_ID" "$ROUTER_ENDPOINT"; do
  if [[ -z "$value" || "$value" == "None" ]]; then
    echo "Could not read the cell or router stack outputs" >&2
    exit 1
  fi
done

# A random password that meets the pool policy. It is never printed.
PASSWORD="Aa1!$(openssl rand -base64 24 | tr -d '\n/+=')"
aws cognito-idp admin-set-user-password \
  --user-pool-id "$USER_POOL_ID" \
  --username "$USER" \
  --password "$PASSWORD" \
  --permanent

# ADMIN_USER_PASSWORD_AUTH is already enabled on the cell client, so the
# client's auth flows are not changed.
ID_TOKEN=$(aws cognito-idp admin-initiate-auth \
  --user-pool-id "$USER_POOL_ID" \
  --client-id "$CLIENT_ID" \
  --auth-flow ADMIN_USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=${USER},PASSWORD=${PASSWORD}" \
  --query 'AuthenticationResult.IdToken' --output text)
unset PASSWORD

if [[ -z "$ID_TOKEN" || "$ID_TOKEN" == "None" ]]; then
  echo "Authentication failed for $USER" >&2
  exit 1
fi

DATA=$(jq --null-input --arg productId "$RANDOM" \
  '{productId: $productId, productName: "test product", productDescription: "test product", productPrice: 20}')

echo "POST https://${ROUTER_ENDPOINT}/product/"
curl --fail-with-body -sS --request POST \
  --url "https://${ROUTER_ENDPOINT}/product/" \
  --header "Authorization: Bearer ${ID_TOKEN}" \
  --header 'content-type: application/json' \
  --data "$DATA"
echo

echo "GET https://${ROUTER_ENDPOINT}/product/"
curl --fail-with-body -sS "https://${ROUTER_ENDPOINT}/product/" \
  --header "Authorization: Bearer ${ID_TOKEN}" \
  --header 'content-type: application/json'
echo
