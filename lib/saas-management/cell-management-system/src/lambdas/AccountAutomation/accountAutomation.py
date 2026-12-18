import json
import logging
import os
import re
from datetime import datetime, timezone

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

dynamodb = boto3.resource('dynamodb')
table = dynamodb.Table(os.environ['CELL_MANAGEMENT_TABLE'])
events = boto3.client('events')

ACCOUNT_ID_PATTERN = re.compile(r'^\d{12}$')
ALLOWED_OU_IDS = set(json.loads(os.environ.get('ALLOWED_OU_IDS', '[]')))
EVENT_BUS = os.environ['CELL_MANAGEMENT_BUS']


def extract_account(event):
    """Returns a normalized account record, or None when nothing should be registered."""
    detail = event.get('detail')
    if not isinstance(detail, dict):
        return None
    event_name = detail.get('eventName')
    service_details = detail.get('serviceEventDetails')
    if not isinstance(service_details, dict):
        return None

    if event_name == 'CreateManagedAccount':
        status = service_details.get('createManagedAccountStatus')
    elif event_name == 'UpdateManagedAccount':
        status = service_details.get('updateManagedAccountStatus')
    else:
        return None
    if not isinstance(status, dict) or status.get('state') != 'SUCCEEDED':
        return None

    account = status.get('account')
    organizational_unit = status.get('organizationalUnit')
    if not isinstance(account, dict) or not isinstance(organizational_unit, dict):
        return None

    account_id = account.get('accountId')
    account_name = account.get('accountName')
    ou_id = organizational_unit.get('organizationalUnitId')
    if not isinstance(account_id, str) or not ACCOUNT_ID_PATTERN.match(account_id):
        raise ValueError('Control Tower event has an invalid accountId')
    if not isinstance(account_name, str) or not account_name:
        raise ValueError('Control Tower event has no accountName')
    if not isinstance(ou_id, str) or not ou_id:
        raise ValueError('Control Tower event has no organizationalUnitId')
    if ALLOWED_OU_IDS and ou_id not in ALLOWED_OU_IDS:
        logger.info('Ignoring account %s in unapproved OU', ou_id)
        return None

    return {
        'accountId': account_id,
        'accountName': account_name,
        'organizationalUnitId': ou_id,
        'event': event_name,
    }


def handler(event, context):
    record = extract_account(event)
    if record is None:
        return {'status': 'ignored'}

    now = datetime.now(timezone.utc).isoformat()
    table.update_item(
        Key={'PK': f"ACCOUNT#{record['accountId']}"},
        UpdateExpression=(
            'SET entityType = :entityType, accountId = :accountId, '
            'accountName = :accountName, organizationalUnitId = :ouId, '
            'accountStatus = if_not_exists(accountStatus, :status), lastEvent = :event, updatedAt = :now, '
            'createdAt = if_not_exists(createdAt, :now)'
        ),
        ExpressionAttributeValues={
            ':entityType': 'CELL_ACCOUNT',
            ':accountId': record['accountId'],
            ':accountName': record['accountName'],
            ':ouId': record['organizationalUnitId'],
            ':status': 'AVAILABLE',
            ':event': record['event'],
            ':now': now,
        },
    )

    detail = {
        'accountId': record['accountId'],
        'accountName': record['accountName'],
        'organizationalUnitId': record['organizationalUnitId'],
        'status': 'AVAILABLE',
    }
    response = events.put_events(Entries=[{
        'Source': 'cellManagement.accountAutomation',
        'DetailType': 'CellAccountAvailable',
        'Detail': json.dumps(detail),
        'EventBusName': EVENT_BUS,
    }])
    if response.get('FailedEntryCount', 0) > 0:
        raise RuntimeError(f"Failed to publish CellAccountAvailable: {response.get('Entries')}")
    logger.info('Registered Control Tower account %s', record['accountId'])
    return {'status': 'registered', 'accountId': record['accountId']}
