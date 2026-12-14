const fs = require('fs');
const path = require('path');

function loadRouter(kvsGet) {
  const source = fs
    .readFileSync(
      path.join(
        __dirname,
        '../lib/application-plane/common-components/cell-router/src/functions/cell-router.js',
      ),
      'utf8',
    )
    .replace("import cf from 'cloudfront';", "const cf = require('cloudfront');");

  const moduleUnderTest = { exports: {} };
  const localRequire = (id) => {
    if (id === 'cloudfront') {
      return { kvs: () => ({ get: kvsGet }) };
    }
    return require(id);
  };

  new Function('require', 'module', 'exports', 'Buffer', source)(
    localRequire,
    moduleUnderTest,
    moduleUnderTest.exports,
    Buffer,
  );
  return moduleUnderTest.exports;
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function unsignedToken(payload) {
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.signature`;
}

function request(headers) {
  return { headers };
}

describe('cell router viewer request function', () => {
  const future = Math.floor(Date.now() / 1000) + 3600;

  test('returns 401 when no authorization header is present', async () => {
    const router = loadRouter(jest.fn());
    const response = await router.handler({ request: request({}) });
    expect(response.statusCode).toBe(401);
    expect(response.headers['cache-control'].value).toBe('no-store');
  });

  test('returns 401 for malformed bearer tokens', async () => {
    const router = loadRouter(jest.fn());
    const response = await router.handler({
      request: request({ authorization: { value: 'Basic abc' } }),
    });
    expect(response.statusCode).toBe(401);
  });

  test('does not use an expired token tenant for the KVS lookup', async () => {
    const kvsGet = jest.fn();
    const router = loadRouter(kvsGet);
    const token = unsignedToken({
      'custom:tenantId': 'tenant-a',
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    const response = await router.handler({
      request: request({ authorization: { value: `Bearer ${token}` } }),
    });
    expect(response.statusCode).toBe(401);
    expect(kvsGet).not.toHaveBeenCalled();
  });

  test('routes a valid tenant to its cell and overwrites the context header', async () => {
    const kvsGet = jest.fn().mockResolvedValue(JSON.stringify({
      cellUrl: 'https://cell.example.com/prod',
      userPoolId: 'us-east-1_example',
      appClientId: 'client-id',
      region: 'us-east-1',
    }));
    const router = loadRouter(kvsGet);
    const token = unsignedToken({ 'custom:tenantId': 'tenant-a', exp: future });
    const response = await router.handler({
      request: request({
        authorization: { value: `Bearer ${token}` },
        'x-cell-router-context': { value: 'attacker-supplied' },
      }),
    });

    expect(response.statusCode).toBeUndefined();
    expect(kvsGet).toHaveBeenCalledWith('tenant-a', { format: 'string' });
    const context = JSON.parse(response.headers['x-cell-router-context'].value);
    expect(context).toEqual({
      tenantId: 'tenant-a',
      cellUrl: 'https://cell.example.com/prod',
      region: 'us-east-1',
      issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example',
      clientId: 'client-id',
    });
  });

  test('fails closed when a routing record is incomplete', async () => {
    const kvsGet = jest.fn().mockResolvedValue(JSON.stringify({
      cellUrl: 'https://cell.example.com/prod',
    }));
    const router = loadRouter(kvsGet);
    const token = unsignedToken({ 'custom:tenantId': 'tenant-a', exp: future });
    const response = await router.handler({
      request: request({ authorization: { value: `Bearer ${token}` } }),
    });
    expect(response.statusCode).toBe(401);
  });
  test('fails closed when a routing record has no Region', async () => {
    const kvsGet = jest.fn().mockResolvedValue(JSON.stringify({
      cellUrl: 'https://cell.example.com/prod',
      userPoolId: 'us-east-1_example',
      appClientId: 'client-id',
    }));
    const router = loadRouter(kvsGet);
    const token = unsignedToken({ 'custom:tenantId': 'tenant-a', exp: future });
    const response = await router.handler({
      request: request({ authorization: { value: `Bearer ${token}` } }),
    });
    expect(response.statusCode).toBe(401);
  });

  test('fails closed when the user pool is not in the record Region', async () => {
    const kvsGet = jest.fn().mockResolvedValue(JSON.stringify({
      cellUrl: 'https://cell.example.com/prod',
      userPoolId: 'eu-west-1_example',
      appClientId: 'client-id',
      region: 'us-east-1',
    }));
    const router = loadRouter(kvsGet);
    const token = unsignedToken({ 'custom:tenantId': 'tenant-a', exp: future });
    const response = await router.handler({
      request: request({ authorization: { value: `Bearer ${token}` } }),
    });
    expect(response.statusCode).toBe(401);
  });

  test('rejects tenant IDs with characters outside the ID format', async () => {
    const kvsGet = jest.fn();
    const router = loadRouter(kvsGet);
    const token = unsignedToken({ 'custom:tenantId': 'cell#tenant', exp: future });
    const response = await router.handler({
      request: request({ authorization: { value: `Bearer ${token}` } }),
    });
    expect(response.statusCode).toBe(401);
    expect(kvsGet).not.toHaveBeenCalled();
  });
});
