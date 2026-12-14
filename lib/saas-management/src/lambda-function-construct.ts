import { RemovalPolicy } from 'aws-cdk-lib';
import { Code, Function, Runtime }  from 'aws-cdk-lib/aws-lambda';
import { Role, Policy, ServicePrincipal, PolicyStatement, Effect } from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface LambdaFunctionProps {
  friendlyFunctionName: string
  index: string
  entry: string 
  handler: string    
  environmentVariables?: {[key: string]: string}
}

export class LambdaFunction extends Construct {
  public readonly lambdaFunction: Function;

  constructor(scope: Construct, id: string, props: LambdaFunctionProps) {
    super(scope, id);

    const logGroup = new LogGroup(this, 'LogGroup', {
      logGroupName: `/aws/lambda/${props.friendlyFunctionName}`,
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.RETAIN
    });

    const executionRole = new Role(this, 'LambdaExecutionRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });

    const logPolicy = new Policy(this, 'LambdaLoggingPolicy', {
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ['logs:CreateLogGroup'],
          resources: [logGroup.logGroupArn],
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ['logs:CreateLogStream','logs:PutLogEvents'],
          resources: [`${logGroup.logGroupArn}/*`],
        }),
      ],
    });
    logPolicy.attachToRole(executionRole);

    const functionCode = Code.fromAsset(props.entry, {
      bundling: {
        image: Runtime.PYTHON_3_13.bundlingImage,
        command: [
          'bash', '-c', [
            'if [ -f requirements.txt ]; then pip install -r requirements.txt -t /asset-output; fi',
            'cp -r . /asset-output',
          ].join(' && '),
        ],
        local: {
          tryBundle(outputDir: string): boolean {
            try {
              const sourceDir = path.resolve(props.entry);
              const requirements = path.join(sourceDir, 'requirements.txt');
              if (fs.existsSync(requirements)) {
                // Use a Python 3.13 interpreter when the default python3 is older:
                // older pip releases reject wheels whose requires-python excludes
                // the host, even when --python-version targets the Lambda runtime.
                execFileSync(process.env.LAMBDA_BUNDLING_PYTHON || 'python3', [
                  '-m', 'pip', 'install', '--quiet', '--no-warn-conflicts',
                  '--target', outputDir,
                  '--platform', 'manylinux2014_x86_64',
                  '--python-version', '3.13',
                  '--implementation', 'cp',
                  '--abi', 'cp313',
                  '--only-binary=:all:',
                  '-r', requirements,
                ], { stdio: 'inherit' });
              }
              for (const file of fs.readdirSync(sourceDir)) {
                if (file.endsWith('.py')) {
                  fs.copyFileSync(path.join(sourceDir, file), path.join(outputDir, file));
                }
              }
              return true;
            } catch (error) {
              return false;
            }
          },
        },
      },
    });

    this.lambdaFunction = new Function(this, 'lambdaFunction', {
      runtime: Runtime.PYTHON_3_13,
      handler: `${props.index.replace('.py', '')}.${props.handler}`,
      code: functionCode,
      logGroup: logGroup,
      environment: {
        ...props.environmentVariables
      },
      role: executionRole,
    });
  }
}
