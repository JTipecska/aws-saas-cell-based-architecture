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


def load_update_cell():
    path = os.path.join(
        os.path.dirname(__file__),
        '../lib/saas-management/cell-management-system/src/lambdas/UpdateCell/updateCell.py',
    )
    spec = importlib.util.spec_from_file_location('update_cell', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules['update_cell'] = module
    spec.loader.exec_module(module)
    return module


class UpdateCellTest(unittest.TestCase):
    def setUp(self):
        self.resource_patcher = patch('boto3.resource')
        resource = self.resource_patcher.start()
        self.table = MagicMock()
        resource.return_value.Table.return_value = self.table
        self.update_cell = load_update_cell()

    def tearDown(self):
        self.resource_patcher.stop()

    def call(self, body):
        return self.update_cell.handler({'body': json.dumps(body), 'httpMethod': 'PUT', 'resource': '/UpdateCell'}, None)

    def test_updates_an_existing_cell_only(self):
        response = self.call({'CellId': 'cella1', 'WaveNumber': 2, 'CellName': 'gold'})
        self.assertEqual(response['statusCode'], 200)
        kwargs = self.table.update_item.call_args.kwargs
        self.assertEqual(kwargs['ConditionExpression'], 'attribute_exists(PK)')
        self.assertEqual(kwargs['UpdateExpression'], 'set cell_name = :cn, wave_number = :wn')

    def test_unknown_cell_returns_404_instead_of_creating_a_record(self):
        self.table.update_item.side_effect = ClientError(
            {'Error': {'Code': 'ConditionalCheckFailedException', 'Message': 'x'}}, 'UpdateItem')
        self.assertEqual(self.call({'CellId': 'missing1', 'WaveNumber': 2})['statusCode'], 404)

    def test_rejects_invalid_input(self):
        for body in [
            {'CellId': 'a#b', 'WaveNumber': 2},
            {'CellId': 'cella1'},
            {'CellId': 'cella1', 'WaveNumber': 0},
            {'CellId': 'cella1', 'WaveNumber': True},
            {'CellId': 'cella1', 'CellName': ''},
        ]:
            self.assertEqual(self.call(body)['statusCode'], 400, body)
        self.table.update_item.assert_not_called()


if __name__ == '__main__':
    unittest.main()
