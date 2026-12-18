#!/bin/bash
# Packages the sample cell application plane and uploads it to the Bridge
# source bucket. The upload starts the cell deployment pipeline, which updates
# every cell, so the target account is confirmed first.
set -euo pipefail

# Color definitions
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/deployment-guard.sh"

REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_PLANE_ARCHIVE_DIR="$REPO_DIR/lib/application-plane"
APP_PLANE_ARCHIVE_FILENAME="cell-app-plane.zip"

if [ -f "$APP_PLANE_ARCHIVE_DIR/$APP_PLANE_ARCHIVE_FILENAME" ]; then
  echo -e "${YELLOW}Removing existing${NC} $APP_PLANE_ARCHIVE_FILENAME"
  rm "$APP_PLANE_ARCHIVE_DIR/$APP_PLANE_ARCHIVE_FILENAME"
fi

echo -e "${YELLOW}Creating a .zip package of the cell application plane${NC}"
(
  cd "$APP_PLANE_ARCHIVE_DIR/cell-app-plane"
  zip -qr "../$APP_PLANE_ARCHIVE_FILENAME" . \
    -x ".git/*" \
    -x "**/node_modules/*" \
    -x "**/cdk.out/*" \
    -x "**/__pycache__/*" \
    -x "**/*.pyc" \
    -x "**/stack_outputs.json" \
    -x "**/tenant_stack_outputs.json" \
    -x "**/.env" \
    -x "**/.env.*"
)

BUCKET_NAME=$(aws cloudformation describe-stacks --stack-name Bridge \
  --query "Stacks[0].Outputs[?OutputKey=='S3SourceBucketName'].OutputValue | [0]" --output text)
if [[ -z "$BUCKET_NAME" || "$BUCKET_NAME" == "None" ]]; then
  echo -e "${RED}Bridge stack output S3SourceBucketName not found${NC}" >&2
  exit 1
fi

ZIP_FILE_NAME=$(aws s3api list-objects-v2 --bucket "$BUCKET_NAME" --max-items 1 \
  --query 'Contents[0].Key' --output text)
if [[ -z "$ZIP_FILE_NAME" || "$ZIP_FILE_NAME" == "None" ]]; then
  # First deployment: the CellProvisioningSystem stack uploads this zip as
  # its source bundle, so there is nothing to replace yet.
  echo -e "${YELLOW}Source bucket is empty. The CellProvisioningSystem deployment will upload the package.${NC}"
  exit 0
fi

echo -e "${YELLOW}Uploading${NC} $APP_PLANE_ARCHIVE_FILENAME to s3://$BUCKET_NAME/$ZIP_FILE_NAME"
aws s3 cp "$APP_PLANE_ARCHIVE_DIR/$APP_PLANE_ARCHIVE_FILENAME" "s3://$BUCKET_NAME/$ZIP_FILE_NAME"
echo -e "${GREEN}Upload complete. Track progress in the AWS CodePipeline console:${NC} https://${CDK_DEFAULT_REGION}.console.aws.amazon.com/codesuite/codepipeline/pipelines?region=${CDK_DEFAULT_REGION}"
