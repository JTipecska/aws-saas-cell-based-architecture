# Cell resilience experiments with AWS Fault Injection Service

This folder contains example AWS FIS experiment templates for one cell. It is a
test harness, not part of the workshop application. Use it only in a sandbox or
test account, against a cell and tenant created for the exercise.

The action shapes follow the AWS
[FIS template library](https://github.com/aws-samples/fis-template-library).
The templates target the tags this repository already applies to cell
resources, so no resource IDs are hard-coded.

| Scenario | Failure induced | Recovery expected | Source |
|---|---|---|---|
| `ecs-task-stop` | Stop one product task | ECS starts a replacement; the second task keeps serving | Adapted from `ecs-fargate-az-impairment` (`aws:ecs:stop-task`) |
| `ec2-terminate` | Terminate one ECS container instance | The Auto Scaling group replaces the instance and ECS reschedules its tasks | Adapted from `ec2-instances-terminate` |
| `az-impairment` | Block intra-VPC traffic between one AZ and the others for 2 minutes | Tasks in the healthy AZ keep serving; FIS restores connectivity when the action ends | Adapted from `ecs-fargate-az-impairment` (`aws:network:disrupt-connectivity`) |
| `aurora-failover` | Fail the Aurora cluster over to its reader | The writer endpoint moves to the reader; the product service reconnects | Adapted from `aurora-cluster-failover` |
| CloudWatch Logs egress block | Deny the cell's egress to CloudWatch Logs endpoints | Product requests keep succeeding; only log delivery is impaired | Existing `scripts/inject-failure-cloudwatch-api.sh` (run it directly, it is not a FIS template) |
| Router/KVS denial paths | Missing, malformed, expired or forged tokens; corrupted routing records | Requests get `401` at the edge and no origin call is made | Existing `test/` and the live deny-path checks in the session runbook |

More scenarios from the library that apply to this architecture, not deployed
here because they need extra SSM Automation documents or instance roles:

- `aurora-postgres-cluster-loadtest-failover`: failover while the database is under load.
- `database-connection-limit-exhaustion` and `database-slow-query`: application-visible database failures.
- `cloudfront-impairment`: disable a distribution through SSM Automation.
- `ec2-spot-interruption`: only relevant if a cell uses Spot capacity.

## Safety

- Use a test account and a cell created for the exercise. Do not run these
  templates against a shared, production or customer account.
- Run one scenario at a time. Start with `ecs-task-stop`, then `ec2-terminate`,
  then `az-impairment`, and finish with `aurora-failover`.
- The stack creates a CloudWatch alarm on the cell ALB's 5xx count. FIS stops an
  experiment if that alarm stays in ALARM for three minutes. You can also stop
  one manually:

  ```bash
  bash fis/scripts/stop-experiment.sh <experimentId>
  ```

- The network impairment action restores connectivity when it finishes. The
  EC2 termination action cannot be undone, but the Auto Scaling group replaces
  the instance. Aurora failover leaves the writer in the other AZ until you
  fail it back.
- The FIS role has the EC2, ECS, RDS and CloudWatch permissions needed by these
  examples. Review and narrow it before using it outside a sandbox.

## Deploy

Set the account guard variables used by the rest of the repository, then:

```bash
export EXPECTED_ACCOUNT=111122223333
export EXPECTED_REGION=us-east-1
export CONFIRM_ACCOUNT=111122223333
export AWS_REGION=us-east-1

bash fis/scripts/deploy.sh <cellId> <tenantId> us-east-1a
```

The templates target:

- EC2 instances and subnets tagged `SaaSApplicationService=CellAppPlane-<cellId>`
- ECS tasks tagged `TenantId=<tenantId>` in the cell's cluster
- The Aurora cluster tagged `SaaSApplicationService=CellAppPlane-<cellId>`

The cell and tenant must be running before you deploy the stack. If the cell's
ALB export is missing, the stack fails at deploy time.

## Run

```bash
bash fis/scripts/run-experiment.sh ecs-task-stop
bash fis/scripts/run-experiment.sh ec2-terminate
bash fis/scripts/run-experiment.sh az-impairment
bash fis/scripts/run-experiment.sh aurora-failover
```

While an experiment runs, call the product service through the cell router in a
loop and record the HTTP status codes. A useful check is one request every two
seconds, with the tenant's ID token:

```bash
while true; do
  date +%H:%M:%S
  curl -s -o /dev/null -w '%{http_code}\n' \
    -H "Authorization: Bearer $ID_TOKEN" \
    "https://<router-distribution>/product/"
  sleep 2
done
```

Expect brief errors during the EC2 and Aurora experiments while replacement
capacity and the writer endpoint move, then a return to `200`. The task-stop
experiment should have no impact once the cell runs two tasks. The AZ impairment
should keep serving from the healthy AZ.

## Reference run results

The following results were measured on 2026-12-15 in a sandbox account
(us-east-1) with a cell running two product tasks, two ECS container instances
and an Aurora reader. Traffic was one `GET /product/` request per second through
the cell router.

| Scenario | Observed impact | Recovery |
|---|---|---|
| `ecs-task-stop` | No failed requests | ECS started a replacement task; two tasks were running again |
| `ec2-terminate` | One `502` and one timeout | The Auto Scaling group replaced the instance; two instances and two tasks were running again within about a minute |
| `az-impairment` | 10 request timeouts over about 90 seconds | All requests returned `200` after FIS restored the network ACL |
| `aurora-failover` | Three `500` responses over about five seconds | The writer endpoint moved to the reader and requests returned `200` |
| CloudWatch Logs egress block | No failed requests | Log delivery only; the product path was unaffected |
| Malformed, missing-Region and attacker-host routing records | `401` at the edge while the bad record was active | Restoring the original record returned the tenant to `200` |

The AZ result is not zero-impact. The cell's request path has several hops
(API Gateway VPC link, NLB, ALB and targets) that can cross AZs, so a network
partition can interrupt in-flight requests even with two tasks. The cell
recovers automatically when connectivity returns. To reduce the blast radius
further, remove cross-AZ hops from the request path and place the API Gateway
VPC link, load balancers and tasks in the same AZ set, or route traffic per AZ.

The first AZ experiment failed before injecting a fault because the FIS role
was missing `ec2:CreateTags`, `ec2:DescribeManagedPrefixLists` and
`ec2:GetManagedPrefixListEntries`. Those permissions are now in the stack.

## Clean up

Delete the experiment templates when you are done:

```bash
cd <repo root>
npx cdk destroy --app "npx ts-node --prefer-ts-exts fis/bin/fis.ts" \
  --context cellId=<cellId> --context tenantId=<tenantId> FisExperiments
```
