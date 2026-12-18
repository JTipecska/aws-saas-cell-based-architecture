import { aws_cognito, StackProps, RemovalPolicy, Duration } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { IdentityDetails } from '../interfaces/identity-details'

export class IdentityProvider extends Construct {
  public readonly identityDetails: IdentityDetails;
  
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id);

    // The cell router trusts custom:tenantId in this pool's ID tokens to pick a
    // cell and tenant. Users are created by the tenant provisioning workflow
    // only, and the tenant ID can only be set when the user is created.
    const tenantUserPool = new aws_cognito.UserPool(this, 'TenantUserPool', {
      selfSignUpEnabled: false,
      userVerification: {
        emailSubject: 'Verify your email',
        emailBody: 'Thanks for signing up! Your verification code is {####}',
        emailStyle: aws_cognito.VerificationEmailStyle.CODE,
      },
      accountRecovery: aws_cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireSymbols: true,
        requireDigits: true
      },
      mfa: aws_cognito.Mfa.OPTIONAL,
      mfaSecondFactor: {
        otp: true,
        sms: false,
        email: false,
      },
      featurePlan: aws_cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: aws_cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      userPoolName: 'tenant-user-pool',
      customAttributes: {
        tenantId: new aws_cognito.StringAttribute({ mutable: false, minLen: 1, maxLen: 64 }),
        role: new aws_cognito.StringAttribute({ mutable: true }),
      },
    });

    const writeAttributes = new aws_cognito.ClientAttributes()
      .withStandardAttributes({ email: true })
      
    const tenantUserPoolClient = new aws_cognito.UserPoolClient(this, 'TenantUserPoolClient', {
      userPool: tenantUserPool,
      generateSecret: false,
      authFlows: {
        userPassword: false,
        adminUserPassword: true,
        userSrp: true,
        custom: false,
      },
      idTokenValidity: Duration.hours(2),
      writeAttributes: writeAttributes,
      oAuth: {
        scopes: [
          aws_cognito.OAuthScope.EMAIL,
          aws_cognito.OAuthScope.OPENID,
          aws_cognito.OAuthScope.PROFILE,
        ],
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
        },
      },
    }); 
    
    this.identityDetails = {
      name: 'Cognito',
      details: {
        userPoolId: tenantUserPool.userPoolId,
        appClientId: tenantUserPoolClient.userPoolClientId,
      },
    };
  }
}
