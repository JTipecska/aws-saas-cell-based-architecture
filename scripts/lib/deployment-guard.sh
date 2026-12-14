#!/bin/bash

: "${EXPECTED_ACCOUNT:?Set EXPECTED_ACCOUNT to the AWS account that may be changed}"
: "${EXPECTED_REGION:?Set EXPECTED_REGION to the AWS Region that may be changed}"
: "${CONFIRM_ACCOUNT:?Set CONFIRM_ACCOUNT to the same account ID to confirm the deployment}"

if [[ "$CONFIRM_ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "CONFIRM_ACCOUNT does not match EXPECTED_ACCOUNT" >&2
  exit 1
fi

ACTUAL_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ACTUAL_REGION=${AWS_REGION:-$(aws configure get region)}
CALLER_ARN=$(aws sts get-caller-identity --query Arn --output text)

if [[ "$ACTUAL_ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "AWS account mismatch: expected $EXPECTED_ACCOUNT, got $ACTUAL_ACCOUNT" >&2
  exit 1
fi

if [[ "$ACTUAL_REGION" != "$EXPECTED_REGION" ]]; then
  echo "AWS Region mismatch: expected $EXPECTED_REGION, got $ACTUAL_REGION" >&2
  exit 1
fi

if [[ "$CALLER_ARN" =~ [Pp]rod && "${ALLOW_PRODUCTION_DEPLOY:-false}" != "true" ]]; then
  echo "Refusing to deploy with a production-like caller identity: $CALLER_ARN" >&2
  exit 1
fi

export CDK_DEFAULT_ACCOUNT="$ACTUAL_ACCOUNT"
export CDK_DEFAULT_REGION="$ACTUAL_REGION"

echo "Deployment target confirmed: account $ACTUAL_ACCOUNT, Region $ACTUAL_REGION"