import json
import logging
import os
import re

import boto3
import psycopg
from psycopg import sql

logger = logging.getLogger()
logger.setLevel(logging.INFO)

secrets_manager = boto3.client('secretsmanager')

TENANT_ID_PATTERN = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
CELL_ID = os.environ['CELL_ID']


def handler(event, context):
    try:
        creds_secret_name = os.getenv('DB_CRED_SECRET_NAME')
        tenant_state = event.get('tenantState')
        tenant_id = event.get('tenantId')
        tenant_secret_name = event.get('tenantSecretName')

        if not isinstance(tenant_id, str) or not TENANT_ID_PATTERN.match(tenant_id):
            raise ValueError('Invalid tenantId')
        if tenant_secret_name not in (
            f'{CELL_ID}-{tenant_id}Credentials',
            f'{tenant_id}Credentials',
        ):
            raise ValueError('tenantSecretName does not match the tenant')

        password, username, host, port = get_secret_value(creds_secret_name)
        tenant_password, tenant_username, tenant_host, tenant_port = get_secret_value(tenant_secret_name)

        connection = psycopg.connect(dbname='postgres',
                                     host=host,
                                     port=port,
                                     user=username,
                                     password=password,
                                     sslmode='require',
                                     autocommit=True)

        if tenant_state == 'PROVISION':
            # Identifiers cannot be bound as driver parameters, so compose them
            # with psycopg.sql.Identifier.
            query(connection, sql.SQL("CREATE DATABASE {0};").format(sql.Identifier(tenant_id)))
            connection.close()

            connection = psycopg.connect(dbname=tenant_id,
                                         host=host,
                                         port=port,
                                         user=username,
                                         password=password,
                                         sslmode='require',
                                         autocommit=True)

            with open(os.path.join(os.path.dirname(__file__), 'tenant-provisioning.sql'), 'r') as f:
                sql_script = f.read()

            run_provisioning_script(connection, sql_script, tenant_id, tenant_password)
            connection.close()
        elif tenant_state == 'DE-PROVISION':
            query(connection, sql.SQL("DROP DATABASE {0};").format(sql.Identifier(tenant_id)))
            query(connection, sql.SQL("DROP USER {0};").format(sql.Identifier(tenant_id)))
            connection.close()
        else:
            return {
                'status': 'ERROR',
                'err': 'INVALID TENANT STATE',
                'message': 'INVALID TENANT STATE'
            }
        return {
            'status': 'OK',
            'results': "tenant created"
        }
    except Exception as err:
        # Do not swallow provisioning failures: the state machine must see them.
        logger.error(
            'Tenant provisioning failed (tenantState=%s, tenantId=%s): %s',
            event.get('tenantState'), event.get('tenantId'), err,
        )
        raise

def run_provisioning_script(connection, sql_script, tenant_id, tenant_password):
    """Execute the tenant provisioning script with hardened SQL construction.

    The script contains two kinds of substitutions:

    * `<tenant_id>` — used only in identifier positions (role names and the
      database name in GRANT statements). Identifiers cannot be bound as
      driver parameters in PostgreSQL, so each occurrence is composed via
      psycopg.sql.Identifier for safe, correctly-quoted composition.
      MAINTAINER REVIEW (Req 9.3): these identifier statements are flagged
      for review.
    * `<tenant_pwd>` — a value position (the role password). PostgreSQL does not
      accept a bind parameter in the CREATE ROLE ... PASSWORD clause, so it is
      composed with psycopg.sql.Literal, which safely quotes/escapes the value
      as a string literal (injection-safe, not raw interpolation) (Req 9.1).

    Statements are executed individually and in their original order. The
    effective SQL executed is equivalent to the original script.
    """
    tenant_ident = sql.Identifier(tenant_id)

    statements = [stmt.strip() for stmt in sql_script.split(';') if stmt.strip()]
    for stmt in statements:
        has_password = '<tenant_pwd>' in stmt
        has_identifier = '<tenant_id>' in stmt

        if has_password:
            # The role password is a value position, but PostgreSQL does NOT
            # accept a bind parameter in the CREATE ROLE ... PASSWORD clause —
            # it requires a string literal. Compose it with psycopg.sql.Literal,
            # which safely quotes/escapes the value (injection-safe, not raw
            # interpolation) while satisfying the grammar. Identifier position
            # -> safe identifier via sql.Identifier.
            composed = sql.SQL(
                stmt.replace('<tenant_id>', '{tenant_ident}')
                    .replace("'<tenant_pwd>'", '{tenant_pwd}')
            ).format(tenant_ident=tenant_ident, tenant_pwd=sql.Literal(tenant_password))
            query(connection, composed)
        elif has_identifier:
            composed = sql.SQL(
                stmt.replace('<tenant_id>', '{tenant_ident}')
            ).format(tenant_ident=tenant_ident)
            query(connection, composed)
        else:
            query(connection, sql.SQL(stmt))

def query(connection, sql_statement, params=None):
    connection.execute(sql_statement, params)    

def get_secret_value(secret_id):
    response = secrets_manager.get_secret_value(SecretId=secret_id)
    secret_value = response['SecretString']

    #convert string to json
    secret_value = json.loads(secret_value)
    
    password = secret_value["password"]
    username = secret_value["username"]
    host = secret_value["host"]
    port = secret_value["port"]
    
    return password, username, host, port
