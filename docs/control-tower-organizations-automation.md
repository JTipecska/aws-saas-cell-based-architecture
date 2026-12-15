# Control Tower and AWS Organizations automation for cell accounts

The sample deploys every cell into one account so the workshop stays simple.
The production pattern is one account per cell, or a small number of cells per
account, with AWS Control Tower and AWS Organizations providing account
vending, guardrails and audit. This page describes how cell management fits
into that pattern.

The repository includes an optional, off-by-default integration. It registers
accounts that Control Tower has finished vending and emits a
`CellAccountAvailable` event. It does not create cells, move accounts between
OUs, or close accounts. Those steps stay in your provisioning workflow and
require an explicit policy.

## Flow

1. A platform administrator requests a cell account through Control Tower
   Account Factory, or through Account Factory for Terraform (AFT). The request
   targets a `Cells` OU and applies the account tags your provisioning workflow
   needs, for example `CellSize`, `CellTier` and `WaveNumber`.
2. Control Tower creates and baselines the account. When it finishes, it emits
   a `CreateManagedAccount` lifecycle event. Retrying a failed create or
   enrolling an existing account can produce `UpdateManagedAccount` instead, so
   the automation handles both.
3. Control Tower writes the event to CloudTrail and delivers it to the default
   EventBridge bus in the Control Tower home Region. The optional rule in
   `organization-automation-construct.ts` matches these events and invokes a
   Lambda function.
4. The Lambda validates the event, requires `state = SUCCEEDED`, checks the
   account ID and OU, and writes an `ACCOUNT#<accountId>` record to the cell
   management table. It then publishes `CellAccountAvailable` to the cell
   management bus.
5. Your cell provisioning workflow consumes that event. It reads the account's
   tags, creates the cell record, and deploys the cell stack into the new
   account through a cross-account role.

The account record is separate from cell records (`PK = ACCOUNT#<accountId>`),
so a failed cell deployment does not make the account look like a cell. The
workflow should mark the account `IN_USE` when it assigns a cell and
`AVAILABLE` again only after a deliberate clean-up.

## What the optional construct creates

- An EventBridge rule on the default bus for
  `CreateManagedAccount` and `UpdateManagedAccount`.
- A Lambda function that validates and registers the account.
- An SQS dead-letter queue for events that fail after retries.
- `dynamodb:PutItem` and `dynamodb:UpdateItem` on the management table, and
  `events:PutEvents` on the cell management bus.

The rule is off unless you set:

```bash
npx cdk deploy CellManagementSystem \
  --context 'organizationAutomation={"enabled":true,"allowedOuIds":["ou-abcd-12345678"]}'
```

`allowedOuIds` is optional but recommended. Without it, any account that
Control Tower successfully creates or updates in the organization can register
itself. With it, the Lambda ignores accounts outside the cell OUs.

Prerequisites:

- AWS Control Tower with Account Factory.
- An active CloudTrail trail. Control Tower lifecycle events reach EventBridge
  through CloudTrail.
- The stack must be deployed in the Control Tower home Region, because that is
  where the lifecycle events are delivered.
- The deployment identity needs permission to create the rule, Lambda and
  queue. It does not need Organizations write access.

## Cross-account cell deployment

The sample's CodeBuild projects deploy into their own account. For an
account-per-cell deployment, keep the cell management and provisioning control
plane in a dedicated tooling account and give each cell account a dedicated
provisioning role:

- Create `CellProvisionerRole` in every cell account as part of the Account
  Factory baseline, using AFT or Customizations for Control Tower. Do not use
  the broad `OrganizationAccountAccessRole` for routine deployments.
- Allow the tooling account's provisioning role to assume it, with an external
  ID or an `aws:SourceAccount`/`aws:SourceArn` condition.
- Grant only the permissions needed to create the cell VPC, ECS, Aurora, IAM
  roles and related resources. Scope IAM permissions to the cell's naming
  prefix.
- Pass `CELL_ACCOUNT_ID` and `CELL_REGION` into the cell deployment and assume
  the role before running `cdk deploy`. The existing `deployment-guard.sh`
  should then compare the assumed account with the expected cell account, not
  just the caller's account.
- Store the account ID, Region and deployment state in the cell record. The
  router's routing record already carries the Region and the cell's Cognito
  pool, so tenants do not need to know which account hosts their cell.

## Decommissioning

Keep account closure separate from cell deletion:

1. Stop new tenant placement in the cell.
2. Deactivate tenant routing and move or remove tenants.
3. Delete the cell stack and confirm the data retention requirements.
4. Remove the account record from the cell management table.
5. Close the account through Control Tower or Organizations only after an
   explicit approval, with backups and retention handled by your data policy.

Do not wire account closure directly to a `DeleteManagedAccount` event without a
manual gate. Account closure is hard to reverse and can delete every resource
in the cell.

## Security notes

- Treat the lifecycle event as input: validate the account ID, OU, event name
  and `state`, and ignore accounts outside the allowed OUs. Do not let an event
  choose an arbitrary IAM role or stack name.
- Use a dead-letter queue and alert on it. A failed registration must not look
  like a successful cell deployment.
- The management account should only run Control Tower and organization
  governance. Keep cell management and cell workloads in member accounts.
- Apply tag policies and preventive controls that require the tags the
  provisioning workflow needs, deny public endpoints, and restrict Regions.
- Keep the router's KVS writes in the management account. Cell accounts should
  never have permission to modify tenant routing.

## References

- [Control Tower lifecycle events](https://docs.aws.amazon.com/controltower/latest/userguide/lifecycle-events.html)
- [Control Tower Account Factory](https://docs.aws.amazon.com/controltower/latest/userguide/account-factory.html)
- [AWS Organizations](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_introduction.html)
- [Customizations for AWS Control Tower](https://docs.aws.amazon.com/controltower/latest/userguide/customizations.html)
