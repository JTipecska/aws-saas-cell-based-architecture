import { aws_cognito, StackProps, RemovalPolicy, Duration } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { IdentityDetails } from './identity-details';

export class IdentityProvider extends Construct {
  public readonly identityDetails: IdentityDetails;
  public readonly administratorGroupName: string;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id);

    const systemAdminUserPool = new aws_cognito.UserPool(this, 'SystemAdminUserPool', {
      selfSignUpEnabled: false,
      signInAliases: {
        username: true,
      },
      autoVerify: { email: true },
      accountRecovery: aws_cognito.AccountRecovery.EMAIL_ONLY,
      mfa: aws_cognito.Mfa.REQUIRED,
      mfaSecondFactor: {
        otp: true,
        sms: false,
        email: false,
      },
      featurePlan: aws_cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: aws_cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      customThreatProtectionMode: aws_cognito.CustomThreatProtectionMode.FULL_FUNCTION,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      standardAttributes: {
        email: {
          required: true,
          mutable: false,
        },
      },
      passwordPolicy: {
        minLength: 14,
        requireLowercase: true,
        requireUppercase: true,
        requireSymbols: true,
        requireDigits: true,
        passwordHistorySize: 5,
        tempPasswordValidity: Duration.days(1),
      },
    });

    const administratorGroup = new aws_cognito.CfnUserPoolGroup(this, 'CellAdministrators', {
      userPoolId: systemAdminUserPool.userPoolId,
      groupName: 'cell-administrators',
      description: 'Administrators allowed to manage cells and tenants',
    });

    const cfnUserPool = systemAdminUserPool.node.defaultChild as aws_cognito.CfnUserPool;
    cfnUserPool.adminCreateUserConfig = {
      allowAdminCreateUserOnly: true,
    };

    const systemAdminUserPoolClient = new aws_cognito.UserPoolClient(this, 'SystemAdminUserPoolClient', {
      userPool: systemAdminUserPool,
      generateSecret: false,
      disableOAuth: true,
      authFlows: {
        userPassword: false,
        adminUserPassword: true,
        userSrp: true,
        custom: false,
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      authSessionValidity: Duration.minutes(3),
      idTokenValidity: Duration.minutes(30),
      accessTokenValidity: Duration.minutes(30),
      refreshTokenValidity: Duration.days(1),
    });

    this.identityDetails = {
      name: 'Cognito',
      details: {
        userPoolId: systemAdminUserPool.userPoolId,
        appClientId: systemAdminUserPoolClient.userPoolClientId,
      },
    };
    this.administratorGroupName = 'cell-administrators';
  }
}