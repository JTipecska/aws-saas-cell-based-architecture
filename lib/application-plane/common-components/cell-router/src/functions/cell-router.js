import cf from 'cloudfront';

const kvsHandle = cf.kvs();

// Keep logging off at the edge. Tenant identifiers and endpoints are sensitive metadata.
const LOGGING_ENABLED = false;

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

// CloudFront Functions response shape (not the Lambda@Edge shape): numeric
// statusCode, headers as { name: { value } }, body as { encoding, data }.
const UNAUTHORIZED_RESPONSE = {
    statusCode: 401,
    statusDescription: 'Unauthorized',
    headers: {
        'www-authenticate': { value: 'Bearer' },
        'content-type': { value: 'application/json' },
        'cache-control': { value: 'no-store' },
    },
    body: { encoding: 'text', data: '{"message":"Unauthorized"}' },
};

function handler(event) {
    const request = event.request;
    const authorization = request.headers.authorization && request.headers.authorization.value;

    if (!authorization) {
        return UNAUTHORIZED_RESPONSE;
    }

    const token = parseBearerToken(authorization);
    if (!token) {
        return UNAUTHORIZED_RESPONSE;
    }

    let tenantId;
    try {
        tenantId = getTenantIdFromJwt(token);
    } catch (error) {
        return UNAUTHORIZED_RESPONSE;
    }

    if (!TENANT_ID_PATTERN.test(tenantId)) {
        return UNAUTHORIZED_RESPONSE;
    }

    return getRoutingContext(tenantId).then((routingContext) => {
        if (!routingContext) {
            return UNAUTHORIZED_RESPONSE;
        }

        // These headers are overwritten on every request. The origin-request
        // Lambda@Edge function validates the token before using them.
        delete request.headers['x-cell-router-context'];
        request.headers['x-cell-router-context'] = {
            value: JSON.stringify(routingContext),
        };

        return request;
    }).catch((error) => {
        log('Routing lookup failed');
        return UNAUTHORIZED_RESPONSE;
    });
}

async function getRoutingContext(tenantId) {
    try {
        const value = await kvsHandle.get(tenantId, { format: 'string' });
        if (!value) {
            return null;
        }

        const parsed = JSON.parse(value);
        if (
            typeof parsed.cellUrl !== 'string'
            || typeof parsed.userPoolId !== 'string'
            || typeof parsed.appClientId !== 'string'
            || typeof parsed.region !== 'string'
            || !REGION_PATTERN.test(parsed.region)
            || parsed.userPoolId.indexOf(parsed.region + '_') !== 0
        ) {
            return null;
        }

        return {
            tenantId: tenantId,
            cellUrl: parsed.cellUrl,
            region: parsed.region,
            issuer: 'https://cognito-idp.' + parsed.region + '.amazonaws.com/' + parsed.userPoolId,
            clientId: parsed.appClientId,
        };
    } catch (error) {
        log('No routing record found');
        return null;
    }
}

function parseBearerToken(authorization) {
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
    return match ? match[1] : null;
}

function getTenantIdFromJwt(token) {
    const segments = token.split('.');
    if (segments.length !== 3) {
        throw new Error('Invalid token');
    }

    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    if (typeof payload['custom:tenantId'] !== 'string') {
        throw new Error('Missing tenant');
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) {
        throw new Error('Token expired');
    }
    if (typeof payload.nbf === 'number' && payload.nbf > now) {
        throw new Error('Token not active');
    }

    return payload['custom:tenantId'];
}

function log(message) {
    if (LOGGING_ENABLED) {
        console.log(message);
    }
}

// Exported only for unit tests. CloudFront Functions ignores module.exports.
if (typeof module !== 'undefined') {
    module.exports = {
        handler,
        getTenantIdFromJwt,
        parseBearerToken,
        getRoutingContext,
    };
}