import json
import os
import re
import boto3
import logging
from botocore.exceptions import ClientError

# Initialize clients
dynamodb = boto3.resource('dynamodb')

logger = logging.getLogger()
logger.setLevel(logging.INFO)

ID_PATTERN = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
MAX_CELL_NAME_LENGTH = 128


def response(status_code, body):
    return {'statusCode': status_code, 'body': json.dumps(body)}


def handler(event, context):
    logger.info('Received %s %s', event.get('httpMethod'), event.get('resource'))

    body = event.get('body')
    if not body:
        return response(400, {'error': 'WaveNumber, CellName or both must be provided'})
    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        logger.error('Invalid JSON in request body')
        return response(400, {'error': 'Invalid JSON in request body'})
    if not isinstance(data, dict):
        return response(400, {'error': 'Request body must be a JSON object'})

    cell_id = data.get('CellId')
    cell_name = data.get('CellName')
    cell_wave_number = data.get('WaveNumber')

    if not isinstance(cell_id, str) or not ID_PATTERN.match(cell_id):
        return response(400, {'error': 'CellId must be lowercase letters, digits or hyphens'})
    if cell_name is None and cell_wave_number is None:
        return response(400, {'error': 'WaveNumber or CellName not present'})
    if cell_name is not None and (not isinstance(cell_name, str) or not 0 < len(cell_name) <= MAX_CELL_NAME_LENGTH):
        return response(400, {'error': f'CellName must be 1-{MAX_CELL_NAME_LENGTH} characters'})
    if cell_wave_number is not None and (
        isinstance(cell_wave_number, bool) or not isinstance(cell_wave_number, int) or cell_wave_number < 1
    ):
        return response(400, {'error': 'WaveNumber must be a positive integer'})

    updates = []
    values = {}
    if cell_name is not None:
        updates.append('cell_name = :cn')
        values[':cn'] = cell_name
    if cell_wave_number is not None:
        updates.append('wave_number = :wn')
        values[':wn'] = cell_wave_number

    ddb_table = dynamodb.Table(os.environ.get('CELL_MANAGEMENT_TABLE'))
    try:
        ddb_table.update_item(
            Key={'PK': cell_id},
            UpdateExpression='set ' + ', '.join(updates),
            # Update only an existing cell. Without this, update_item would
            # create a new, incomplete cell record for an unknown CellId.
            ConditionExpression='attribute_exists(PK)',
            ExpressionAttributeValues=values,
        )
    except ClientError as e:
        if e.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return response(404, {'error': 'Cell not found'})
        logger.error('Error updating cell: %s', e.response.get('Error', {}).get('Code'))
        return response(500, {'error': 'Error updating cell'})

    logger.info('Cell update completed')
    return response(200, {'CellId': cell_id, 'Status': 'updated'})
