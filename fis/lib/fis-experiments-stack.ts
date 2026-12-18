import {
  CfnOutput,
  Duration,
  Fn,
  Stack,
  StackProps,
} from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as fis from 'aws-cdk-lib/aws-fis';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface FisExperimentsStackProps extends StackProps {
  cellId: string;
  tenantId: string;
  targetAz?: string;
  targetGroupArn: string;
}

/**
 * Example AWS FIS experiment templates for one cell.
 *
 * These are examples, not part of the workshop's deployed application. Deploy
 * them only into a test account, tag the cell resources, and run them with
 * scripts/run-experiment.sh. The action shapes follow the AWS FIS template
 * library (https://github.com/aws-samples/fis-template-library):
 *
 * - ec2-instances-terminate
 * - ecs-fargate-az-impairment (aws:network:disrupt-connectivity + aws:ecs:stop-task)
 * - aurora-cluster-failover
 *
 * Targets use the tags this repository already puts on cell resources:
 * SaaSApplicationService=CellAppPlane-<cellId> and TenantId=<tenantId>.
 */
export class FisExperimentsStack extends Stack {
  constructor(scope: Construct, id: string, props: FisExperimentsStackProps) {
    super(scope, id, props);

    if (!props.cellId || !props.tenantId) {
      throw new Error('cellId and tenantId are required');
    }

    const targetAz = props.targetAz || Stack.of(this).availabilityZones[0];
    const cellTag = `CellAppPlane-${props.cellId}`;

    // FIS assumes this role to run the actions. Keep it in the test account.
    const fisRole = new iam.Role(this, 'FisRole', {
      assumedBy: new iam.ServicePrincipal('fis.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': Stack.of(this).account },
        },
      }),
      description: `Runs the example FIS experiments for cell ${props.cellId}`,
      inlinePolicies: {
        experiments: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['ec2:TerminateInstances'],
              resources: [`arn:${Stack.of(this).partition}:ec2:${Stack.of(this).region}:${Stack.of(this).account}:instance/*`],
              conditions: {
                StringEquals: { 'ec2:ResourceTag/SaaSApplicationService': cellTag },
              },
            }),
            new iam.PolicyStatement({
              actions: [
                'ec2:DescribeInstances',
                'ec2:DescribeSubnets',
                'ec2:DescribeVpcs',
                'ec2:DescribeNetworkAcls',
                'ec2:CreateNetworkAcl',
                'ec2:CreateNetworkAclEntry',
                'ec2:CreateTags',
                'ec2:DeleteNetworkAcl',
                'ec2:DeleteNetworkAclEntry',
                'ec2:DescribeManagedPrefixLists',
                'ec2:GetManagedPrefixListEntries',
                'ec2:ReplaceNetworkAclAssociation',
                'ecs:DescribeTasks',
                'ecs:ListTasks',
                'ecs:StopTask',
                'rds:DescribeDBClusters',
                'rds:FailoverDBCluster',
                'cloudwatch:DescribeAlarms',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    // Stop a runaway experiment if the cell's load balancer returns too many
    // 5xx responses. This is a guardrail, not a replacement for watching the test.
    const albArn = Fn.importValue(`CellALBArn-${props.cellId}`);
    const albFullName = Fn.select(1, Fn.split('loadbalancer/', albArn));
    // The ApplicationELB TargetGroup dimension is the full "targetgroup/<name>/<id>" value.
    const targetGroupFullName = Fn.join('', ['targetgroup/', Fn.select(1, Fn.split('targetgroup/', props.targetGroupArn))]);
    const stopAlarm = new cloudwatch.Alarm(this, 'ExperimentStopAlarm', {
      alarmDescription: `Stops FIS experiments for cell ${props.cellId} on sustained 5xx errors`,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApplicationELB',
        metricName: 'HTTPCode_Target_5XX_Count',
        dimensionsMap: { LoadBalancer: albFullName },
        statistic: 'Sum',
        period: Duration.minutes(1),
      }),
      threshold: 50,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const healthyHostAlarm = new cloudwatch.Alarm(this, 'ExperimentHealthyHostAlarm', {
      alarmDescription: `Stops FIS experiments for cell ${props.cellId} when no target is healthy`,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApplicationELB',
        metricName: 'HealthyHostCount',
        dimensionsMap: { LoadBalancer: albFullName, TargetGroup: targetGroupFullName },
        statistic: 'Minimum',
        period: Duration.minutes(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });

    const stopConditions = [
      {
        source: 'aws:cloudwatch:alarm',
        value: stopAlarm.alarmArn,
      },
      {
        source: 'aws:cloudwatch:alarm',
        value: healthyHostAlarm.alarmArn,
      },
    ];
    const experimentOptions = {
      accountTargeting: 'single-account',
      emptyTargetResolutionMode: 'fail',
    };
    const tags = {
      CellId: props.cellId,
      TenantId: props.tenantId,
      Purpose: 'resilience-testing',
    };

    const stopOneTask = new fis.CfnExperimentTemplate(this, 'StopOneProductTask', {
      description: 'Stops one running product task to verify ECS replaces it without losing the cell',
      roleArn: fisRole.roleArn,
      targets: {
        productTask: {
          resourceType: 'aws:ecs:task',
          resourceTags: { TenantId: props.tenantId, CellId: props.cellId },
          filters: [
            { path: 'LastStatus', values: ['RUNNING'] },
          ],
          selectionMode: 'COUNT(1)',
        },
      },
      actions: {
        stopTask: {
          actionId: 'aws:ecs:stop-task',
          targets: { Tasks: 'productTask' },
        },
      },
      stopConditions,
      experimentOptions,
      tags: { ...tags, Name: 'StopOneProductTask' },
    });

    const terminateOneInstance = new fis.CfnExperimentTemplate(this, 'TerminateOneContainerInstance', {
      description: 'Terminates one ECS container instance to verify the Auto Scaling group and ECS restore capacity',
      roleArn: fisRole.roleArn,
      targets: {
        containerInstance: {
          resourceType: 'aws:ec2:instance',
          resourceTags: { SaaSApplicationService: cellTag },
          filters: [{ path: 'State.Name', values: ['running'] }],
          selectionMode: 'COUNT(1)',
        },
      },
      actions: {
        terminateInstance: {
          actionId: 'aws:ec2:terminate-instances',
          targets: { Instances: 'containerInstance' },
        },
      },
      stopConditions,
      experimentOptions,
      tags: { ...tags, Name: 'TerminateOneContainerInstance' },
    });

    const impairAz = new fis.CfnExperimentTemplate(this, 'ImpairOneAvailabilityZone', {
      description: `Blocks intra-VPC traffic between ${targetAz} and the other AZs for 2 minutes`,
      roleArn: fisRole.roleArn,
      targets: {
        cellSubnetsInAz: {
          resourceType: 'aws:ec2:subnet',
          resourceTags: { SaaSApplicationService: cellTag },
          filters: [
            { path: 'AvailabilityZone', values: [targetAz] },
            { path: 'State', values: ['available'] },
          ],
          selectionMode: 'ALL',
        },
      },
      actions: {
        disruptConnectivity: {
          actionId: 'aws:network:disrupt-connectivity',
          parameters: {
            scope: 'availability-zone',
            duration: 'PT2M',
          },
          targets: { Subnets: 'cellSubnetsInAz' },
        },
      },
      stopConditions,
      experimentOptions,
      tags: { ...tags, Name: 'ImpairOneAvailabilityZone' },
    });

    const failoverDatabase = new fis.CfnExperimentTemplate(this, 'FailoverAuroraCluster', {
      description: 'Fails the cell Aurora cluster over to its reader to verify database recovery',
      roleArn: fisRole.roleArn,
      targets: {
        cluster: {
          resourceType: 'aws:rds:cluster',
          resourceTags: { SaaSApplicationService: cellTag },
          selectionMode: 'ALL',
        },
      },
      actions: {
        failover: {
          actionId: 'aws:rds:failover-db-cluster',
          targets: { Clusters: 'cluster' },
        },
      },
      stopConditions,
      experimentOptions,
      tags: { ...tags, Name: 'FailoverAuroraCluster' },
    });

    new CfnOutput(this, 'EcsTaskStopTemplateId', { value: stopOneTask.ref });
    new CfnOutput(this, 'Ec2TerminateTemplateId', { value: terminateOneInstance.ref });
    new CfnOutput(this, 'AzImpairmentTemplateId', { value: impairAz.ref });
    new CfnOutput(this, 'AuroraFailoverTemplateId', { value: failoverDatabase.ref });
    new CfnOutput(this, 'FisRoleArn', { value: fisRole.roleArn });
    new CfnOutput(this, 'StopAlarmArn', { value: stopAlarm.alarmArn });
  }
}
