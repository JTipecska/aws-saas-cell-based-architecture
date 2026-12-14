require('ts-node/register');

const { App } = require('aws-cdk-lib');
const { StringParameter } = require('aws-cdk-lib/aws-ssm');
const { Match, Template } = require('aws-cdk-lib/assertions');
const { CellManagementSystem } = require('../lib/saas-management/cell-management-system/cell-management-system-stack.ts');

function synthesize() {
  const app = new App();
  const stack = new CellManagementSystem(app, 'ManagementTestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    cellToTenantKvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/11111111-1111-1111-1111-111111111111',
    eventBusArn: 'arn:aws:events:us-east-1:123456789012:event-bus/cell-management-bus',
    versionSsmParameter: StringParameter.fromStringParameterName(
      app.node.tryGetContext('parameterStack') || new (require('aws-cdk-lib').Stack)(app, 'ParameterStack', {
        env: { account: '123456789012', region: 'us-east-1' },
      }),
      'VersionParameter',
      '/saas/image-version',
    ),
  });
  return Template.fromStack(stack);
}

describe('CellManagementSystem production controls', () => {
  const template = synthesize();

  test('requires MFA and admin-only user creation', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      DeletionProtection: 'ACTIVE',
      UserPoolTier: 'PLUS',
      Policies: {
        PasswordPolicy: {
          MinimumLength: 14,
          RequireLowercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
          RequireUppercase: true,
        },
      },
    });
  });

  test('uses a dedicated administrator group', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolGroup', {
      GroupName: 'cell-administrators',
    });
  });

  test('does not enable password or implicit OAuth flows', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ExplicitAuthFlows: [
        'ALLOW_ADMIN_USER_PASSWORD_AUTH',
        'ALLOW_USER_SRP_AUTH',
        'ALLOW_REFRESH_TOKEN_AUTH',
      ],
      GenerateSecret: false,
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthFlowsUserPoolClient: false,
    });
  });

  test('requires the administrator group in the Lambda authorizer', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'controlPlaneAuthorizer.handler',
      Runtime: 'python3.13',
      Environment: {
        Variables: {
          REQUIRED_GROUP: 'cell-administrators',
        },
      },
    });
  });

  test('protects the management table', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      DeletionProtectionEnabled: true,
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });

  test('does not enable API Gateway payload tracing', () => {
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      MethodSettings: [
        Match.objectLike({
          DataTraceEnabled: false,
          LoggingLevel: 'ERROR',
          MetricsEnabled: true,
        }),
      ],
    });
  });

  test('does not create wildcard CORS methods by default', () => {
    const methods = template.findResources('AWS::ApiGateway::Method');
    for (const [logicalId, method] of Object.entries(methods)) {
      if (method.Properties.HttpMethod === 'OPTIONS') {
        throw new Error(`Unexpected OPTIONS method ${logicalId}`);
      }
    }
  });

  test('does not grant wildcard administrative permissions to the authorizer', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    for (const policy of Object.values(policies)) {
      const statements = policy.Properties.PolicyDocument.Statement;
      for (const statement of statements) {
        const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
        expect(actions).not.toContain('*');
      }
    }
  });
});