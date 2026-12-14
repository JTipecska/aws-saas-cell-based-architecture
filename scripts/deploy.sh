#!/bin/bash
set -euo pipefail

source "$(dirname "$0")/lib/deployment-guard.sh"

# Stop for approval of IAM and security group broadening by default. CDK can
# only ask in an interactive terminal. For an unattended run, review
# `npx cdk diff` first and then set REQUIRE_APPROVAL=never explicitly.
REQUIRE_APPROVAL="${REQUIRE_APPROVAL:-broadening}"
case "$REQUIRE_APPROVAL" in
  broadening|any-change|never) ;;
  *) echo "REQUIRE_APPROVAL must be broadening, any-change or never" >&2; exit 1 ;;
esac

# The empty file is required for the CDK asset. It is replaced during packaging.
touch lib/application-plane/cell-app-plane.zip

npm ci

# The CDK bootstrap stack is shared by every CDK app in the account and Region.
# Set SKIP_BOOTSTRAP=true when it is already bootstrapped and owned by others.
if [[ "${SKIP_BOOTSTRAP:-false}" != "true" ]]; then
  npx cdk bootstrap
fi

npx cdk deploy Bridge --require-approval "$REQUIRE_APPROVAL"

bash "$(dirname "$0")/package-app-plane.sh"

npx cdk deploy CommonObservability CellRouter CellManagementSystem CellProvisioningSystem \
  --require-approval "$REQUIRE_APPROVAL"

aws codebuild start-build --project-name SaasProductServiceBuildProject
