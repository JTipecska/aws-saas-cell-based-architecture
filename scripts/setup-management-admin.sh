#!/bin/bash
# Creates a cell-management administrator and enrols a TOTP authenticator.
#
# A new user gets the password you enter. An existing user's password is only
# changed when RESET_PASSWORD=true, so re-running this script cannot silently
# take over another administrator's account.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/deployment-guard.sh"

MANAGEMENT_STACK_NAME="${MANAGEMENT_STACK_NAME:-CellManagementSystem}"

if [[ -z "${CELL_ADMIN_USERNAME:-}" ]]; then
  read -r -p "Admin username: " CELL_ADMIN_USERNAME
fi
if [[ ! "$CELL_ADMIN_USERNAME" =~ ^[A-Za-z0-9._@+-]{1,128}$ ]]; then
  echo "Admin username contains unsupported characters" >&2
  exit 1
fi

if [[ -z "${CELL_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Admin password (14+ characters, upper, lower, digit, symbol): " CELL_ADMIN_PASSWORD
  echo
  read -r -s -p "Confirm password: " CONFIRM_PASSWORD
  echo
  if [[ "$CELL_ADMIN_PASSWORD" != "$CONFIRM_PASSWORD" ]]; then
    echo "Passwords do not match" >&2
    exit 1
  fi
  unset CONFIRM_PASSWORD
fi

stack_output() {
  aws cloudformation describe-stacks --stack-name "$MANAGEMENT_STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}

USER_POOL_ID=$(stack_output UserPoolId)
CLIENT_ID=$(stack_output UserPoolClientId)
for value in "$USER_POOL_ID" "$CLIENT_ID"; do
  if [[ -z "$value" || "$value" == "None" ]]; then
    echo "Management user pool or client not found in stack $MANAGEMENT_STACK_NAME" >&2
    exit 1
  fi
done

if aws cognito-idp admin-get-user \
    --user-pool-id "$USER_POOL_ID" \
    --username "$CELL_ADMIN_USERNAME" >/dev/null 2>&1; then
  if [[ "${RESET_PASSWORD:-false}" == "true" ]]; then
    echo "Resetting the password for existing user $CELL_ADMIN_USERNAME"
    aws cognito-idp admin-set-user-password \
      --user-pool-id "$USER_POOL_ID" \
      --username "$CELL_ADMIN_USERNAME" \
      --password "$CELL_ADMIN_PASSWORD" \
      --permanent >/dev/null
  else
    echo "User $CELL_ADMIN_USERNAME exists. Signing in with the password you entered."
  fi
else
  echo "Creating user $CELL_ADMIN_USERNAME"
  aws cognito-idp admin-create-user \
    --user-pool-id "$USER_POOL_ID" \
    --username "$CELL_ADMIN_USERNAME" \
    --message-action SUPPRESS >/dev/null
  aws cognito-idp admin-set-user-password \
    --user-pool-id "$USER_POOL_ID" \
    --username "$CELL_ADMIN_USERNAME" \
    --password "$CELL_ADMIN_PASSWORD" \
    --permanent >/dev/null
fi

if [[ "${CONFIRM_ADMIN_GROUP:-false}" != "true" ]]; then
  if [[ ! -t 0 && ! -r /dev/tty ]]; then
    echo "Set CONFIRM_ADMIN_GROUP=true to add $CELL_ADMIN_USERNAME to cell-administrators" >&2
    exit 1
  fi
  read -r -p "Add $CELL_ADMIN_USERNAME to cell-administrators? Type ADD to confirm: " GROUP_CONFIRM < /dev/tty
  [[ "$GROUP_CONFIRM" == "ADD" ]] || { echo "Aborted"; exit 1; }
fi

aws cognito-idp admin-add-user-to-group \
  --user-pool-id "$USER_POOL_ID" \
  --username "$CELL_ADMIN_USERNAME" \
  --group-name cell-administrators

if ! AUTH_RESPONSE=$(aws cognito-idp admin-initiate-auth \
    --user-pool-id "$USER_POOL_ID" \
    --client-id "$CLIENT_ID" \
    --auth-flow ADMIN_USER_PASSWORD_AUTH \
    --auth-parameters "USERNAME=${CELL_ADMIN_USERNAME},PASSWORD=${CELL_ADMIN_PASSWORD}" 2>/dev/null); then
  echo "Sign-in failed for $CELL_ADMIN_USERNAME. Check the password, or set RESET_PASSWORD=true." >&2
  exit 1
fi
unset CELL_ADMIN_PASSWORD

CHALLENGE_NAME=$(jq -r '.ChallengeName // empty' <<< "$AUTH_RESPONSE")

if [[ "$CHALLENGE_NAME" == "SOFTWARE_TOKEN_MFA" ]]; then
  echo "MFA is already configured for $CELL_ADMIN_USERNAME"
  exit 0
fi

if [[ "$CHALLENGE_NAME" != "MFA_SETUP" ]]; then
  echo "Unexpected Cognito challenge: ${CHALLENGE_NAME:-none}" >&2
  exit 1
fi

SESSION=$(jq -r '.Session' <<< "$AUTH_RESPONSE")
ASSOCIATE_RESPONSE=$(aws cognito-idp associate-software-token --session "$SESSION")
SECRET_CODE=$(jq -r '.SecretCode' <<< "$ASSOCIATE_RESPONSE")
SESSION=$(jq -r '.Session' <<< "$ASSOCIATE_RESPONSE")

# Write the secret to the terminal only, never to stdout, so it does not end up
# in redirected output or CI logs.
if [[ ! -w /dev/tty ]]; then
  echo "MFA enrolment needs an interactive terminal" >&2
  exit 1
fi
{
  echo "Add this secret to your authenticator app (it is shown once):"
  echo "  $SECRET_CODE"
  echo "  otpauth://totp/CellManagement:${CELL_ADMIN_USERNAME}?secret=${SECRET_CODE}&issuer=CellManagement"
} > /dev/tty
unset SECRET_CODE ASSOCIATE_RESPONSE
read -r -p "Enter the 6-digit code from your authenticator app: " TOTP_CODE < /dev/tty

VERIFY_RESPONSE=$(aws cognito-idp verify-software-token \
  --session "$SESSION" \
  --user-code "$TOTP_CODE")

if [[ $(jq -r '.Status // empty' <<< "$VERIFY_RESPONSE") != "SUCCESS" ]]; then
  echo "Failed to verify the authenticator code" >&2
  exit 1
fi

aws cognito-idp admin-set-user-mfa-preference \
  --user-pool-id "$USER_POOL_ID" \
  --username "$CELL_ADMIN_USERNAME" \
  --software-token-mfa-settings Enabled=true,PreferredMfa=true

echo "MFA configured for $CELL_ADMIN_USERNAME"
