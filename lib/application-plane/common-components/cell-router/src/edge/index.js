'use strict';

const { URL } = require('url');
const { JwtRsaVerifier } = require('aws-jwt-verify');

const verifiers = new Map();
const MAX_CACHED_VERIFIERS = 100;

const UNAUTHORIZED_RESPONSE = {
  status: '401',
  statusDescription: 'Unauthorized',
  headers: {
    'www-authenticate': [{ key: 'WWW-Authenticate', value: 'Bearer' }],
    'content-type': [{ key: 'Content-Type', value: 'application/json' }],
    'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
  },
  body: JSON.stringify({ message: 'Unauthorized' }),
};

function header(request, name) {
  const values = request.headers[name.toLowerCase()];
  return values && values.length > 0 ? values[0].value : undefined;
}

function getVerifier(issuer, clientId) {
  const cacheKey = `${issuer}|${clientId}`;
  if (!verifiers.has(cacheKey)) {
    if (verifiers.size >= MAX_CACHED_VERIFIERS) {
      verifiers.clear();
    }
    verifiers.set(cacheKey, JwtRsaVerifier.create({
      issuer,
      audience: clientId,
      jwksUri: `${issuer}/.well-known/jwks.json`,
    }));
  }
  return verifiers.get(cacheKey);
}

function parseBearerToken(authorization) {
  if (typeof authorization !== 'string') {
    return null;
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
  return match ? match[1] : null;
}

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const ISSUER_PATTERN = /^https:\/\/cognito-idp\.([a-z]{2}(?:-[a-z]+)+-\d{1,2})\.amazonaws\.com\/([a-z]{2}(?:-[a-z]+)+-\d{1,2})_[A-Za-z0-9]+$/;
const CLIENT_ID_PATTERN = /^[a-z0-9]{1,128}$/;
// Cells in this pattern are fronted by a Regional API Gateway endpoint. Only
// those hosts may become an origin, so a bad routing record cannot send
// tenant traffic to an arbitrary host.
const CELL_HOST_PATTERN = /^[a-z0-9]{10}\.execute-api\.([a-z]{2}(?:-[a-z]+)+-\d{1,2})\.amazonaws\.com$/;
const CELL_PATH_PATTERN = /^(\/[A-Za-z0-9._-]+)*\/?$/;

function parseCellUrl(value, expectedRegion) {
  const url = new URL(value);
  const hostMatch = CELL_HOST_PATTERN.exec(url.hostname);
  if (
    url.protocol !== 'https:'
    || url.port
    || url.username
    || url.password
    || url.search
    || url.hash
    || !hostMatch
    || !CELL_PATH_PATTERN.test(url.pathname)
    || (expectedRegion !== undefined && hostMatch[1] !== expectedRegion)
  ) {
    throw new Error('Invalid cell endpoint');
  }

  return {
    domainName: url.hostname,
    path: url.pathname.replace(/\/$/, ''),
  };
}

function validateRoutingContext(routingContext) {
  if (!routingContext || typeof routingContext !== 'object') {
    return null;
  }
  const { tenantId, issuer, clientId, cellUrl, region } = routingContext;
  if (
    typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)
    || typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)
    || typeof cellUrl !== 'string'
    || typeof region !== 'string' || !REGION_PATTERN.test(region)
    || typeof issuer !== 'string'
  ) {
    return null;
  }
  const issuerMatch = ISSUER_PATTERN.exec(issuer);
  if (!issuerMatch || issuerMatch[1] !== region || issuerMatch[2] !== region) {
    return null;
  }
  return { tenantId, issuer, clientId, cellUrl, region };
}

async function routeRequest(request) {
  const authorization = header(request, 'authorization');
  const contextHeader = header(request, 'x-cell-router-context');

  if (!contextHeader) {
    return UNAUTHORIZED_RESPONSE;
  }

  let routingContext;
  try {
    routingContext = validateRoutingContext(JSON.parse(contextHeader));
  } catch (error) {
    return UNAUTHORIZED_RESPONSE;
  }
  if (!routingContext) {
    return UNAUTHORIZED_RESPONSE;
  }

  const { tenantId, issuer, clientId, cellUrl, region } = routingContext;
  // Reject a bad endpoint before any network call to the issuer's JWKS.
  const cell = parseCellUrl(cellUrl, region);

  const token = parseBearerToken(authorization);
  if (!token) {
    return UNAUTHORIZED_RESPONSE;
  }

  const claims = await getVerifier(issuer, clientId).verify(token);
  if (claims.token_use !== 'id' || claims['custom:tenantId'] !== tenantId) {
    return UNAUTHORIZED_RESPONSE;
  }

  request.origin = {
    custom: {
      domainName: cell.domainName,
      port: 443,
      protocol: 'https',
      path: cell.path,
      sslProtocols: ['TLSv1.2'],
      readTimeout: 30,
      keepaliveTimeout: 5,
    },
  };
  // CloudFront keeps the Host of the distribution's default origin when the
  // origin changes. API Gateway routes on Host, so it must match the cell.
  request.headers.host = [{ key: 'Host', value: cell.domainName }];
  request.headers.tenantid = [{ key: 'tenantid', value: tenantId }];
  delete request.headers['x-cell-router-context'];
  return request;
}

exports.handler = async (event) => {
  const request = event.Records[0].cf.request;
  try {
    return await routeRequest(request);
  } catch (error) {
    console.warn('Request denied: token validation failed');
    return UNAUTHORIZED_RESPONSE;
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports.routeRequest = routeRequest;
  module.exports.parseCellUrl = parseCellUrl;
  module.exports.parseBearerToken = parseBearerToken;
  module.exports.validateRoutingContext = validateRoutingContext;
}