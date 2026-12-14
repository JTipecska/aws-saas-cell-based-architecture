import { Validations } from 'aws-cdk-lib'

export class CdkNagUtils {

  static suppressCDKNag(context: any): void {
    const acknowledgements: { id: string; reason: string }[] = [
      {
        id: 'AwsSolutions-S1',
        reason: "The S3 bucket is a log bucket and does not require logs enabled."
      },
    ];
    acknowledgements.forEach((ack) => Validations.of(context).acknowledge(ack));
  }
}