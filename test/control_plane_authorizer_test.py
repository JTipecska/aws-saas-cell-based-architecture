import importlib.util
import json
import os
import sys
import unittest
from types import SimpleNamespace

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

REGION = 'us-east-1'
USER_POOL_ID = 'us-east-1_testpool'
APP_CLIENT_ID = 'test-client'
ISSUER = f'https://cognito-idp.{REGION}.amazonaws.com/{USER_POOL_ID}'
METHOD_ARN = 'arn:aws:execute-api:us-east-1:123456789012:abcde12345/prod/GET/ListCells'

os.environ['AWS_REGION'] = REGION
os.environ['IDP_DETAILS'] = json.dumps({
    'name': 'Cognito',
    'details': {
        'userPoolId': USER_POOL_ID,
        'appClientId': APP_CLIENT_ID,
    },
})
os.environ['REQUIRED_GROUP'] = 'cell-administrators'

MODULE_PATH = os.path.join(
    os.path.dirname(__file__),
    '../lib/saas-management/cell-management-system/src/lambdas/Authorizer/controlPlaneAuthorizer.py',
)
spec = importlib.util.spec_from_file_location('control_plane_authorizer', MODULE_PATH)
authorizer = importlib.util.module_from_spec(spec)
sys.modules['control_plane_authorizer'] = authorizer
spec.loader.exec_module(authorizer)


def create_key_pair():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_pem = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return private_pem, public_pem


PRIVATE_KEY, PUBLIC_KEY = create_key_pair()
OTHER_PRIVATE_KEY, _ = create_key_pair()


class FakeJwksClient:
    def __init__(self, key):
        self.key = key

    def get_signing_key_from_jwt(self, token):
        return SimpleNamespace(key=self.key)


class ControlPlaneAuthorizerTest(unittest.TestCase):
    def setUp(self):
        authorizer._jwks_client = FakeJwksClient(PUBLIC_KEY)

    def make_token(self, **overrides):
        now = int(__import__('time').time())
        claims = {
            'sub': 'user-1',
            'cognito:username': 'admin',
            'iss': ISSUER,
            'aud': APP_CLIENT_ID,
            'token_use': 'id',
            'exp': now + 3600,
            'iat': now - 10,
            'cognito:groups': ['cell-administrators'],
        }
        claims.update(overrides)
        return jwt.encode(claims, PRIVATE_KEY, algorithm='RS256', headers={'kid': 'test-key'})

    def event(self, token=None, raw_header=None):
        if raw_header is not None:
            header = raw_header
        else:
            header = f'Bearer {token}'
        return {
            'authorizationToken': header,
            'methodArn': METHOD_ARN,
        }

    def test_missing_authorization_header_is_unauthorized(self):
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler({'methodArn': METHOD_ARN}, None)

    def test_malformed_authorization_header_is_unauthorized(self):
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(raw_header='Bearer'), None)
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(raw_header='Basic abc'), None)

    def test_invalid_signature_is_unauthorized(self):
        token = jwt.encode(
            {
                'sub': 'user-1',
                'iss': ISSUER,
                'aud': APP_CLIENT_ID,
                'token_use': 'id',
                'exp': 4102444800,
                'cognito:groups': ['cell-administrators'],
            },
            OTHER_PRIVATE_KEY,
            algorithm='RS256',
        )
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(token), None)

    def test_wrong_issuer_is_unauthorized(self):
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(self.make_token(iss='https://example.com')), None)

    def test_wrong_audience_is_unauthorized(self):
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(self.make_token(aud='other-client')), None)

    def test_access_token_is_unauthorized(self):
        with self.assertRaisesRegex(Exception, '^Unauthorized$'):
            authorizer.handler(self.event(self.make_token(token_use='access')), None)

    def test_user_without_administrator_group_gets_explicit_deny(self):
        response = authorizer.handler(self.event(self.make_token(**{'cognito:groups': ['users']})), None)
        statement = response['policyDocument']['Statement'][0]
        self.assertEqual(statement['Effect'], 'Deny')
        self.assertEqual(statement['Action'], 'execute-api:Invoke')

    def test_non_list_group_claim_gets_explicit_deny(self):
        response = authorizer.handler(
            self.event(self.make_token(**{'cognito:groups': 'cell-administrators'})),
            None,
        )
        self.assertEqual(response['policyDocument']['Statement'][0]['Effect'], 'Deny')

    def test_administrator_gets_allow_for_the_api_stage(self):
        # The Allow covers the stage so a cached result does not deny the
        # administrator's next call to a different method.
        response = authorizer.handler(self.event(self.make_token()), None)
        statement = response['policyDocument']['Statement'][0]
        self.assertEqual(statement['Effect'], 'Allow')
        self.assertEqual(
            statement['Resource'],
            'arn:aws:execute-api:us-east-1:123456789012:abcde12345/prod/*/*',
        )
        self.assertEqual(response['context']['userName'], 'admin')
        self.assertEqual(response['context']['groups'], 'cell-administrators')

    def test_malformed_method_arn_is_unauthorized_not_an_error(self):
        for method_arn in ['', 'not-an-arn', 'arn:aws:execute-api:us-east-1:123:x']:
            with self.assertRaisesRegex(Exception, '^Unauthorized$'):
                authorizer.handler(
                    {'authorizationToken': f'Bearer {self.make_token()}', 'methodArn': method_arn},
                    None,
                )

    def test_deny_covers_the_api_stage(self):
        response = authorizer.handler(self.event(self.make_token(**{'cognito:groups': ['users']})), None)
        self.assertEqual(
            response['policyDocument']['Statement'][0]['Resource'],
            'arn:aws:execute-api:us-east-1:123456789012:abcde12345/prod/*/*',
        )

if __name__ == '__main__':
    unittest.main()