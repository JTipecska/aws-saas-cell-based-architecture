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
os.environ['ALLOWED_OU_IDS'] = json.dumps(['ou-abcd-11111111'])


def load_module():
    path = os.path.join(
        os.path.dirname(__file__),
        '../lib/saas-management/cell-management-system/src/lambdas/AccountAutomation/accountAutomation.py',
    )
    spec = importlib.util.spec_from_file_location('account_automation', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules['account_automation'] = module
    spec.loader.exec_module(module)
    return module


def lifecycle_event(event_name, status_key, state='SUCCEEDED', account_id='111122223333', ou_id='ou-abcd-11111111'):
    return {
        'source': 'aws.controltower',
        'detail-type': 'AWS Service Event via CloudTrail',
        'detail': {
            'eventName': event_name,
            'serviceEventDetails': {
                status_key: {
                    'account': {'accountId': account_id, 'accountName': 'cell-account'},
                    'organizationalUnit': {
                        'organizationalUnitId': ou_id,
                        'organizationalUnitName': 'Cells',
                    },
                    'state': state,
                },
            },
        },
    }


class AccountAutomationTest(unittest.TestCase):
    def setUp(self):
        self.resource_patcher = patch('boto3.resource')
        self.client_patcher = patch('boto3.client')
        resource = self.resource_patcher.start()
        self.events = self.client_patcher.start().return_value
        self.events.put_events.return_value = {'FailedEntryCount': 0}
        self.table = MagicMock()
        resource.return_value.Table.return_value = self.table
        self.module = load_module()

    def tearDown(self):
        self.resource_patcher.stop()
        self.client_patcher.stop()

    def test_registers_a_successfully_created_account(self):
        response = self.module.handler(
            lifecycle_event('CreateManagedAccount', 'createManagedAccountStatus'), None)
        self.assertEqual(response, {'status': 'registered', 'accountId': '111122223333'})
        item = self.table.update_item.call_args.kwargs
        self.assertEqual(item['Key'], {'PK': 'ACCOUNT#111122223333'})
        self.assertEqual(item['ExpressionAttributeValues'][':entityType'], 'CELL_ACCOUNT')
        self.events.put_events.assert_called_once()
        entry = self.events.put_events.call_args.kwargs['Entries'][0]
        self.assertEqual(entry['DetailType'], 'CellAccountAvailable')
        self.assertEqual(json.loads(entry['Detail'])['accountId'], '111122223333')

    def test_registers_an_updated_account(self):
        response = self.module.handler(
            lifecycle_event('UpdateManagedAccount', 'updateManagedAccountStatus'), None)
        self.assertEqual(response['status'], 'registered')
        self.assertEqual(
            self.table.update_item.call_args.kwargs['ExpressionAttributeValues'][':event'],
            'UpdateManagedAccount',
        )

    def test_ignores_failed_lifecycle_events(self):
        response = self.module.handler(
            lifecycle_event('CreateManagedAccount', 'createManagedAccountStatus', state='FAILED'), None)
        self.assertEqual(response, {'status': 'ignored'})
        self.table.update_item.assert_not_called()
        self.events.put_events.assert_not_called()

    def test_fails_when_the_event_cannot_be_published(self):
        self.events.put_events.return_value = {'FailedEntryCount': 1, 'Entries': []}
        with self.assertRaises(RuntimeError):
            self.module.handler(
                lifecycle_event('CreateManagedAccount', 'createManagedAccountStatus'), None)

    def test_ignores_accounts_outside_the_allowed_ou(self):
        response = self.module.handler(
            lifecycle_event('CreateManagedAccount', 'createManagedAccountStatus', ou_id='ou-abcd-22222222'),
            None,
        )
        self.assertEqual(response, {'status': 'ignored'})
        self.table.update_item.assert_not_called()

    def test_rejects_an_invalid_account_id(self):
        with self.assertRaises(ValueError):
            self.module.handler(
                lifecycle_event('CreateManagedAccount', 'createManagedAccountStatus', account_id='123'),
                None,
            )

    def test_ignores_other_events(self):
        self.assertEqual(self.module.handler({'detail': {'eventName': 'EnableControl'}}, None),
                         {'status': 'ignored'})


if __name__ == '__main__':
    unittest.main()
