# Tenant placement, data sharing and migration between cells

A cell is a failure boundary, not an automatic failover domain. Moving a
stateful tenant to a new cell is an explicit, audited workflow. Redirecting
traffic before the target has the data, or while the source can still accept
writes, risks data loss and split-brain writes.

## What is shared

| Layer | Sharing model in this sample |
|---|---|
| Tenant data | One PostgreSQL database and role per tenant inside the cell's Aurora cluster. Tenants in a cell share the cluster, but not database roles or schemas. |
| Cell compute | ECS tasks in the cell serve the cell's tenants. Each tenant has its own service, task role and database secret. |
| Cell control plane | Cell management API, cell metadata table and the router's KeyValueStore mapping are shared across cells, but are not in the cell data path after the routing record is read. |
| Tenant identity | Cognito user pools are per cell. A tenant that moves needs a user in the target cell's pool. The router validates the token against the pool recorded in the tenant's routing record. |
| Secrets | New cells use `<cellId>-<tenantId>Credentials`, so the same tenant can exist in a source and target cell in one account. The product service falls back to the legacy `<tenantId>Credentials` name for older cells. |

Cells do not share databases, caches or writable storage. Cross-cell calls are
for migration only, not steady-state request processing. In production, put
cell accounts in separate AWS accounts so a cell-level IAM or account failure
cannot reach another cell.

## Assignment strategies

`AssignTenantToCell` places a tenant in the cell named by the caller. It checks
that the cell is `available` and that `cell_utilization` is below
`cell_max_capacity`, then creates the tenant metadata and starts the tenant
provisioning workflow. It does not choose a cell automatically.

Choose the cell outside the request path using:

- **Tier and isolation.** Put free or small tenants in shared cells and large or
  regulated tenants in dedicated cells. A dedicated cell is the simplest way to
  contain a noisy neighbor.
- **Measured capacity.** Track CPU, memory, database connections, storage and
  request latency, not only tenant count. Keep headroom for one cell evacuation.
- **Residency and compliance.** A tenant's Region and cell must match its data
  residency requirement.
- **Failure-domain balance.** Spread tenants of the same customer or workload
  across cells where the application allows it, so one cell loss does not remove
  every environment.
- **Migration cost.** Moving a tenant costs data copy time and operational risk.
  Do not rebalance for small utilization differences.

The sample generates a tenant ID on first placement. For a migration, pass the
existing `TenantId` to `AssignTenantToCell` so the target uses the same identity.
The API validates it as lowercase letters, digits and hyphens. The routing
mapping is keyed by that ID, so a cell move does not change the tenant's
identity.

## Seed a target cell

1. Create the target cell and wait until it is `available`:

   ```bash
   bash scripts/test_createcell.sh target S 1
   ```

2. Create the same tenant in the target cell. The fifth argument is the existing
   tenant ID:

   ```bash
   bash scripts/test_createtenant.sh <targetCellId> tenant1 tenant@example.com free <tenantId>
   ```

   This creates the target database, role, empty `app.products` table, Cognito
   user and cell-scoped secret. It does not copy data.

3. Copy the tenant's data to the target. For a small tenant, use `pg_dump` and
   `psql` from a host or ECS task that can reach both database endpoints:

   ```bash
   pg_dump --data-only --column-inserts --no-owner --table=app.products \
     "host=<source-endpoint> dbname=<tenantId> user=<tenantId>" > tenant.sql
   psql "host=<target-endpoint> dbname=<tenantId> user=<tenantId>" \
     -v ON_ERROR_STOP=1 -c "TRUNCATE app.products;" -f tenant.sql
   ```

   Passwords come from the source and target secrets. For a large tenant, use
   AWS DMS full load and change data capture, or Aurora snapshot/clone for a
   whole-cell evacuation. Verify row counts and a sample of rows in the target.

4. Freeze writes at the source, then apply the final changes. Writes can be
   fenced by removing the source routing record and stopping the source tenant
   service, or by an application-level read-only flag.

