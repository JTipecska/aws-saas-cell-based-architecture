import { Duration, Validations } from 'aws-cdk-lib';
import { Rule } from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { Table } from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import { LambdaFunction } from '../src/lambda-function-construct';

export interface OrganizationAutomationProps {
  /** Cell management table. Account records use PK = ACCOUNT#<accountId>. */
  readonly cellManagementTable: Table;
  /** Cell management event bus that receives CellAccountAvailable events. */
  readonly eventBusArn: string;
  /** If set, only accounts vended into one of these OUs are registered. */
  readonly allowedOuIds?: string[];
}

/**
 * Optional Control Tower / AWS Organizations integration.
 *
 * Control Tower delivers CreateManagedAccount and UpdateManagedAccount
 * lifecycle events through CloudTrail to the default EventBridge bus. This
 * construct registers successful account vending in the cell management table
 * and emits a CellAccountAvailable event on the cell management bus. It does
 * not create cells or move accounts between OUs; the provisioning workflow
 * decides which cell to place in the new account.
 */
export class OrganizationCellAccountAutomation extends Construct {
  readonly deadLetterQueue: Queue;

  constructor(scope: Construct, id: string, props: OrganizationAutomationProps) {
    super(scope, id);

    const automationLambda = new LambdaFunction(this, 'AccountAutomationLambda', {
      friendlyFunctionName: 'CellAccountAutomationFunction',
      index: 'accountAutomation.py',
      entry: 'lib/saas-management/cell-management-system/src/lambdas/AccountAutomation',
      handler: 'handler',
      environmentVariables: {
        CELL_MANAGEMENT_TABLE: props.cellManagementTable.tableName,
        CELL_MANAGEMENT_BUS: props.eventBusArn,
        ALLOWED_OU_IDS: JSON.stringify(props.allowedOuIds ?? []),
      },
    });

    props.cellManagementTable.grant(
      automationLambda.lambdaFunction,
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
    );

    automationLambda.lambdaFunction.addToRolePolicy(new PolicyStatement({
      actions: ['events:PutEvents'],
      resources: [props.eventBusArn],
    }));

    this.deadLetterQueue = new Queue(this, 'AccountAutomationDLQ', {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    Validations.of(this.deadLetterQueue).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason: 'This queue is the dead-letter queue for Control Tower account lifecycle events.',
    });

    new Rule(this, 'ControlTowerAccountLifecycleRule', {
      description: 'Registers accounts successfully vended by Control Tower Account Factory',
      eventPattern: {
        source: ['aws.controltower'],
        detailType: ['AWS Service Event via CloudTrail'],
        detail: {
          eventSource: ['controltower.amazonaws.com'],
          eventName: ['CreateManagedAccount', 'UpdateManagedAccount'],
        },
      },
      targets: [
        new targets.LambdaFunction(automationLambda.lambdaFunction, {
          deadLetterQueue: this.deadLetterQueue,
          maxEventAge: Duration.hours(2),
          retryAttempts: 2,
        }),
      ],
    });
  }
}
