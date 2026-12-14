# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

import json
import logging
import os
import re

import jwt
from jwt import PyJWKClient

logger = logging.getLogger()
logger.setLevel(logging.INFO)

REGION = os.environ['AWS_REGION']
IDP_DETAILS = json.loads(os.environ['IDP_DETAILS'])
REQUIRED_GROUP = os.environ.get('REQUIRED_GROUP', 'cell-administrators')
USER_POOL_ID = IDP_DETAILS['details']['userPoolId']
APP_CLIENT_ID = IDP_DETAILS['details']['appClientId']
ISSUER = f'https://cognito-idp.{REGION}.amazonaws.com/{USER_POOL_ID}'

_jwks_client = None


def get_jwks_client():
    global _jwks_client
    if _jwks_client is None:
        _jwks_client = PyJWKClient(
            f'{ISSUER}/.well-known/jwks.json',
            cache_keys=True,
            timeout=3,
        )
    return _jwks_client


METHOD_ARN_PATTERN = re.compile(
    r'^arn:(aws[a-z-]*):execute-api:([a-z0-9-]+):(\d{12}):([a-z0-9]+)/([A-Za-z0-9_-]+)/([A-Z]+|\*)/.*$'
)


def stage_arn(method_arn):
    """Returns the ARN covering every method on the calling API stage, or None."""
    match = METHOD_ARN_PATTERN.match(method_arn or '')
    if not match:
        return None
    partition, region, account_id, api_id, stage, _method = match.groups()
    return f'arn:{partition}:execute-api:{region}:{account_id}:{api_id}/{stage}/*/*'


def policy(principal_id, effect, resource):
    return {
        'principalId': principal_id,
        'policyDocument': {
            'Version': '2012-10-17',
            'Statement': [{
                'Action': 'execute-api:Invoke',
                'Effect': effect,
                'Resource': resource,
            }],
        },
    }


def deny_all(principal_id, resource, reason):
    logger.warning('Authorization denied: %s', reason)
    return policy(principal_id, 'Deny', resource)


def allow_stage(principal_id, resource, user_name, groups):
    # Every control-plane method requires the same administrator group, so the
    # Allow covers the whole stage. A narrower per-method Allow would be cached
    # by API Gateway for this token and wrongly deny the caller's next method.
    return {
        **policy(principal_id, 'Allow', resource),
        'context': {
            'userName': user_name,
            'groups': ','.join(groups),
        },
    }


def handler(event, context):
    resource = stage_arn(event.get('methodArn'))
    if resource is None:
        logger.warning('Authorization denied: malformed method ARN')
        raise Exception('Unauthorized')

    authorization = event.get('authorizationToken', '')
    parts = authorization.split(' ')
    if len(parts) != 2 or parts[0] != 'Bearer' or not parts[1]:
        raise Exception('Unauthorized')

    try:
        claims = validate_jwt(parts[1])
    except Exception as error:
        logger.warning('Token validation failed: %s', type(error).__name__)
        raise Exception('Unauthorized')

    groups = claims.get('cognito:groups', [])
    if not isinstance(groups, list):
        groups = []

    principal_id = claims.get('sub')
    user_name = claims.get('cognito:username') or claims.get('username') or principal_id
    if REQUIRED_GROUP not in groups:
        return deny_all(principal_id, resource, 'missing required administrator group')

    return allow_stage(principal_id, resource, user_name, groups)


def validate_jwt(token):
    signing_key = get_jwks_client().get_signing_key_from_jwt(token)
    claims = jwt.decode(
        token,
        signing_key.key,
        algorithms=['RS256'],
        audience=APP_CLIENT_ID,
        issuer=ISSUER,
        options={
            'require': ['exp', 'iat', 'iss', 'sub', 'aud', 'token_use'],
        },
    )
    if claims.get('token_use') != 'id':
        raise jwt.InvalidTokenError('Expected an ID token')
    return claims