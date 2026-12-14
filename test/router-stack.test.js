require('ts-node/register');

const { App } = require('aws-cdk-lib');
const { Template, Match } = require('aws-cdk-lib/assertions');
const { CommonCellRouter } = require('../lib/application-plane/common-components/cell-router/common-cell-router-stack.ts');

function synthesize() {
  const app = new App();
  const stack = new CommonCellRouter(app, 'RouterTestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  return Template.fromStack(stack);
}

describe('CellRouter production controls', () => {
  const template = synthesize();

  test('uses a CloudFront Function for tenant lookup and Lambda@Edge for JWT verification', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        DefaultCacheBehavior: {
          FunctionAssociations: [
            Match.objectLike({
              EventType: 'viewer-request',
            }),
          ],
          LambdaFunctionAssociations: [
            Match.objectLike({
              EventType: 'origin-request',
            }),
          ],
        },
      },
    });
  });

  test('uses JavaScript runtime 2.0 for the KVS-backed viewer function', () => {
    template.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionConfig: {
        Runtime: 'cloudfront-js-2.0',
      },
    });
  });

  test('uses a supported Node.js runtime for the edge verifier', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Handler: 'index.handler',
      MemorySize: 128,
      Timeout: 5,
    });
  });

  test('does not cache tenant API responses by default, and keys any cache on the token', () => {
    // MaxTTL must be above 0 for CloudFront to accept cache-key headers, and
    // Authorization reaches the edge verifier only as a cache-key header.
    template.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: {
        DefaultTTL: 0,
        MaxTTL: 1,
        MinTTL: 0,
        ParametersInCacheKeyAndForwardedToOrigin: {
          HeadersConfig: {
            HeaderBehavior: 'whitelist',
            Headers: Match.arrayWith(['Authorization']),
          },
        },
      },
    });
  });

  test('passes routing context only through the origin request policy', () => {
    template.hasResourceProperties('AWS::CloudFront::OriginRequestPolicy', {
      OriginRequestPolicyConfig: {
        HeadersConfig: {
          HeaderBehavior: 'whitelist',
          Headers: Match.arrayWith([
            'tenantid',
            'x-cell-router-context',
          ]),
        },
        CookiesConfig: { CookieBehavior: 'none' },
        QueryStringsConfig: { QueryStringBehavior: 'all' },
      },
    });
  });

  test('keeps all router buckets private and encrypted', () => {
    const buckets = template.findResources('AWS::S3::Bucket');
    expect(Object.keys(buckets).length).toBeGreaterThanOrEqual(2);
    for (const bucket of Object.values(buckets)) {
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket.Properties.BucketEncryption).toBeDefined();
    }
  });

  test('enables CloudFront access logging', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        Logging: Match.objectLike({
          Bucket: Match.anyValue(),
          Prefix: 'logs/cloudfront/cell-router/',
        }),
      },
    });
  });
});