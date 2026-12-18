## Building resilient and scalable SaaS applications with a cell-based architecture

This repository is the code for the AWS workshop
[Building resilient and scalable SaaS applications with a cell-based architecture](https://catalog.us-east-1.prod.workshops.aws/workshops/44d6042c-1ff7-43c2-9343-cff46c43e165/en-US).
It deploys a multi-tenant SaaS application into independent cells and shows
how to provision, route to, observe and deploy those cells.

This is sample code. Read [What is production-oriented and what is a sample](#what-is-production-oriented-and-what-is-a-sample)
before reusing any part of it, and review it against your own security and
availability requirements.

For background on the pattern, see the AWS Well-Architected whitepaper
[Reducing the Scope of Impact with Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html).

## Architecture

| Component | Stack | Role |
|---|---|---|
| Cell router | `CellRouter` | Routes each request to its tenant's cell, and rejects it at the edge if the tenant is not routed or the token is invalid. |
| Cell management system | `CellManagementSystem` | Administrator API to create cells, place tenants, and activate or deactivate their routing. |
| Cell provisioning system | `CellProvisioningSystem` | Step Functions and CodeBuild workflows that deploy cells and tenants in waves. |
| Observability | `CommonObservability` | Dashboards and alarms across cells. |
| Bridge | `Bridge` | Source bucket and shared configuration for the provisioning pipeline. |
| Cell application plane | `Cell-<cellId>`, `Cell-<cellId>-Tenant-<tenantId>` | The sample product service that runs in each cell. |

### Cell router

The router is a CloudFront distribution with two functions.

1. A **CloudFront Function** (viewer request) reads `custom:tenantId` from
   the bearer token. It looks up the tenant's routing record in CloudFront
   KeyValueStore and returns `401` if there is no record. It does not trust
   the token yet. It only selects a candidate route and passes it on in an
   internal header, overwriting any value the viewer sent.
2. A **Lambda@Edge function** (origin request) verifies the token's RS256
   signature against the cell's Cognito user pool. It checks issuer,
   audience, `token_use=id`, expiry, and that the tenant in the token matches
   the routing record. Then it sets the cell's API Gateway endpoint as the
   origin. Only Regional API Gateway hosts in the cell's own Region are
   accepted as origins.

Each tenant's routing record in KeyValueStore is a JSON object:

```json
{"cellUrl": "https://abcde12345.execute-api.us-east-1.amazonaws.com/prod/",
 "userPoolId": "us-east-1_AbCdEf123", "appClientId": "...", "region": "us-east-1"}
```

KeyValueStore is updated only by activate and deactivate operations, not on the request path. Cell task roles have no KeyValueStore write permission. Records written by older versions of this repository were plain URLs. Those
tenants get `401` until you activate them again with `scripts/test_activatetenant.sh`.

Caching is disabled (TTL 0), and only `Content-Type`, `tenantid` and the
routing header are forwarded to the origin. Optional context values
`routerCertificateArn` and `routerDomainNames` (set them together) put the
router on your own domain.

### Cell management system

- The API is a Regional API Gateway. A Lambda token authorizer validates a
  Cognito ID token (signature, issuer, audience, `token_use`). It also
  requires membership in the `cell-administrators` group, and returns an
  explicit Deny otherwise.
- The administrator user pool requires TOTP MFA and a 14-character password.
  Self sign-up is off. Deletion protection is on and the pool is retained on
  stack deletion.
- Request bodies and query parameters are validated by API Gateway. CORS is
  off unless you set the `corsAllowedOrigins` context to a list of exact
  origins. Wildcards are rejected. The cell API uses the same rule.
- Tenant activation checks the IDs and the cell's metadata. It never moves a
  tenant that is already routed to a different cell. To move a tenant,
  deactivate it, migrate its data, then activate it in the new cell.
- The management table has deletion protection and point-in-time recovery.
  Log groups are retained, and Lambdas do not log tokens or request bodies.

## What is production-oriented and what is a sample

| Area | Status |
|---|---|
| Cell router (CloudFront Function, Lambda@Edge, KeyValueStore) | Production-oriented. Fails closed on any missing or invalid input. |
| Cell management API, authorizer and administrator identity | Production-oriented. |
| Optional Control Tower account registration (`organizationAutomation`) | Production-oriented, off by default. Registers vended accounts; does not deploy cells or close accounts. See [Control Tower and AWS Organizations automation](docs/control-tower-organizations-automation.md). |
| Tenant placement and migration | Documented workflow, not an automated migration service. See [Tenant placement and migration](docs/tenant-placement-and-migration.md). |
| FIS resilience experiments (`fis/`) | Example test harness, not deployed with the application. See [fis/README.md](fis/README.md). |
| Deployment scripts and account guard | Production-oriented for a single test or sandbox account. |
| Cell application plane (ECS service, ALB/NLB, Aurora, product service) | **Sample.** Shows how a cell works. Not hardened. |
| Tenant provisioning and the sample tenant users | **Sample.** |
| Workshop lab solutions in `Solution/` | **Sample.** Drop-in answers for the labs. |

Hardening applied to the sample application plane after the security review
(details in [docs/security-review.md](docs/security-review.md)):

- The product service verifies the Cognito ID token itself (signature,
  issuer, audience, `token_use=id`) and requires the `tenantId` header to
  equal the token's `custom:tenantId`. It does not rely on the API Gateway
  authorizer alone.
- The task role and the execution role are separate. The database
  initializer can read only the cluster secret and `<cellId>-*Credentials`
  secrets.
- Connections to Aurora require TLS (`rds.force_ssl=1`, `sslmode=require`).
  Tenant SQL grants are narrowed and `CONNECT` is revoked from `PUBLIC`.
- The container runs Gunicorn as a non-root user on port 8080. ECR tags are
  immutable.
- The tenant user pool needs 12-character passwords, optional MFA and threat
  protection, and does not allow `USER_PASSWORD_AUTH`.

Known limitations of the sample application plane, to fix before you run
anything like it in production:

- Each cell uses two Availability Zones, a single Aurora writer and two
  product tasks. The cell includes an Aurora reader for failover. For higher
  availability, use three AZs and test zonal failover.
- The load balancers inside the cell listen on HTTP, inside the VPC. Use TLS
  end to end.
- The router has no AWS WAF web ACL. Add one with rate-based rules before
  you expose it.
- The Lambda@Edge origin check accepts any Regional API Gateway host in the
  cell's Region. Pin it to the host recorded for the tenant's cell.
- Some test scripts pass passwords as command-line arguments. Use them only
  on a single-user workstation.

## Prerequisites

- An AWS account you can deploy to without affecting anything else. Use a
  sandbox or test account.
- Node.js 22 or later, the AWS CLI v2, `jq`, `zip`, `openssl`, and Python 3.13
  with `pip`. If your default `python3` is older, set `LAMBDA_BUNDLING_PYTHON`
  to a Python 3.13 interpreter. Otherwise CDK falls back to Docker to bundle
  the Lambda functions.

## Deploy

Every script that changes the account first confirms the target:

```bash
export EXPECTED_ACCOUNT=111122223333   # the account you intend to change
export EXPECTED_REGION=us-east-1
export CONFIRM_ACCOUNT=111122223333    # repeat it to confirm
export AWS_REGION=us-east-1
```

The guard stops if the current credentials belong to another account or
Region, or if the caller ARN looks like a production role. Deployments stop
for approval of any IAM or security group broadening.

1. Deploy the solution:

   `bash ./scripts/deploy.sh`

2. Create a management administrator and enrol an authenticator app. You are
   asked for a password and shown a TOTP secret once:

   `CELL_ADMIN_USERNAME=admin bash ./scripts/setup-management-admin.sh`

   The other scripts sign in as this user. Set `CELL_ADMIN_USERNAME`. They
   prompt for the password and authenticator code, or read
   `CELL_ADMIN_PASSWORD` and `CELL_ADMIN_TOTP_CODE`.

3. Create a cell. `freetier` is the cell name, `S` the size (`S`, `M` or `L`)
   and `1` the deployment wave. The script waits until the cell is available
   and writes its ID to `cell_id.txt`:

   `bash ./scripts/test_createcell.sh freetier S 1`

4. Create a tenant in the cell. Use an email address you control. Cognito
   sends the tenant admin's temporary password there. The tenant ID is written
   to `tenant_id.txt`:

   `bash ./scripts/test_createtenant.sh <cellId> tenant1 you@example.com free`

5. Activate the tenant. This writes its routing record to the cell router:

   `bash ./scripts/test_activatetenant.sh <cellId> <tenantId>`

6. (Sample application) Add and list products through the cell router as the
   tenant's admin user. The script sets a new random password on that user:

   `bash ./scripts/test_product.sh <cellId> <tenantId>`

7. (Optional) After changing the sample application plane, upload it again.
   This starts the cell deployment pipeline, which updates every cell in waves:

   `bash ./scripts/package-app-plane.sh`

`install.sh` runs steps 1 to 5 in order. It needs `CELL_ADMIN_USERNAME` and
`TENANT_EMAIL`.

## Clean up

Remove tenants and cells before the control-plane stacks. The teardown script
deactivates each tenant's routing, deletes its stack and metadata, then
deletes the cell:

```bash
bash ./scripts/teardown-cells-tenants.sh "<cellId>:<tenantId> <tenantId>" "<cellId2>:"
```

Then delete the remaining stacks with `npx cdk destroy`. The management user
pool, management table and log groups are retained by design. Delete them
yourself when you no longer need them. You must turn off deletion protection
first.

## Tests

```bash
npm test                                  # Jest: router functions and stack assertions
python3.13 -m pip install -r test/requirements.txt
PYTHON=python3.13 npm run test:python     # Python: authorizer and tenant routing Lambdas
```

## Security

The results of the security review and the open items are in
[docs/security-review.md](docs/security-review.md).

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.
