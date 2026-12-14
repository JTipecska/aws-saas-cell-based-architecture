const crypto = require('crypto');
const nock = require('nock');

const issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_testpool';
const CELL_HOST = 'abcde12345.execute-api.us-east-1.amazonaws.com';
const CELL_URL = `https://${CELL_HOST}/prod/`;
const jwksPath = '/us-east-1_testpool/.well-known/jwks.json';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' });
const jwks = {
  keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }],
};

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signToken(claims, options = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'test-key', ...options.header };
  const payload = {
    sub: 'user-1',
    iss: issuer,
    aud: 'clientid',
    token_use: 'id',
    'custom:tenantId': 'tenant-a',
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000) - 10,
    ...claims,
  };
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), options.key || privateKey)
    .toString('base64url');
  return `${signingInput}.${signature}`;
}

function request(token, overrides = {}) {
  return {
    headers: {
      authorization: [{ key: 'Authorization', value: `Bearer ${token}` }],
      'x-cell-router-context': [{
        key: 'X-Cell-Router-Context',
        value: JSON.stringify({
          tenantId: 'tenant-a',
          issuer,
          clientId: 'clientid',
          cellUrl: CELL_URL,
          region: 'us-east-1',
        }),
      }],
    },
    origin: { s3: { domainName: 'default-origin' } },
    ...overrides,
  };
}

describe('cell router origin request function', () => {
  const edge = require('../lib/application-plane/common-components/cell-router/src/edge/index.js');

  beforeEach(() => {
    nock.cleanAll();
    nock(new URL(issuer).origin).get(jwksPath).times(10).reply(200, jwks);
  });

  afterEach(() => {
    nock.cleanAll();
  });

  test('routes a request with a valid Cognito ID token', async () => {
    const response = await edge.routeRequest(request(signToken({})));
    expect(response.status).toBeUndefined();
    expect(response.origin.custom).toMatchObject({
      domainName: CELL_HOST,
      path: '/prod',
      port: 443,
      protocol: 'https',
      sslProtocols: ['TLSv1.2'],
    });
    expect(response.headers.host[0].value).toBe(CELL_HOST);
    expect(response.headers.tenantid[0].value).toBe('tenant-a');
    expect(response.headers['x-cell-router-context']).toBeUndefined();
  });

  test('rejects a token signed by an untrusted key', async () => {
    const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    await expect(edge.routeRequest(request(signToken({}, { key: otherKey })))).rejects.toThrow('Invalid signature');
  });

  test('rejects a token for a different tenant', async () => {
    const response = await edge.routeRequest(
      request(signToken({ 'custom:tenantId': 'tenant-b' })),
    );
    expect(response.status).toBe('401');
  });

  test('rejects an access token instead of an ID token', async () => {
    const response = await edge.routeRequest(request(signToken({ token_use: 'access' })));
    expect(response.status).toBe('401');
  });

  test('rejects an expired token', async () => {
    await expect(
      edge.routeRequest(request(signToken({ exp: Math.floor(Date.now() / 1000) - 60 }))),
    ).rejects.toThrow('Token expired');
  });

  test('rejects alg none tokens', async () => {
    const header = encode({ alg: 'none', typ: 'JWT' });
    const payload = encode({
      iss: issuer,
      aud: 'clientid',
      token_use: 'id',
      'custom:tenantId': 'tenant-a',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const response = await edge.routeRequest(request(`${header}.${payload}.`));
    expect(response.status).toBe('401');
  });

  test('rejects a non-HTTPS cell endpoint', async () => {
    const badRequest = request(signToken({}));
    badRequest.headers['x-cell-router-context'][0].value = JSON.stringify({
      tenantId: 'tenant-a',
      issuer,
      clientId: 'clientid',
      cellUrl: `http://${CELL_HOST}/prod`,
      region: 'us-east-1',
    });
    await expect(edge.routeRequest(badRequest)).rejects.toThrow('Invalid cell endpoint');
  });

  test('does not allow a viewer to supply the routing context directly', async () => {
    const response = await edge.handler({
      Records: [{
        cf: {
          request: {
            headers: {
              authorization: [{ key: 'Authorization', value: `Bearer ${signToken({})}` }],
              'x-cell-router-context': [{
                key: 'X-Cell-Router-Context',
                value: JSON.stringify({
                  tenantId: 'tenant-b',
                  issuer,
                  clientId: 'clientid',
                  cellUrl: 'https://attacker.example.com/',
                  region: 'us-east-1',
                }),
              }],
            },
          },
        },
      }],
    });
    expect(response.status).toBe('401');
  });
  function withContext(overrides) {
    const req = request(signToken({}));
    req.headers['x-cell-router-context'][0].value = JSON.stringify({
      tenantId: 'tenant-a',
      issuer,
      clientId: 'clientid',
      cellUrl: CELL_URL,
      region: 'us-east-1',
      ...overrides,
    });
    return req;
  }

  test('rejects a cell endpoint that is not a Regional API Gateway host', async () => {
    await expect(
      edge.routeRequest(withContext({ cellUrl: 'https://attacker.example.com/prod' })),
    ).rejects.toThrow('Invalid cell endpoint');
  });

  test('rejects a cell endpoint in a different Region from the routing record', async () => {
    await expect(
      edge.routeRequest(withContext({ cellUrl: 'https://abcde12345.execute-api.eu-west-1.amazonaws.com/prod' })),
    ).rejects.toThrow('Invalid cell endpoint');
  });

  test('rejects a routing context without a Region', async () => {
    const response = await edge.routeRequest(withContext({ region: undefined }));
    expect(response.status).toBe('401');
  });

  test('rejects an issuer that is not a Cognito user pool in the routing Region', async () => {
    const response = await edge.routeRequest(withContext({ issuer: 'https://attacker.example.com/us-east-1_x' }));
    expect(response.status).toBe('401');
  });
});
