# Security review

This records a review of the repository on the `feature/cell-router-production-hardening`
branch, the fixes applied, and what remains open. The review covered the
router, the management system, the sample cell application plane, the
provisioning pipeline, the FIS harness and the scripts. The fixes were
deployed to a test account and the product path returned `200` afterwards.

## High findings (fixed)

| ID | Finding | Fix |
|---|---|---|
| H1 | The sample product service could write a 1 MB log entry, which with a blocking log driver can stall the task. | The entry is gated by `SIMULATE_LOG_FAILURE`. The log driver is non-blocking. |
| H2 | `rds.py` printed the tenant database password and used `eval` on a secret value. | The password is no longer logged. `json.loads` replaces `eval`. |
| H3 | The database initializer role could read any secret. | The role is limited to the cluster secret and `<cellId>-*Credentials-*`. `rds.py` validates `tenantId` and the secret name. |
| H4 | The product service trusted the tenant ID in the request. | It verifies the Cognito JWT (JWKS, issuer, audience, `token_use=id`) and requires the `tenantId` header to equal the claim. Tests are in `test/product_auth_test.py`. |

## Medium and low findings (fixed)

- TLS to Aurora is required (`rds.force_ssl=1`, `sslmode=require`).
- Error responses are generic and carry a request ID.
- The container runs Gunicorn as a non-root user on port 8080.
- Task and execution roles are separate.
- Custom-resource policies are scoped, and `installLatestAwsSdk` is removed.
- The tenant user pool needs 12-character passwords, has optional MFA and
  threat protection, and disables `USER_PASSWORD_AUTH`.
- The cell ALB listener is not open to the internet. A rule allows the VPC CIDR.
- API Gateway stage throttling is set.
- The `httpd` user data is removed. The database security group has no egress.
- SQL grants are narrowed. `CONNECT` is revoked from `PUBLIC`.
- ECR image tags are immutable.
- Account automation uses `if_not_exists` on account status, checks
  `FailedEntryCount`, and requires a non-empty `allowedOuIds`.
- The FIS role limits termination and trusts only `aws:SourceAccount`.
- Scripts use the deployment guard. Admin group changes need confirmation.
- The tenant ID pattern is enforced in CDK.

## Open items

| Item | Risk | Suggested fix |
|---|---|---|
| Lambda@Edge accepts any Regional API Gateway host in the cell's Region. | A routing record that points to another API in the Region would be followed. Only administrators can write records. | Pin the host to the record's `cellUrl`. |
| No AWS WAF on the router. | No rate limiting at the edge. | Add a web ACL with rate-based and managed rules. |
| `management-auth.sh` and some test scripts accept passwords as arguments. | Passwords can appear in shell history and process lists. | Read passwords from a prompt or a file descriptor. |
| Cell load balancers use HTTP inside the VPC. | Traffic inside the VPC is not encrypted. | Terminate TLS with ACM certificates on the ALB. |
| Aurora uses `sslmode=require`. | The connection is encrypted but does not verify the database certificate. | Use `verify-full` with the RDS CA bundle. |
| The FIS role retains `ec2:ReplaceNetworkAclAssociation`, and its stop alarms do not include ELB 5xx or unhealthy-host metrics. | The role has an unused permission, and some outage modes may not trigger the stop alarm. | Remove the unused action. Add `HTTPCode_ELB_5XX_Count` and `UnHealthyHostCount` alarms. |
| Aurora deletion protection and retention are off unless the `retainData` context is true. | Stack deletion can destroy the sample database. | Set `retainData=true` for any environment whose data must survive stack deletion. |
| Legacy tenants use the unscoped `<tenantId>Credentials-*` secret name. | A cell role can read a legacy secret with the same tenant ID. | Migrate legacy tenants to `<cellId>-<tenantId>Credentials` and remove the compatibility permission. |

## Checks run

- Jest: 44 tests. Python: 47 tests. `tsc` clean.
- `npm audit`: 0 vulnerabilities. `pip-audit`: none.
- On 2026-12-18, redeployed the FIS stack with the corrected target-group alarm dimension. Both alarms were OK. The `ecs-task-stop` and `ec2-terminate` experiments completed under the scoped FIS role, and both targets returned to healthy.
