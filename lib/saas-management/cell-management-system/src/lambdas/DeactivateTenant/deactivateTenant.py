import json
import os
import re
import boto3
import logging
from botocore.exceptions import ClientError
from botocore.config import Config

logger = logging.getLogger()
logger.setLevel(logging.INFO)

CELL_ROUTER_KVS_ARN = os.environ.get('CELL_ROUTER_KVS_ARN')
ID_PATTERN = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
MAX_KVS_ATTEMPTS = 3

kvsClient = boto3.session.Session().client(
    'cloudfront-keyvaluestore',
    region_name='us-east-1',
    config=Config(tcp_keepalive=True, retries={'mode': 'adaptive'}, signature_version='v4')
)


def response(status_code, body):
    return {'statusCode': status_code, 'body': json.dumps(body)}


def delete_cell_routing_entry(tenant_id):
    """Removes the tenant's routing record. Returns False if it was already absent."""
    for attempt in range(1, MAX_KVS_ATTEMPTS + 1):
        etag = kvsClient.describe_key_value_store(KvsARN=CELL_ROUTER_KVS_ARN).get('ETag')
        try:
            kvsClient.delete_key(KvsARN=CELL_ROUTER_KVS_ARN, Key=tenant_id, IfMatch=etag)
            return True
        except ClientError as e:
            code = e.response.get('Error', {}).get('Code')
            if code == 'ResourceNotFoundException':
                return False
            if code == 'ConflictException' and attempt < MAX_KVS_ATTEMPTS:
                logger.warning('KVS ETag conflict, retrying (attempt %s)', attempt)
                continue
            logger.error('Error removing routing entry: %s', code)
            raise


def handler(event, context):
    logger.info('Processing tenant deactivation')

    body = event.get('body')
    if not body:
        return response(400, {'error': 'Request body is required'})
    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        logger.error('Invalid JSON in request body')
        return response(400, {'error': 'Invalid JSON in request body'})

    tenant_id = data.get('TenantId') if isinstance(data, dict) else None
    if not isinstance(tenant_id, str) or not tenant_id:
        return response(400, {'error': 'TenantId is required'})
    if not ID_PATTERN.match(tenant_id):
        return response(400, {'error': 'TenantId must be lowercase letters, digits or hyphens'})

    try:
        removed = delete_cell_routing_entry(tenant_id)
    except Exception:
        logger.error('Failed to remove tenant routing')
        return response(500, {'error': 'Failed to remove tenant routing'})

    # Deactivation is idempotent: a tenant with no routing record is already inactive.
    logger.info('Tenant deactivation completed (record removed: %s)', removed)
    return response(200, {'TenantId': tenant_id, 'Status': 'INACTIVE'})
