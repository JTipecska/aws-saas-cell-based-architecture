import { execFileSync } from 'child_process';
import * as path from 'path';
import {
  Stack,
  StackProps,
  RemovalPolicy,
  CfnOutput,
  Duration,
  PhysicalName,
} from 'aws-cdk-lib';
import {
  CacheCookieBehavior,
  CacheHeaderBehavior,
  CachePolicy,
  CacheQueryStringBehavior,
  Distribution,
  OriginRequestCookieBehavior,
  OriginRequestHeaderBehavior,
  OriginRequestPolicy,
  OriginRequestQueryStringBehavior,
  ResponseHeadersPolicy,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  SecurityPolicyProtocol,
  AllowedMethods,
  KeyValueStore,
  Function,
  FunctionCode,
  FunctionRuntime,
  FunctionEventType,
  LambdaEdgeEventType,
  experimental,
} from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import {
  Bucket,
  BucketEncryption,
  BlockPublicAccess,
  BucketAccessControl,
} from 'aws-cdk-lib/aws-s3';
import { Code, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager';
import { Construct } from 'constructs';
import { CdkNagUtils } from './src/utils/cdk-nag-utils';

export class CommonCellRouter extends Stack {
  readonly distributionId: string;
  readonly cellToTenantKvsArn: string;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    CdkNagUtils.suppressCDKNag(this);

    const logBucket = new Bucket(this, 's3AccessLogBucket', {
      bucketName: PhysicalName.GENERATE_IF_NEEDED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      accessControl: BucketAccessControl.LOG_DELIVERY_WRITE,
      enforceSSL: true,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      lifecycleRules: [{
        id: 'object retention policy',
        expiration: Duration.days(365),
        noncurrentVersionExpiration: Duration.days(30),
      }],
    });

    const s3DefaultOriginBucket = new Bucket(this, 'DefaultOriginBucket', {
      removalPolicy: RemovalPolicy.RETAIN,
      enforceSSL: true,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      serverAccessLogsPrefix: 'logs/buckets/default-origin-bucket/',
      serverAccessLogsBucket: logBucket,
    });

    const keyValueStore = new KeyValueStore(this, 'CellToTenantKeyValueStore', {
      keyValueStoreName: 'cell-tenant-mapping-store',
      comment: 'Tenant routing records containing the cell URL and its trusted Cognito issuer',
    });

    const routerFunction = new Function(this, 'CellRoutingFunction', {
      functionName: 'tenant-router',
      code: FunctionCode.fromFile({
        filePath: 'lib/application-plane/common-components/cell-router/src/functions/cell-router.js',
      }),
      runtime: FunctionRuntime.JS_2_0,
      keyValueStore: keyValueStore,
    });

    const edgeFunction = new experimental.EdgeFunction(this, 'CellRouterEdgeFunction', {
      runtime: Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: Code.fromAsset(path.join(__dirname, 'src/edge'), {
        bundling: {
          image: Runtime.NODEJS_24_X.bundlingImage,
          local: {
            tryBundle(outputDir: string): boolean {
              const entry = path.join(__dirname, 'src/edge/index.js');
              execFileSync(
                'npx',
                [
                  'esbuild',
                  entry,
                  '--bundle',
                  '--platform=node',
                  '--target=node22',
                  '--format=cjs',
                  `--outfile=${path.join(outputDir, 'index.js')}`,
                ],
                { stdio: 'inherit' },
              );
              return true;
            },
          },
        },
      }),
      description: 'Verifies Cognito JWTs and routes requests to the tenant cell',
      memorySize: 128,
      timeout: Duration.seconds(5),
    });

    // CloudFront only forwards Authorization to the origin (and so to the
    // Lambda@Edge verifier) when it is part of the cache key, and it rejects
    // cache-key headers when max TTL is 0. So: default TTL 0 (nothing is
    // cached unless the cell sends Cache-Control), max TTL 1s, and the full
    // token in the key, so a response is only ever reused for the same token.
    const cachePolicy = new CachePolicy(this, 'ApiCachePolicy', {
      headerBehavior: CacheHeaderBehavior.allowList('Authorization', 'tenantid'),
      queryStringBehavior: CacheQueryStringBehavior.all(),
      cookieBehavior: CacheCookieBehavior.none(),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.seconds(1),
      defaultTtl: Duration.seconds(0),
      enableAcceptEncodingGzip: false,
      enableAcceptEncodingBrotli: false,
    });

    const originRequestPolicy = new OriginRequestPolicy(this, 'CellOriginRequestPolicy', {
      headerBehavior: OriginRequestHeaderBehavior.allowList(
        'Content-Type',
        'tenantid',
        'x-cell-router-context',
      ),
      queryStringBehavior: OriginRequestQueryStringBehavior.all(),
      cookieBehavior: OriginRequestCookieBehavior.none(),
    });

    const certificateArn = this.node.tryGetContext('routerCertificateArn');
    const domainNames = this.node.tryGetContext('routerDomainNames');
    if ((certificateArn && !domainNames) || (!certificateArn && domainNames)) {
      throw new Error('routerCertificateArn and routerDomainNames must be provided together');
    }

    // API responses carry no renderable content, so lock down browser behavior
    // at the edge for any client that loads a router URL directly.
    const responseHeadersPolicy = new ResponseHeadersPolicy(this, 'CellRouterSecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'",
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          preload: true,
          override: true,
        },
      },
    });

    const distribution = new Distribution(this, 'MyDistribution', {
      enableLogging: true,
      logBucket: logBucket,
      logFilePrefix: 'logs/cloudfront/cell-router/',
      certificate: certificateArn
        ? Certificate.fromCertificateArn(this, 'RouterCertificate', certificateArn)
        : undefined,
      domainNames: domainNames || undefined,
      minimumProtocolVersion: certificateArn
        ? SecurityPolicyProtocol.TLS_V1_2_2021
        : undefined,
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(s3DefaultOriginBucket),
        cachePolicy,
        originRequestPolicy,
        responseHeadersPolicy,
        functionAssociations: [
          {
            function: routerFunction,
            eventType: FunctionEventType.VIEWER_REQUEST,
          },
        ],
        edgeLambdas: [
          {
            functionVersion: edgeFunction.currentVersion,
            eventType: LambdaEdgeEventType.ORIGIN_REQUEST,
          },
        ],
        allowedMethods: AllowedMethods.ALLOW_ALL,
      },
    });

    this.distributionId = distribution.distributionId;
    this.cellToTenantKvsArn = keyValueStore.keyValueStoreArn;

    new CfnOutput(this, 'DistributionUrl', {
      value: distribution.domainName,
      description: 'The DNS name of CF Distribution',
    });

    new CfnOutput(this, 'CellToTenantKvsArn', {
      value: keyValueStore.keyValueStoreArn,
      description: 'The Arn for the Cell to Tenant KVS',
    });
  }
}