import { Validations } from 'aws-cdk-lib'

export class CdkNagUtils {

  static suppressCDKNag(context: any): void {
    const acknowledgements: { id: string; reason: string }[] = [
      {
        id: 'AwsSolutions-COG4',
        reason: 'Cognito user pool authorizer unnecessary; Custom request authorizer is being used.'
      },
      {
        id: 'AwsSolutions-APIG2',
        reason: 'API Gateway request validation is unnecessary; custom logic in the integration handles validation and logging of request errors.'
      },
      {
        id: 'AwsSolutions-APIG4',
        reason: 'Custom request authorizer is being used.'
      },
      {
        id: 'AwsSolutions-CFR1',
        reason: 'CloudFront geo restrictions are not necessary for this solution.'
      },
      {
        id: 'AwsSolutions-CFR2',
        reason: 'WAF is unnecessary.  Defense in depth is present in the solution.'
      },
      {
        id: 'AwsSolutions-CFR4',
        reason: "Suppress false positive.  Minimum TLS version is set"
      },
      {
        id: 'AwsSolutions-CFR7',
        reason: "We are leveraging origin access identities"
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWS managed policies acceptable for this solution.'
      },
      {
        id: 'AwsSolutions-L1',
        reason: 'The Lambda@Edge function uses the latest runtime supported for edge replication. Newer Lambda runtimes may not yet be available to Lambda@Edge.'
      }
    ];
    acknowledgements.forEach((ack) => Validations.of(context).acknowledge(ack));
  }
}