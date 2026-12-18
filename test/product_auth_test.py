import importlib.util
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

os.environ['AWS_REGION'] = 'us-east-1'
os.environ['AWS_EC2_METADATA_DISABLED'] = 'true'
os.environ['CELL_ID'] = 'cella1'
os.environ['CELL_USER_POOL_ID'] = 'us-east-1_pool'
os.environ['CELL_APP_CLIENT_ID'] = 'clientid'

SRC = os.path.join(os.path.dirname(__file__), '../lib/application-plane/cell-app-plane/src')
sys.path.insert(0, SRC)


def load_product():
    spec = importlib.util.spec_from_file_location('product_service', os.path.join(SRC, 'product.py'))
    module = importlib.util.module_from_spec(spec)
    sys.modules['product_service'] = module
    spec.loader.exec_module(module)
    return module


class ProductAuthTest(unittest.TestCase):
    def setUp(self):
        self.client_patcher = patch('boto3.client')
        self.client_patcher.start()
        self.product = load_product()
        self.product._jwks_client = MagicMock()
        self.product._jwks_client.get_signing_key_from_jwt.return_value = MagicMock(key='key')

    def tearDown(self):
        self.client_patcher.stop()

    def request(self, authorization=None, tenant_header=None):
        request = MagicMock()
        headers = {}
        if authorization is not None:
            headers['Authorization'] = authorization
        if tenant_header is not None:
            headers['tenantId'] = tenant_header
        request.headers = headers
        return request

    def test_rejects_missing_or_malformed_authorization(self):
        self.assertIsNone(self.product.get_tenant_id(self.request(tenant_header='tenanta1')))
        self.assertIsNone(self.product.get_tenant_id(self.request('Basic abc', 'tenanta1')))
        self.assertIsNone(self.product.get_tenant_id(self.request('Bearer a.b.c', 'tenanta1')))

    def test_rejects_a_token_that_fails_verification(self):
        with patch.object(self.product.jwt, 'decode', side_effect=Exception('bad signature')):
            self.assertIsNone(self.product.get_tenant_id(self.request('Bearer a.b.c', 'tenanta1')))

    def test_accepts_a_verified_token_that_matches_the_gateway_tenant_header(self):
        with patch.object(self.product.jwt, 'decode', return_value={
            'custom:tenantId': 'tenanta1',
            'token_use': 'id',
        }):
            self.assertEqual(
                self.product.get_tenant_id(self.request('Bearer a.b.c', 'tenanta1')),
                'tenanta1',
            )

    def test_rejects_a_tenant_header_that_does_not_match_the_token(self):
        with patch.object(self.product.jwt, 'decode', return_value={
            'custom:tenantId': 'tenanta1',
            'token_use': 'id',
        }):
            self.assertIsNone(self.product.get_tenant_id(self.request('Bearer a.b.c', 'tenantb2')))
            self.assertIsNone(self.product.get_tenant_id(self.request('Bearer a.b.c')))

    def test_rejects_an_access_token(self):
        with patch.object(self.product.jwt, 'decode', return_value={
            'custom:tenantId': 'tenanta1',
            'token_use': 'access',
        }):
            self.assertIsNone(self.product.get_tenant_id(self.request('Bearer a.b.c', 'tenanta1')))

    def test_database_connection_requires_tls(self):
        self.product.get_tenant_secret = MagicMock(return_value=('pw', 'host', 5432, 'user'))
        with patch.object(self.product.psycopg, 'connect') as connect:
            self.product.tenant_connection('tenanta1')
            self.assertEqual(connect.call_args.kwargs['sslmode'], 'require')


if __name__ == '__main__':
    unittest.main()
