import { Stack, StackProps, RemovalPolicy, Tags, Duration, CfnOutput } from 'aws-cdk-lib';
import {
  AuthorizationType,
  IdentitySource,
  RestApi,
  TokenAuthorizer,
  LambdaIntegration,
  EndpointType,
  JsonSchemaVersion,
  JsonSchemaType,  
  MethodLoggingLevel,
  LogGroupLogDestination,
  IResource,
  RequestValidator,
} from 'aws-cdk-lib/aws-apigateway';
import { Table, AttributeType, BillingMode, ProjectionType } from 'aws-cdk-lib/aws-dynamodb';
import { Rule, Schedule, EventBus } from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { LogGroup, RetentionDays} from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { IdentityProvider } from './identity-provider-construct';
import { LambdaFunction  } from '../src/lambda-function-construct';
import { KeyValueStore } from 'aws-cdk-lib/aws-cloudfront';
import { CdkNagUtils } from './src/utils/cdk-nag-utils'

export interface CellManagementSystemStackProps extends StackProps
{
  readonly cellToTenantKvsArn: string;
  readonly eventBusArn: string;
  readonly versionSsmParameter: StringParameter;
}

export class CellManagementSystem extends Stack {
  readonly cellManagementTable: Table;

  constructor(scope: Construct, id: string, props: CellManagementSystemStackProps) {
    super(scope, id, props);

    // Handle CDK nag suppressions.
    CdkNagUtils.suppressCDKNag(this);

    Tags.of(this).add('SaaSApplicationService', 'CellManagementSystem');

    const configuredOrigins = this.node.tryGetContext('corsAllowedOrigins') || [];
    const allowedOrigins = Array.isArray(configuredOrigins) ? configuredOrigins : [configuredOrigins];
    if (allowedOrigins.some((origin) => typeof origin !== 'string' || origin === '*')) {
      throw new Error('corsAllowedOrigins must be an explicit list of trusted origins, without wildcards');
    }

    const addCorsPreflight = (resource: IResource, methods: string[]) => {
      if (allowedOrigins.length === 0) {
        return;
      }
      resource.addCorsPreflight({
        allowOrigins: allowedOrigins,
        allowMethods: methods,
        allowHeaders: [
          'Content-Type',
          'X-Amz-Date',
          'Authorization',
          'X-Api-Key',
          'X-Amz-Security-Token',
          'X-Amz-User-Agent',
        ],
      });
    };

    const identityProvider = new IdentityProvider(this, 'IdentityProvider');
    const idpDetails = identityProvider.identityDetails;

    const cellManagementBus = EventBus.fromEventBusArn(this, 'eventBus', props.eventBusArn);
    const cellToTenantKvs = KeyValueStore.fromKeyValueStoreArn(this, 'CellToTenantKvs', props.cellToTenantKvsArn);
    
    // Lambda function that processes requests from API Gateway to create a new Cell
    const authorizerLambda = new LambdaFunction(this, 'AuthorizerLambda', {
      friendlyFunctionName: 'AuthorizerFunction',
      index: 'controlPlaneAuthorizer.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/Authorizer', 
      handler: 'handler',         
      environmentVariables: {
        'IDP_DETAILS': JSON.stringify(idpDetails),
        'REQUIRED_GROUP': identityProvider.administratorGroupName,
      }
    });

    const tokenAuthorizer = new TokenAuthorizer(this, 'ControlPlaneAuthorizer', {
      handler: authorizerLambda.lambdaFunction,
      identitySource: IdentitySource.header('Authorization'),
      resultsCacheTtl: Duration.seconds(30),
    });

    // Create DynamoDB Table for Cell Management
    const cellManagementTable = new Table(this, 'cellManagementTable', {
      partitionKey: { name: 'PK', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
      deletionProtection: true,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    // Add Global Secondary Index
    cellManagementTable.addGlobalSecondaryIndex({
      indexName: 'TenantIDIndex',
      partitionKey: { name: 'tenant_id', type: AttributeType.STRING },
      // You can optionally add a sort key if needed
      // sortKey: { name: 'someOtherAttribute', type: dynamodb.AttributeType.STRING },
      projectionType: ProjectionType.INCLUDE,
      nonKeyAttributes: ['cell_id', 'tenant_name', 'tenant_email', 'tenant_tier'],
    });

    cellManagementTable.addGlobalSecondaryIndex({
      indexName: 'TenantsByCellIdIndex',
      partitionKey: { name: 'cell_id', type: AttributeType.STRING },
      sortKey: { name: 'tenant_id', type: AttributeType.STRING },
      projectionType: ProjectionType.INCLUDE,
      nonKeyAttributes: ['tenant_name', 'current_status'],
    });

    const restAPIAccessLogGroup = new LogGroup(this, 'APIGatewayAccessLogs', {
      removalPolicy: RemovalPolicy.RETAIN,
      retention: RetentionDays.ONE_MONTH,
    });

    /**
     * The API Gateway API for the control plane operations
     */
    const api = new RestApi(this, 'CellManagementApi', {
      deployOptions: {
        stageName: 'prod',
        loggingLevel: MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,
        metricsEnabled: true,
        accessLogDestination: new LogGroupLogDestination(restAPIAccessLogGroup),
      },
      endpointConfiguration: {
        types: [EndpointType.REGIONAL],
      },      
      defaultMethodOptions: {      
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      },
      cloudWatchRole: true
    });

    /**
     * Start of createCell method and associated resources
     */
    const bodyValidator = new RequestValidator(this, 'BodyValidator', {
      restApi: api,
      validateRequestBody: true,
      validateRequestParameters: false,
    });

    const parameterValidator = new RequestValidator(this, 'ParameterValidator', {
      restApi: api,
      validateRequestBody: false,
      validateRequestParameters: true,
    });

    const createCellRequestModel = api.addModel('CreateCellRequestModel', {
      contentType: 'application/json',
      schema: {
        schema: JsonSchemaVersion.DRAFT7,
        title: 'Create Cell Request Data Model',
        type: JsonSchemaType.OBJECT,
        properties: {
          CellName: {
            type: JsonSchemaType.STRING,
          },
          CellSize: {
            type: JsonSchemaType.STRING,
            enum: ['S', 'M', 'L']
          },
          WaveNumber: {
            type: JsonSchemaType.INTEGER,
            minimum: 1
          }
        },
        required: ['CellName','CellSize','WaveNumber'],
      },
    });
    
    // Lambda function that processes requests from API Gateway to create a new Cell
    const createCellLambda = new LambdaFunction(this, 'CreateCellFunction', {
      friendlyFunctionName: 'CreateCellFunction',
      index: 'createCell.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/CreateCell', 
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn,
                             'CELL_MANAGEMENT_BUS': cellManagementBus.eventBusName}
    })
    cellManagementTable.grantReadWriteData(createCellLambda.lambdaFunction);
    cellManagementBus.grantPutEventsTo(createCellLambda.lambdaFunction);

    const createCellResource = api.root.addResource("CreateCell");
    
    addCorsPreflight(createCellResource, ['POST', 'OPTIONS']);

    // Create a method and associate the request model
    const createCellMethod = createCellResource.addMethod('POST',      
      new LambdaIntegration(createCellLambda.lambdaFunction),
      {
        requestModels: {
          'application/json': createCellRequestModel,
        },
        requestValidator: bodyValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      },
    );
    

    // Lambda function that processes requests from API Gateway to List existing Cells
    const listCellsLambda = new LambdaFunction(this, 'ListCellsFunction', {
      friendlyFunctionName: 'ListCellsFunction',
      index: 'listCells.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/ListCells', 
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn}  
    });
    cellManagementTable.grantReadData(listCellsLambda.lambdaFunction);
    
    const listCellsResource = api.root.addResource("ListCells");

    addCorsPreflight(listCellsResource, ['GET', 'OPTIONS']);

    // Create a method and associate the request model
    const listCellsMethod = listCellsResource.addMethod(
      'GET',
      new LambdaIntegration(listCellsLambda.lambdaFunction),
      {

        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    /**
     * Start of describeCell method and associated resources
     */
    
    // Lambda function that processes requests from API Gateway to Describe an existing Cell
    const describeCellLambda = new LambdaFunction(this, 'DescribeCellFunction', {
      friendlyFunctionName: 'DescribeCellFunction',
      index: 'describeCell.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/DescribeCell', 
      handler: 'handler',      
      environmentVariables: {
        'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn
      }
    })
    cellManagementTable.grantReadData(describeCellLambda.lambdaFunction); 

    const describeCellResource = api.root.addResource("DescribeCell");

    addCorsPreflight(describeCellResource, ['GET', 'OPTIONS']);

    // Create a method and associate the request model for describe cell
    const describeCellMethod = describeCellResource.addMethod(
      'GET',
      new LambdaIntegration(describeCellLambda.lambdaFunction),
      {
        requestParameters: {
          'method.request.querystring.CellId': true,
        },
        requestValidator: parameterValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    /**
     * Start of updateCell method and associated resources
     */
    const updateCellRequestModel = api.addModel('UpdateCellRequestModel', {
      contentType: 'application/json',
      schema: {
        schema: JsonSchemaVersion.DRAFT7,
        title: 'Update Cell Request Data Model',
        type: JsonSchemaType.OBJECT,
        properties: {
          CellId: {
            type: JsonSchemaType.STRING,
            pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
          },
          CellName: {
            type: JsonSchemaType.STRING,
            minLength: 1,
            maxLength: 128,
          },
          WaveNumber: {
            type: JsonSchemaType.INTEGER,
            minimum: 1
          }
        },
        required: ['CellId'],
        additionalProperties: false,
      },
    });

    // Lambda function that processes requests from API Gateway to update an existing Cell
    const updateCellLambda = new LambdaFunction(this, 'UpdateCellFunction', {
      friendlyFunctionName: 'UpdateCellFunction',
      index: 'updateCell.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/UpdateCell',
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn}
    });
    // UpdateItem only. The function cannot read, scan or delete cell records.
    updateCellLambda.lambdaFunction.addToRolePolicy(new PolicyStatement({
      actions: ['dynamodb:UpdateItem'],
      resources: [cellManagementTable.tableArn],
    }));

    const updateCellResource = api.root.addResource('UpdateCell');

    addCorsPreflight(updateCellResource, ['PUT', 'OPTIONS']);

    // Create a method and associate the request model for update cell
    const updateCellMethod = updateCellResource.addMethod(
      'PUT',
      new LambdaIntegration(updateCellLambda.lambdaFunction),
      {
        requestModels: {
          'application/json': updateCellRequestModel,
        },
        requestValidator: bodyValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    
    /**
     * Start of assignTenantToCell method and associated resources
     */
    const assignTenantToCellRequestModel = api.addModel('AssignTenantToCellRequestModel', {
      contentType: 'application/json',
      schema: {
        schema: JsonSchemaVersion.DRAFT7,
        title: 'Assign Tenant To Cell Request Data Model',
        type: JsonSchemaType.OBJECT,
        properties: {
          TenantName: {
            type: JsonSchemaType.STRING,
          },
          CellId: {
            type: JsonSchemaType.STRING,
          },
          TenantTier: {
            type: JsonSchemaType.STRING,
          },
          TenantEmail: {
            type: JsonSchemaType.STRING,
          },
        },
        required: ['TenantName','CellId', 'TenantTier', 'TenantEmail'],
      },
    });

    // Lambda function that processes requests from API Gateway to create a new Tenant
    const assignTenantToCellLambda = new LambdaFunction(this, 'AssignTenantToCellFunction', {
      friendlyFunctionName: 'AssignTenantToCell',
      index: 'assignTenantToCell.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/AssignTenantToCell', 
      handler: 'handler', 
      environmentVariables: {
        CELL_MANAGEMENT_TABLE: cellManagementTable.tableArn,
        CELL_MANAGEMENT_BUS: cellManagementBus.eventBusName,
        IMAGE_VER_SSM_PARAM_NAME: props.versionSsmParameter.parameterName
      },        
    });

    cellManagementTable.grantReadWriteData(assignTenantToCellLambda.lambdaFunction);
    cellManagementBus.grantPutEventsTo(assignTenantToCellLambda.lambdaFunction);

    const policyStatement = new PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [props.versionSsmParameter.parameterArn],
    });
     assignTenantToCellLambda.lambdaFunction.addToRolePolicy(policyStatement);

    // Create a resource
    const assignTenantToCellResource = api.root.addResource('AssignTenantToCell');
    addCorsPreflight(assignTenantToCellResource, ['POST', 'OPTIONS']);

    // Create a method and associate the request model
    const assignTenantToCellMethod = assignTenantToCellResource.addMethod(
      'POST',
      new LambdaIntegration(assignTenantToCellLambda.lambdaFunction),
      {
        requestModels: {
          'application/json': assignTenantToCellRequestModel,
        },
        requestValidator: bodyValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    /**
     * Start of describeTenant method and associated resources
     */    
    // Lambda function that processes requests from API Gateway to Describe an existing Cell
    const describeTenantLambda = new LambdaFunction(this, 'DescribeTenantFunction', {
      friendlyFunctionName: 'DescribeTenantFunction',
      index: 'describeTenant.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/DescribeTenant', 
      handler: 'handler',      
      environmentVariables: {
        'TENANT_MANAGEMENT_TABLE': cellManagementTable.tableArn
      }
    })
    cellManagementTable.grantReadData(describeTenantLambda.lambdaFunction); 

    const describeTenantResource = api.root.addResource("DescribeTenant");

    addCorsPreflight(describeTenantResource, ['GET', 'OPTIONS']);

    // Create a method and associate the request model for describe tenant
    const describeTenantMethod = describeTenantResource.addMethod(
      'GET',
      new LambdaIntegration(describeTenantLambda.lambdaFunction),
      {
        requestParameters: {
          'method.request.querystring.CellId': true,
          'method.request.querystring.TenantId': true,
        },
        requestValidator: parameterValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );


    /**
     * Start of ListTenants method and associated resources
     */    
    // Lambda function that processes requests from API Gateway to List an existing Cell
    const listTenantsLambda = new LambdaFunction(this, 'ListTenantsFunction', {
      friendlyFunctionName: 'ListTenantsFunction',
      index: 'listTenants.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/ListTenants', 
      handler: 'handler',      
      environmentVariables: {
        'TENANT_MANAGEMENT_TABLE': cellManagementTable.tableArn
      }
    })
    cellManagementTable.grantReadData(listTenantsLambda.lambdaFunction); 

    const listTenantsResource = api.root.addResource("ListTenants");

    addCorsPreflight(listTenantsResource, ['GET', 'OPTIONS']);

    // Create a method and associate the request model for list tenants
    const listTenantsMethod = listTenantsResource.addMethod(
      'GET',
      new LambdaIntegration(listTenantsLambda.lambdaFunction),
      {
        requestParameters: {
          'method.request.querystring.CellId': true,          
        },
        requestValidator: parameterValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );


    /**
     * Start of deactivateTenant method and associated resources
     */
    const deactivateTenantRequestModel = api.addModel('DeactivateTenantRequestModel', {
      contentType: 'application/json',
      schema: {
        schema: JsonSchemaVersion.DRAFT7,
        title: 'Deactivate Tenant Request Data Model',
        type: JsonSchemaType.OBJECT,
        properties: {
          TenantId: {
            type: JsonSchemaType.STRING,
          }
        },
        required: ['TenantId'],
      },
    });

    // Lambda function that processes requests from API Gateway to Deactive a Tenant
    const deactivateTenantLambda = new LambdaFunction(this, 'DeactivateTenantFunction', {
      friendlyFunctionName: 'DeactivateTenant',
      index: 'deactivateTenant.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/DeactivateTenant', 
      handler: 'handler', 
      environmentVariables: {
        "CELL_ROUTER_KVS_ARN": cellToTenantKvs.keyValueStoreArn,
      },        
    });

    deactivateTenantLambda.lambdaFunction.addToRolePolicy(new PolicyStatement({
      actions: ['cloudfront-keyvaluestore:DeleteKey','cloudfront-keyvaluestore:DescribeKeyValueStore'],
      resources: [cellToTenantKvs.keyValueStoreArn],
    }));

    // Create a resource
    const deactivateTenantResource = api.root.addResource('DeactivateTenant');
    addCorsPreflight(deactivateTenantResource, ['PUT', 'OPTIONS']);

    // Create a method and associate the request model
    const deactivateTenantMethod = deactivateTenantResource.addMethod(
      'PUT',
      new LambdaIntegration(deactivateTenantLambda.lambdaFunction),
      {
        requestModels: {
          'application/json': deactivateTenantRequestModel,
        },
        requestValidator: bodyValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    /**
     * Start of activateTenant method and associated resources
     */
    const activateTenantRequestModel = api.addModel('ActivateTenantRequestModel', {
      contentType: 'application/json',
      schema: {
        schema: JsonSchemaVersion.DRAFT7,
        title: 'Activate Tenant Request Data Model',
        type: JsonSchemaType.OBJECT,
        properties: {
          TenantId: {
            type: JsonSchemaType.STRING,
          },
          CellId: {
            type: JsonSchemaType.STRING,
          }
        },
        required: ['TenantId','CellId'],
      },
    });

    // Lambda function that processes requests from API Gateway to create a new Tenant
    const activateTenantLambda = new LambdaFunction(this, 'ActivateTenantFunction', {
      friendlyFunctionName: 'ActivateTenant',
      index: 'activateTenant.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/ActivateTenant', 
      handler: 'handler', 
      environmentVariables: {
        CELL_MANAGEMENT_TABLE: cellManagementTable.tableArn,
        CELL_ROUTER_KVS_ARN: cellToTenantKvs.keyValueStoreArn
      },        
    });

    activateTenantLambda.lambdaFunction.addToRolePolicy(new PolicyStatement({
      actions: [
        'cloudfront-keyvaluestore:GetKey',
        'cloudfront-keyvaluestore:PutKey',
        'cloudfront-keyvaluestore:DescribeKeyValueStore',
      ],
      resources: [cellToTenantKvs.keyValueStoreArn],
    }));

    cellManagementTable.grantReadData(activateTenantLambda.lambdaFunction);

    // Create a resource
    const activateTenantResource = api.root.addResource('ActivateTenant');
    addCorsPreflight(activateTenantResource, ['PUT', 'OPTIONS']);
    
    // Create a method and associate the request model
    const activateTenantMethod = activateTenantResource.addMethod(
      'PUT',
      new LambdaIntegration(activateTenantLambda.lambdaFunction),
      {
        requestModels: {
          'application/json': activateTenantRequestModel,
        },
        requestValidator: bodyValidator,
        authorizationType: AuthorizationType.CUSTOM,
        authorizer: tokenAuthorizer,
      }
    );

    // Lambda function that monitors Cell Capacity
    const capacityObserverLambda = new LambdaFunction(this, 'CellCapacityObserverFunction', {
      friendlyFunctionName: 'CellCapacityObserverFunction',
      index: 'capacityObserver.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/CapacityObserver', 
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn}
    });
    
    cellManagementTable.grantReadData(capacityObserverLambda.lambdaFunction);

    // Create an EventBridge rule that runs every minute
    const scheduledCapacityCheckRule = new Rule(this, 'ScheduleCapacityCheckRule', {
      schedule: Schedule.expression('rate(1 minute)'),
      enabled: true
    });

    scheduledCapacityCheckRule.addTarget(new targets.LambdaFunction(capacityObserverLambda.lambdaFunction));

    // Lambda function that persist metadata for Cells from EventBridge
    const persistCellMetadataLambda = new LambdaFunction(this, 'PersistCellMetadataFunction', {
      friendlyFunctionName: 'PersistCellMetadataFunction',
      index: 'persistCellMetadata.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/PersistCellMetadata', 
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn}
    });
    
    cellManagementTable.grantWriteData(persistCellMetadataLambda.lambdaFunction);    


    // Create an EventBridge rule to process Metadata for Cells
    const persistCellMetadataRule = new Rule(this, 'PersistCellMetadataRule', {
      eventBus: cellManagementBus,
      eventPattern: {
        source: ['cellManagement.cellCreated','cellManagement.cellCreationError'],
        detailType: ['CellDetails'],
      },
    });

    persistCellMetadataRule.addTarget(new targets.LambdaFunction(persistCellMetadataLambda.lambdaFunction));

    /**
     * Start of Persist Tenant
     */
    // Lambda function that persist metadata for Tenants from EventBridge
    const persistTenantMetadataLambda = new LambdaFunction(this, 'PersistTenantMetadataFunction', {
      friendlyFunctionName: 'PersistTenantMetadataFunction',
      index: 'persistTenantMetadata.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/PersistTenantMetadata', 
      handler: 'handler',
      environmentVariables: {'CELL_MANAGEMENT_TABLE': cellManagementTable.tableArn}
    });
    cellManagementTable.grantReadWriteData(persistTenantMetadataLambda.lambdaFunction);


    // Create an EventBridge rule to process Metadata from Tenant creation
    const persistTenantMetadataRule = new Rule(this, 'PersistTenantMetadataRule', {
      eventBus: cellManagementBus,
      eventPattern: {
        source: ['cellManagement.tenantCreated','cellManagement.tenantCreationError'],
        detailType: ['TenantDetails'],
      },
    });

    persistTenantMetadataRule.addTarget(new targets.LambdaFunction(persistTenantMetadataLambda.lambdaFunction));

    this.cellManagementTable = cellManagementTable
    
    new CfnOutput(this, 'UserPoolId', {
      value: identityProvider.identityDetails.details['userPoolId'],
      exportName: 'UserPoolId',
    });

    new CfnOutput(this, 'UserPoolClientId', {
      value: identityProvider.identityDetails.details['appClientId'],
      exportName: 'UserPoolClientId',
    });
    
  }
}
