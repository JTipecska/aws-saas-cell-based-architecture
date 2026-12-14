#!/bin/bash
# End-to-end install for a test account: deploy, create an administrator with
# MFA, create a cell and a tenant, then activate the tenant.
#
# Required environment:
#   EXPECTED_ACCOUNT, EXPECTED_REGION, CONFIRM_ACCOUNT  (see scripts/lib/deployment-guard.sh)
#   CELL_ADMIN_USERNAME                                 (management administrator to create)
#   TENANT_EMAIL                                        (email for the sample tenant's admin user)
set -euo pipefail

: "${CELL_ADMIN_USERNAME:?Set CELL_ADMIN_USERNAME}"
: "${TENANT_EMAIL:?Set TENANT_EMAIL to an address you control}"

# Deploy the solution
bash ./scripts/deploy.sh

# Create the management administrator and enrol an authenticator app
bash ./scripts/setup-management-admin.sh

# Each step below signs in with your password and authenticator code. ID
# tokens last 30 minutes, so a long wait asks for a new code.

# Create a new cell with free tier (waits until the cell is available)
bash ./scripts/test_createcell.sh freetier S 1
CELL_ID=$(cat cell_id.txt)
echo "Cell ID: $CELL_ID"

# Create a new tenant in that cell
bash ./scripts/test_createtenant.sh "$CELL_ID" firsttenant "$TENANT_EMAIL" free
TENANT_ID=$(cat tenant_id.txt)
echo "Tenant ID: $TENANT_ID"

# Activate the tenant (writes its routing record to the cell router)
bash ./scripts/test_activatetenant.sh "$CELL_ID" "$TENANT_ID"
