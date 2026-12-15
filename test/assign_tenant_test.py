import importlib.util
import json
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

os.environ['AWS_REGION'] = 'us-east-1'
os.environ['AWS_EC2_METADATA_DISABLED'] = 'true'
os.environ['CELL_MANAGEMENT_TABLE'] = 'cell-management'
os.environ['CELL_MANAGEMENT_BUS'] = 'arn:aws:events:us-east-1:123456789012:event-bus/cell-management'
os.environ['IMAGE_VER_SSM_PARAM_NAME'] = '/saas/image-version'


def load_module():
    path = os.path.join(
        os.path.dirname(__file__),
        '../lib/saas-management/cell-management-system/src/lambdas/AssignTenantToCell/assignTenantToCell.py',
    )
    spec = importlib.util.spec_from_file_location('assign_tenant_to_cell', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules['assign_tenant_to_cell'] = module
    spec.loader.exec_module(module)
    return module


class AssignTenantTest(unittest.TestCase):
    def setUp(self):
        self.client_patcher = patch('boto3.client')
        self.resource_patcher = patch('boto3.resource')
        client = self.client_patcher.start()
        resource = self.resource_patcher.start()

        self.events = MagicMock()
        self.events.put_events.return_value = {'FailedEntryCount': 0}
        self.ssm = MagicMock()
        self.ssm.get_parameter.return_value = {'Parameter': {'Value': '3'}}
        client.side_effect = lambda service: self.events if service == 'events' else self.ssm

        self.table = MagicMock()
        self.table.get_item.return_value = {'Item': {
            'PK': 'cella1',
            'current_status': 'available',
            'cell_utilization': 0,
            'cell_max_capacity': 20,
            'cell_size': 'S',
        }}
        self.table.update_item.return_value = {'Attributes': {'tenant_priority_counter': 10}}
        resource.return_value.Table.return_value = self.table
        self.module = load_module()

    def tearDown(self):
        self.client_patcher.stop()
        self.resource_patcher.stop()

    def request(self, body):
        return self.module.handler({'body': json.dumps(body), 'httpMethod': 'POST', 'resource': '/AssignTenantToCell'}, None)

    def test_uses_a_supplied_tenant_id_for_migration(self):
        response = self.request({
            'CellId': 'cella1',
            'TenantName': 'tenant1',
            'TenantEmail': 'tenant@example.com',
            'TenantTier': 'free',
            'TenantId': 'tenanta1',
        })
        self.assertEqual(response['statusCode'], 200)
        self.assertEqual(json.loads(response['body'])['TenantId'], 'tenanta1')
        self.table.put_item.assert_called_once()
        self.assertEqual(self.table.put_item.call_args.kwargs['Item']['PK'], 'cella1#tenanta1')

    def test_rejects_an_invalid_supplied_tenant_id(self):
        response = self.request({
            'CellId': 'cella1',
            'TenantName': 'tenant1',
            'TenantEmail': 'tenant@example.com',
            'TenantTier': 'free',
            'TenantId': 'Tenant#A',
        })
        self.assertEqual(response['statusCode'], 400)
        self.table.put_item.assert_not_called()

    def test_generates_an_id_when_one_is_not_supplied(self):
        response = self.request({
            'CellId': 'cella1',
            'TenantName': 'tenant1',
            'TenantEmail': 'tenant@example.com',
            'TenantTier': 'free',
        })
        self.assertEqual(response['statusCode'], 200)
        self.assertRegex(json.loads(response['body'])['TenantId'], r'^[a-z][a-z0-9]{8}$')


if __name__ == '__main__':
    unittest.main()
