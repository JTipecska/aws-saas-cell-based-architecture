#!/bin/bash
# Signs a cell-management administrator in (password + TOTP) and prints the
# ID token on stdout. Source this file, then call get_management_id_token.

MANAGEMENT_STACK_NAME="${MANAGEMENT_STACK_NAME:-CellManagementSystem}"

_management_stack_output() {
  aws cloudformation describe-stacks \
    --stack-name "$MANAGEMENT_STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" \
    --output text
}

get_management_id_token() {
  if [[ -n "${CELL_ADMIN_ID_TOKEN:-}" ]]; then
    printf '%s\n' "$CELL_ADMIN_ID_TOKEN"
    return 0
  fi

  if [[ -z "${CELL_ADMIN_USERNAME:-}" ]]; then
    echo "Set CELL_ADMIN_USERNAME (or CELL_ADMIN_ID_TOKEN)" >&2
    return 1
  fi
  if [[ -z "${CELL_ADMIN_PASSWORD:-}" ]]; then
    read -r -s -p "Password for ${CELL_ADMIN_USERNAME}: " CELL_ADMIN_PASSWORD < /dev/tty
    echo >&2
  fi

  local user_pool_id client_id
  user_pool_id=$(_management_stack_output UserPoolId)
  client_id=$(_management_stack_output UserPoolClientId)

  if [[ -z "$user_pool_id" || "$user_pool_id" == "None" ]]; then
    echo "Management user pool not found in stack $MANAGEMENT_STACK_NAME" >&2
    return 1
  fi
  if [[ -z "$client_id" || "$client_id" == "None" ]]; then
    echo "Management user pool client not found in stack $MANAGEMENT_STACK_NAME" >&2
    return 1
  fi

  local auth_response
  if ! auth_response=$(aws cognito-idp admin-initiate-auth \
      --user-pool-id "$user_pool_id" \
      --client-id "$client_id" \
      --auth-flow ADMIN_USER_PASSWORD_AUTH \
      --auth-parameters "USERNAME=${CELL_ADMIN_USERNAME},PASSWORD=${CELL_ADMIN_PASSWORD}" 2>/dev/null); then
    echo "Sign-in failed for $CELL_ADMIN_USERNAME (wrong password, disabled user, or no access to the pool)" >&2
    return 1
  fi

  local challenge_name
  challenge_name=$(jq -r '.ChallengeName // empty' <<< "$auth_response")

  if [[ "$challenge_name" == "MFA_SETUP" ]]; then
    echo "MFA is not configured for $CELL_ADMIN_USERNAME. Run scripts/setup-management-admin.sh first." >&2
    return 1
  fi

  if [[ "$challenge_name" == "SOFTWARE_TOKEN_MFA" ]]; then
    local session totp_code code_from_env=false
    session=$(jq -r '.Session' <<< "$auth_response")
    if [[ -n "${CELL_ADMIN_TOTP_CODE:-}" ]]; then
      totp_code="$CELL_ADMIN_TOTP_CODE"
      code_from_env=true
    else
      read -r -p "Enter the authenticator code for ${CELL_ADMIN_USERNAME}: " totp_code < /dev/tty
    fi
    if [[ ! "$totp_code" =~ ^[0-9]{6}$ ]]; then
      echo "The authenticator code must be 6 digits" >&2
      return 1
    fi
    if ! auth_response=$(aws cognito-idp admin-respond-to-auth-challenge \
        --user-pool-id "$user_pool_id" \
        --client-id "$client_id" \
        --challenge-name SOFTWARE_TOKEN_MFA \
        --session "$session" \
        --challenge-responses "USERNAME=${CELL_ADMIN_USERNAME},SOFTWARE_TOKEN_MFA_CODE=${totp_code}" 2>/dev/null); then
      if [[ "$code_from_env" == true ]]; then
        echo "The authenticator code was rejected for $CELL_ADMIN_USERNAME (codes expire after 30 seconds and cannot be reused)" >&2
        return 1
      fi
      # Cognito rejects a code this user already redeemed in the same 30-second
      # window. Wait for the next code rather than failing the caller.
      echo "That code was just used. Waiting for a new authenticator code." >&2
      sleep $(( 30 - $(date +%s) % 30 + 1 ))
      read -r -p "Enter the new authenticator code for ${CELL_ADMIN_USERNAME}: " totp_code < /dev/tty
      if ! auth_response=$(aws cognito-idp admin-respond-to-auth-challenge \
          --user-pool-id "$user_pool_id" \
          --client-id "$client_id" \
          --challenge-name SOFTWARE_TOKEN_MFA \
          --session "$session" \
          --challenge-responses "USERNAME=${CELL_ADMIN_USERNAME},SOFTWARE_TOKEN_MFA_CODE=${totp_code}" 2>/dev/null); then
        echo "The authenticator code was rejected for $CELL_ADMIN_USERNAME" >&2
        return 1
      fi
    fi
  elif [[ -n "$challenge_name" ]]; then
    echo "Unsupported Cognito challenge: $challenge_name" >&2
    return 1
  fi

  local id_token
  id_token=$(jq -r '.AuthenticationResult.IdToken // empty' <<< "$auth_response")
  if [[ -z "$id_token" ]]; then
    echo "Authentication failed for $CELL_ADMIN_USERNAME" >&2
    return 1
  fi

  printf '%s\n' "$id_token"
}

# Seconds until the JWT in $1 expires (0 if it cannot be read). Reads the
# unverified exp claim only to decide when to sign in again.
_jwt_seconds_left() {
  local payload exp
  payload=$(cut -d. -f2 <<< "$1" | tr '_-' '/+')
  while (( ${#payload} % 4 )); do payload="${payload}="; done
  exp=$(base64 -d <<< "$payload" 2>/dev/null | jq -r '.exp // 0' 2>/dev/null || echo 0)
  echo $(( ${exp:-0} - $(date +%s) ))
}

# Call in the current shell (not in $(...)) before each request in a long
# polling loop. Signs in again when ID_TOKEN has under two minutes left.
ensure_management_token_fresh() {
  if (( $(_jwt_seconds_left "${ID_TOKEN:-}") < 120 )); then
    echo "Management ID token is about to expire. Signing in again." >&2
    # A pre-supplied token or TOTP code is stale by now, so prompt instead.
    unset CELL_ADMIN_ID_TOKEN CELL_ADMIN_TOTP_CODE
    ID_TOKEN=$(get_management_id_token)
  fi
}