5. Switch routing:

   Use the management API directly for the switch:

   ```bash
   curl -X PUT "$MANAGEMENT_API/DeactivateTenant" -H "Authorization: Bearer $ID_TOKEN" \
     -H 'content-type: application/json' -d '{"TenantId":"<tenantId>"}'
   curl -X PUT "$MANAGEMENT_API/ActivateTenant" -H "Authorization: Bearer $ID_TOKEN" \
     -H 'content-type: application/json' \
     -d '{"CellId":"<targetCellId>","TenantId":"<tenantId>"}'
   ```

   `DeactivateTenant` removes the mapping, and `ActivateTenant` writes the
   target's mapping only after the target cell and tenant are `available`.
   `ActivateTenant` returns `409` if the tenant is still mapped to a different
   cell, so a migration cannot accidentally overwrite live routing.

6. Verify through the router with the tenant's target-cell token. The token's
   `custom:tenantId` and the target cell's user pool must match the new routing
   record.

7. Keep the source data and mapping history for the rollback window. Remove the
   source tenant only after verification, retention and legal-hold checks.

## When the source cell has failed

A failed cell may not be able to export its data. Recovery then depends on
copies made before the failure:

- Restore the cell's Aurora snapshot or a cross-account/cross-Region copy into
  the target cell's database tier.
- For one tenant, restore the snapshot to a temporary cluster, export that
  tenant's database, and load it into the target tenant database. For the whole
  cell, restore the cluster and point the target cell at it.
- Use the recovery point that the copy provides. A snapshot has an older RPO
  than DMS CDC. Test the actual recovery time, including DNS and connection
  pool behavior.
- Fence the old cell before making the target authoritative. If the old cell can
  return, it must not accept writes for the same tenant.

The sample's Aurora cluster uses `RemovalPolicy.DESTROY` and
`deletionProtection: false` so workshop clean-up works. Production cells need
retained, encrypted backups in a separate backup account, deletion protection,
and a tested restore runbook. Without that, cell loss can mean data loss.

## Verified migration run

On 2026-12-15 this workflow was run in a sandbox account with two cells:
`ow25xzp` (source) and `alyjumq` (target), using tenant `z7xnfa16b`.

1. Seeded 25 products through the router in the source cell.
2. Created the same tenant in the target cell by passing `TenantId` to
   `AssignTenantToCell`. The target created its own database, role, user pool
   user and cell-scoped secret.
3. Copied `app.products` with `pg_dump --data-only --column-inserts` from the
   source and loaded it into the target with `psql`. Verified all 25 products
   through the target cell's API.
4. Wrote one more product to the source, repeated the copy, and verified the
   target had all 26. The late write appeared only after the final sync, which
   is the expected RPO behavior for a copy-based migration.
5. Deactivated the source routing record and activated the target cell. After
   KVS propagation, a target-cell token returned all 26 products through the
   router, including the late write.
6. Stopped both source ECS instances and the source Aurora cluster. The target
   returned `200` with all 26 products on repeated requests. After starting the
   source resources again, the source cell also returned its 26 products on a
   direct call.

The test exposed two same-account collisions that had to be fixed before a
tenant could exist in two cells:

- Tenant secrets were named `<tenantId>Credentials`, which is unique per
  account and Region. New cells use `<cellId>-<tenantId>Credentials`, and the
  product service falls back to the legacy name for older cells.
- Tenant stacks exported `EcsService-<tenantId>`, which is also account-wide.
  New tenant stacks export `EcsService-<cellId>-<tenantId>`.

The source token stopped working through the router after the switch because
the routing record now names the target user pool. That is the expected
fencing behavior: a token from the old cell is not accepted for the target.

This was a planned migration with a final copy. It did not test recovery from
a cell that was already destroyed before a copy existed. That case needs the
backup and restore procedure above, and its RPO is the age of the last
available backup.

## Assignment of users and secrets

The router validates the tenant's ID token against the user pool in the routing
record. A migration therefore needs:

- A user in the target cell's Cognito pool with the same `custom:tenantId`.
- The target database role and cell-scoped secret.
- A routing record that names the target cell's API, user pool and app client.

The sample's tenant creation workflow creates those resources. The data copy
and the routing switch are separate steps so an operator can verify each one.
