require('ts-node/register');

const { App } = require('aws-cdk-lib');
const { Match, Template } = require('aws-cdk-lib/assertions');
const { FisExperimentsStack } = require('../fis/lib/fis-experiments-stack.ts');

function synthesize() {
  const app = new App();
  const stack = new FisExperimentsStack(app, 'FisTestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    cellId: 'cell1',
    tenantId: 'tenant1',
    targetAz: 'us-east-1a',
    targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/cell-target/0123456789abcdef',
  });
  return Template.fromStack(stack);
}

describe('FIS experiment examples', () => {
  const template = synthesize();

  test('creates four experiment templates', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
    template.resourceCountIs('AWS::FIS::ExperimentTemplate', 4);
  });

  test('stops one ECS task in the tenant', () => {
    template.hasResourceProperties('AWS::FIS::ExperimentTemplate', {
      Targets: {
        productTask: {
          ResourceType: 'aws:ecs:task',
          ResourceTags: { TenantId: 'tenant1', CellId: 'cell1' },
          SelectionMode: 'COUNT(1)',
        },
      },
      Actions: {
        stopTask: {
          ActionId: 'aws:ecs:stop-task',
          Targets: { Tasks: 'productTask' },
        },
      },
    });
  });

  test('impairs one AZ with a bounded network action', () => {
    template.hasResourceProperties('AWS::FIS::ExperimentTemplate', {
      Actions: {
        disruptConnectivity: {
          ActionId: 'aws:network:disrupt-connectivity',
          Parameters: { scope: 'availability-zone', duration: 'PT2M' },
        },
      },
    });
  });

  test('fails over the Aurora cluster', () => {
    template.hasResourceProperties('AWS::FIS::ExperimentTemplate', {
      Targets: {
        cluster: {
          ResourceType: 'aws:rds:cluster',
          ResourceTags: { SaaSApplicationService: 'CellAppPlane-cell1' },
          SelectionMode: 'ALL',
        },
      },
      Actions: {
        failover: {
          ActionId: 'aws:rds:failover-db-cluster',
          Targets: { Clusters: 'cluster' },
        },
      },
    });
  });

  test('uses a CloudWatch alarm as a stop condition', () => {
    template.hasResourceProperties('AWS::FIS::ExperimentTemplate', {
      StopConditions: Match.arrayWith([
        { Source: 'aws:cloudwatch:alarm', Value: Match.anyValue() },
      ]),
    });
  });
});
