import { Validations } from 'aws-cdk-lib';

export class CdkNagUtils {

  static suppressCDKNag(context: any): void {
    const acknowledgements: { id: string; reason: string }[] = [
      {
        id: 'AwsSolutions-COG4',
        reason: 'Authorization cannot be used for OPTIONS as part of CORS.'
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWS managed policies are required for Lambda@Edge logging and the CDK deployment roles.'
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'Log group resources are dynamically created; write access is scoped to the relevant log groups.'
      },
      {
        id: 'AwsSolutions-APIG2',
        reason: 'Request validation is configured on each method with a model.'
      },
      {
        id: 'AwsSolutions-APIG3',
        reason: 'WAFv2 is optional for this sample and can be added by customers that require managed threat protection.'
      },
      {
        id: 'AwsSolutions-APIG4',
        reason: 'A custom request authorizer is used.'
      },
      {
        id: 'AwsSolutions-L1',
        reason: 'Python 3.13 is used and should be reviewed for the latest supported runtime at deployment time.'
      }
    ];
    acknowledgements.forEach((ack) => Validations.of(context).acknowledge(ack));
  }
}