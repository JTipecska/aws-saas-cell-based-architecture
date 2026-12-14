import importlib.util
import json
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

from botocore.exceptions import ClientError

os.environ['AWS_REGION'] = 'us-east-1'
os.environ['AWS_EC2_METADATA_DISABLED'] = 'true'
os.environ['CELL_MANAGEMENT_TABLE'] = 'cell-management'
os.environ['CELL_ROUTER_KVS_ARN'] = (
    'arn:aws:cloudfront::123456789012:key-value-store/11111111-1111-1111-1111-111111111111'
)

CELL_URL = 'https://abcde12345.execute-api.us-east-1.amazonaws.com/prod/'
CELL = {
    'PK': 'cella1',
    'current_status': 'available',
    'cell_url': CELL_URL,
    'cell_user_pool_id': 'us-east-1_pool',
    'cell_app_client_id': 'clientid',
    'cell_region': 'us-east-1',
}
TENANT = {'PK': 'cella1#tenanta1', 'current_status': 'available'}


def client_error(code):
    return ClientError({'Error': {'Code': code, 'Message': code}}, 'op')


def load_module(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(os.path.dirname(__file__), relative_path))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class TenantRoutingTest(unittest.TestCase):
    def setUp(self):
        self.session_patcher = patch('boto3.session.Session')
        self.resource_patcher = patch('boto3.resource')
        session = self.session_patcher.start()
        resource = self.resource_patcher.start()

        self.kvs = MagicMock()
        session.return_value.client.return_value = self.kvs
        self.kvs.describe_key_value_store.return_value = {'ETag': 'etag'}
        self.kvs.get_key.side_effect = client_error('ResourceNotFoundException')

        self.table = MagicMock()
        resource.return_value.Table.return_value = self.table
        self.items = {'cella1': CELL, 'cella1#tenanta1': TENANT}
        self.table.get_item.side_effect = lambda Key, **_: (
            {'Item': self.items[Key['PK']]} if Key['PK'] in self.items else {}
        )

        self.activate = load_module(
            'activate_tenant',
            '../lib/saas-management/cell-management-system/src/lambdas/ActivateTenant/activateTenant.py',
        )
        self.deactivate = load_module(
            'deactivate_tenant',
            '../lib/saas-management/cell-management-system/src/lambdas/DeactivateTenant/deactivateTenant.py',
        )

    def tearDown(self):
        self.session_patcher.stop()
        self.resource_patcher.stop()

    def activate_request(self, tenant_id='tenanta1', cell_id='cella1'):
        return self.activate.handler({'body': json.dumps({'TenantId': tenant_id, 'CellId': cell_id})}, None)

    def test_activation_writes_complete_routing_record(self):
        response = self.activate_request()
        self.assertEqual(response['statusCode'], 200)
        kwargs = self.kvs.put_key.call_args.kwargs
        self.assertEqual(kwargs['Key'], 'tenanta1')
        self.assertEqual(kwargs['IfMatch'], 'etag')
        self.assertEqual(json.loads(kwargs['Value']), {
            'cellUrl': CELL_URL,
            'userPoolId': 'us-east-1_pool',
            'appClientId': 'clientid',
            'region': 'us-east-1',
        })

    def test_activation_rejects_ids_that_could_collide_with_the_key_separator(self):
        response = self.activate_request(tenant_id='a#b')
        self.assertEqual(response['statusCode'], 400)
        self.table.get_item.assert_not_called()
        self.kvs.put_key.assert_not_called()

    def test_missing_cell_returns_404(self):
        response = self.activate_request(cell_id='missing1')
        self.assertEqual(response['statusCode'], 404)
        self.assertIn('Cell not found', response['body'])

    def test_missing_tenant_returns_404(self):
        response = self.activate_request(tenant_id='missing1')
        self.assertEqual(response['statusCode'], 404)
        self.assertIn('Tenant not found', response['body'])

    def test_unavailable_cell_returns_409(self):
        self.items['cella1'] = {**CELL, 'current_status': 'creating'}
        self.assertEqual(self.activate_request()['statusCode'], 409)

    def test_activation_requires_the_cell_region(self):
        self.items['cella1'] = {k: v for k, v in CELL.items() if k != 'cell_region'}
        response = self.activate_request()
        self.assertEqual(response['statusCode'], 422)
        self.kvs.put_key.assert_not_called()

    def test_activation_rejects_a_cell_url_outside_api_gateway(self):
        self.items['cella1'] = {**CELL, 'cell_url': 'https://attacker.example.com/prod'}
        self.assertEqual(self.activate_request()['statusCode'], 422)
        self.kvs.put_key.assert_not_called()

    def test_activation_rejects_a_cell_url_in_another_region(self):
        self.items['cella1'] = {**CELL, 'cell_url': 'https://abcde12345.execute-api.eu-west-1.amazonaws.com/prod'}
        self.assertEqual(self.activate_request()['statusCode'], 422)

    def test_activation_does_not_overwrite_another_cells_routing(self):
        self.kvs.get_key.side_effect = None
        self.kvs.get_key.return_value = {'Value': json.dumps({
            'cellUrl': 'https://zzzzz99999.execute-api.us-east-1.amazonaws.com/prod/',
            'userPoolId': 'us-east-1_other',
            'appClientId': 'other',
            'region': 'us-east-1',
        })}
        response = self.activate_request()
        self.assertEqual(response['statusCode'], 409)
        self.kvs.put_key.assert_not_called()

    def test_activation_is_idempotent_for_the_same_cell(self):
        self.kvs.get_key.side_effect = None
        self.kvs.get_key.return_value = {'Value': json.dumps({
            'cellUrl': CELL_URL, 'userPoolId': 'us-east-1_pool', 'appClientId': 'clientid', 'region': 'us-east-1',
        })}
        self.assertEqual(self.activate_request()['statusCode'], 200)

    def test_activation_replaces_a_legacy_plain_url_record(self):
        self.kvs.get_key.side_effect = None
        self.kvs.get_key.return_value = {'Value': CELL_URL}
        self.assertEqual(self.activate_request()['statusCode'], 200)

    def test_activation_retries_on_etag_conflict(self):
        self.kvs.put_key.side_effect = [client_error('ConflictException'), {}]
        self.assertEqual(self.activate_request()['statusCode'], 200)
        self.assertEqual(self.kvs.put_key.call_count, 2)
        self.assertEqual(self.kvs.describe_key_value_store.call_count, 2)

    def test_activation_returns_500_on_kvs_failure(self):
        self.kvs.put_key.side_effect = client_error('InternalServerException')
        response = self.activate_request()
        self.assertEqual(response['statusCode'], 500)
        self.assertIn('Failed to write tenant routing', response['body'])

    def test_deactivation_of_a_missing_key_is_idempotent(self):
        self.kvs.delete_key.side_effect = client_error('ResourceNotFoundException')
        response = self.deactivate.handler({'body': json.dumps({'TenantId': 'tenanta1'})}, None)
        self.assertEqual(response['statusCode'], 200)

    def test_deactivation_retries_on_etag_conflict(self):
        self.kvs.delete_key.side_effect = [client_error('ConflictException'), {}]
        response = self.deactivate.handler({'body': json.dumps({'TenantId': 'tenanta1'})}, None)
        self.assertEqual(response['statusCode'], 200)
        self.assertEqual(self.kvs.delete_key.call_count, 2)

    def test_deactivation_rejects_invalid_tenant_ids(self):
        response = self.deactivate.handler({'body': json.dumps({'TenantId': 'a#b'})}, None)
        self.assertEqual(response['statusCode'], 400)
        self.kvs.delete_key.assert_not_called()

    def test_deactivation_handler_returns_500_on_kvs_failure(self):
        self.kvs.delete_key.side_effect = client_error('InternalServerException')
        response = self.deactivate.handler({'body': json.dumps({'TenantId': 'tenanta1'})}, None)
        self.assertEqual(response['statusCode'], 500)
        self.assertIn('Failed to remove tenant routing', response['body'])


if __name__ == '__main__':
    unittest.main()
