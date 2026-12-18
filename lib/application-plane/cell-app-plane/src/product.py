from flask import Flask, request, jsonify, Response
import boto3
from botocore.exceptions import NoCredentialsError, PartialCredentialsError, ClientError
import os
import psycopg
from models.product_models import Product
import json
import logging
import uuid

import jwt
from jwt import PyJWKClient
import string
import random

#A function that created a 1MB dummy log entry. This log entry will be used to simulate the failure of logging to Amazon CloudWatch. The 1MB will fill up the logging buffer very fast. 
def generate_large_log_entry(size_mb=1):
    """Generate a string of approximately size_mb megabytes"""
    # 1 MB = 1048576 bytes
    # Using ASCII letters for the content
    chars = string.ascii_letters + string.digits
    return ''.join(random.choice(chars) for _ in range(1048576))

secrets_manager = boto3.client('secretsmanager', region_name=os.environ['AWS_REGION'])

app = Flask(__name__)
app.logger.setLevel(logging.INFO)

REGION = os.environ['AWS_REGION']
USER_POOL_ID = os.environ['CELL_USER_POOL_ID']
APP_CLIENT_ID = os.environ['CELL_APP_CLIENT_ID']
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


def verify_token(token):
    signing_key = get_jwks_client().get_signing_key_from_jwt(token)
    claims = jwt.decode(
        token,
        signing_key.key,
        algorithms=['RS256'],
        audience=APP_CLIENT_ID,
        issuer=ISSUER,
        options={'require': ['exp', 'iat', 'iss', 'sub', 'aud', 'token_use']},
    )
    if claims.get('token_use') != 'id':
        raise jwt.InvalidTokenError('Expected an ID token')
    return claims


def get_tenant_id(request):
    authorization = request.headers.get('Authorization', '')
    parts = authorization.split(' ')
    if len(parts) != 2 or parts[0] != 'Bearer' or not parts[1]:
        return None
    try:
        claims = verify_token(parts[1])
    except Exception as error:
        app.logger.warning('Token validation failed: %s', type(error).__name__)
        return None
    tenant_id = claims.get('custom:tenantId')
    if not isinstance(tenant_id, str):
        return None
    # API Gateway adds this header from the verified authorizer context.
    # Requiring it prevents a direct VPC caller from choosing another tenant
    # with a forged header.
    if request.headers.get('tenantId') != tenant_id:
        return None
    return tenant_id

def get_tenant_secret(tenant_id):
    # New cells use cell-scoped secret names so a tenant can be migrated
    # between cells in one account. Fall back to the legacy name so cells
    # created before that change keep working.
    names = []
    cell_id = os.environ.get('CELL_ID')
    if cell_id:
        names.append(f'{cell_id}-{tenant_id}Credentials')
    names.append(f'{tenant_id}Credentials')

    last_error = None
    for name in names:
        try:
            response = secrets_manager.get_secret_value(SecretId=name)
            break
        except ClientError as error:
            if error.response.get('Error', {}).get('Code') not in (
                'ResourceNotFoundException', 'AccessDeniedException'
            ):
                raise
            last_error = error
    else:
        raise last_error

    secret_value = response['SecretString']
    #convert string to json
    secret_value = json.loads(secret_value)

    password = secret_value["password"]
    host = secret_value["host"]
    port = secret_value["port"]
    username = secret_value["username"]
    return password, host, port, username

def tenant_connection(tenant_id):
    password, host, port, username = get_tenant_secret(tenant_id)

    connection = psycopg.connect(dbname=tenant_id,
                             host=host,
                             port=port,
                             user=username,
                             password=password,
                             sslmode='require',
                             autocommit=True)
    return connection

@app.route('/')
def home():
    return "Welcome to ProductService!!"

@app.route('/health', methods=['GET'])
def health_check():
    health_status = {
        'status': 'UP',
        'details': 'Application is running smoothly!!'
    }
    return jsonify(health_status)


@app.route('/product', methods=['POST'])
def create_product():
    connection = None
    try:
        if os.environ.get('SIMULATE_LOG_FAILURE') == 'true':
            app.logger.info('Simulated log payload: %s', generate_large_log_entry())

        tenant_id = get_tenant_id(request)
        if not tenant_id:
            return jsonify({"error": "Unauthorized"}), 401

        connection = tenant_connection(tenant_id)
        product_info = request.get_json()
        product = Product(**product_info, tenantId=tenant_id)
        connection.execute("INSERT INTO app.products (product_id, product_name, product_description, product_price, tenant_id) VALUES (%s, %s, %s, %s, %s)", (product.productId, product.productName, product.productDescription, product.productPrice, product.tenantId))

    except Exception as error:
        request_id = uuid.uuid4().hex
        app.logger.error('create_product failed (request_id=%s): %s', request_id, error)
        return jsonify({"error": "internal error", "requestId": request_id}), 500
    finally:
        if connection:
            connection.close()

    return jsonify({"message": "product created"}), 200


@app.route('/product', methods=['GET'])
def get_products():
    connection = None
    try:
        tenant_id = get_tenant_id(request)
        if not tenant_id:
            return jsonify({"error": "Unauthorized"}), 401

        connection = tenant_connection(tenant_id)
        cur = connection.execute("SELECT product_id, product_name, product_description, product_price, tenant_id FROM app.products WHERE tenant_id = %s", (tenant_id,))
        results = cur.fetchall()
        products = []
        for record in results:
            product = Product(record[0], record[1], record[2], record[3], record[4])
            products.append(product.__dict__)

        return jsonify(products), 200

    except Exception as error:
        request_id = uuid.uuid4().hex
        app.logger.error('get_products failed (request_id=%s): %s', request_id, error)
        return jsonify({"error": "internal error", "requestId": request_id}), 500
    finally:
        if connection:
            connection.close()

if __name__ == "__main__":
    app.run("0.0.0.0", port=80, debug=False)