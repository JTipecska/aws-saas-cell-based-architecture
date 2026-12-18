require('ts-node/register');

const { App, Stack } = require('aws-cdk-lib');
const { Match, Template } = require('aws-cdk-lib/assertions');
const { StringParameter } = require('aws-cdk-lib/aws-ssm');
const { CellManagementSystem } = require('../lib/saas-management/cell-management-system/cell-management-system-stack.ts');

function synthesize(context) {
  const app = new App({ context });
  const parameterStack = new Stack(app, 'ParameterStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  const stack = new CellManagementSystem(app, 'ManagementTestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    cellToTenantKvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/11111111-1111-1111-1111-111111111111',
    eventBusArn: 'arn:aws:events:us-east-1:123456789012:event-bus/cell-management-bus',
    versionSsmParameter: StringParameter.fromStringParameterName(
      parameterStack,
      'VersionParameter',
      '/saas/image-version',
    ),
  });
  return Template.fromStack(stack);
}

describe('Control Tower account automation', () => {
  test('is off by default', () => {
    const template = synthesize({});
    const rules = template.findResources('AWS::Events::Rule');
    const controlTowerRules = Object.values(rules).filter(
      (rule) => JSON.stringify(rule.Properties.EventPattern || {}).includes('aws.controltower'),
    );
    expect(controlTowerRules).toHaveLength(0);
  });

  test('registers successful account lifecycle events when enabled', () => {
    const template = synthesize({
      organizationAutomation: { enabled: true, allowedOuIds: ['ou-abcd-11111111'] },
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.controltower'],
        'detail-type': ['AWS Service Event via CloudTrail'],
        detail: {
          eventSource: ['controltower.amazonaws.com'],
          eventName: Match.arrayWith(['CreateManagedAccount', 'UpdateManagedAccount']),
        },
      },
    });
    template.resourceCountIs('AWS::SQS::Queue', 1);
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CELL_MANAGEMENT_BUS: 'arn:aws:events:us-east-1:123456789012:event-bus/cell-management-bus',
          ALLOWED_OU_IDS: '["ou-abcd-11111111"]',
        }),
      },
    });
  });

  test('requires an OU allowlist when enabled', () => {
    expect(() => synthesize({
      organizationAutomation: { enabled: true },
    })).toThrow(/allowedOuIds/);
  });

  test('rejects wildcard or malformed OU filters', () => {
    expect(() => synthesize({
      organizationAutomation: { enabled: true, allowedOuIds: ['*'] },
    })).toThrow(/allowedOuIds/);
  });
});
