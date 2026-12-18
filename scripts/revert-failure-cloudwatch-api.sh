#!/bin/bash

source "$(dirname "$0")/lib/deployment-guard.sh"

# Color definitions
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Parse command line arguments
if [ -z "$2" ]; then
  echo -e "Usage: $0 --cell-id <cell_id>"
  exit 1
fi

CELL_ID="$2"

# Check if required parameters are provided
if [ -z "$CELL_ID" ] ; then
    echo -e "${RED}Missing required parameters${NC}"
    echo -e "${YELLOW}Usage: $0 --cell-id <cell_id>${NC}"
    exit 1
fi

# Retrieve VPC ID that starts with the cell-id prefix
vpc_id=$(aws ec2 describe-vpcs --filters "Name=tag:SaaSApplicationService,Values=CellAppPlane-${CELL_ID}" --query "Vpcs[0].VpcId" --output text)

if [ -z "$vpc_id" ] || [ "$vpc_id" == "None" ]; then
    echo -e "${RED}No VPC found with cell-id prefix '${CELL_ID}'${NC}"
    exit 1
fi

echo -e "${YELLOW}Found VPC: $vpc_id${NC}"

# Retrieve the default NACL for the VPC
nacl_id=$(aws ec2 describe-network-acls --filters "Name=vpc-id,Values=${vpc_id}" "Name=default,Values=true" --query "NetworkAcls[0].NetworkAclId" --output text)

if [ -z "$nacl_id" ] || [ "$nacl_id" == "None" ]; then
    echo -e "${RED}No default NACL found for VPC ${vpc_id}${NC}"
    exit 1
fi

echo -e "${YELLOW}Found NACL: $nacl_id${NC}"


# Delete the egress deny rules created by inject-failure-cloudwatch-api.sh.
# The injector uses rule numbers 60-79 for logs.REGION.amazonaws.com and
# 80-99 for logs.REGION.api.aws.
for rule_number in $(seq 60 99); do
  aws ec2 delete-network-acl-entry \
    --network-acl-id "$nacl_id" \
    --rule-number "$rule_number" \
    --egress 2>/dev/null || true
done

echo -e "${GREEN}NACL rules rollback complete.${NC}"
