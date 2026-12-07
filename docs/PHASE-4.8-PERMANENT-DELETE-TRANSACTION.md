# PHASE 4.8 — Permanent-Delete Transaction & Rollback Design

**File:** `supabase/migrations/115_mc_agency_permanent_delete.sql` (Part B table)
**Applies to:** Cloud/Supabase only. Local SQLite mirror is untouched by this design.
**Status:** Design only — no deployment, no production SQL.

## 1. Goals

- One logical, all-or-nothing permanent deletion of an agency.
- The durable deletion-audit record survives the agency's deletion (history
  tables are ON DELETE CASCADE from agencies and are intentionally destroyed;
  they are NOT the permanent record).
- No partial success across multiple transactions unless recovery is explicitly
  designed and tested (it is not here — single transaction only).
- Service-role credentials never reach Electron/Desktop.

## 2. Required logical order (single server-side transaction)

The workflow runs server-side (Node, trusted host, service_role). The desktop
Electron app only requests deletion; it never holds service-role credentials
and never executes any step below.

```
1. Authenticate and authorize the active owning Mother Company admin.
   - Verify the session JWT; resolve the caller's Supabase Auth UUID
     server-side (never trust client-supplied actor id).
   - requireMotherCompany(P.AGENCIES_EDIT) + live permission revalidation
     against the authoritative store (local SQLite user_roles/role_permissions
     or the deployed MC admin allow-list), is_active == true.
   - Confirm caller's provider (current_mc_provider_company_id() equivalent)
     and that it matches the agency's provider_company_id.

2. Verify archived status and all deletion preconditions.
   - agencies.archived_at IS NOT NULL (agency was archived first — migration 114).
   - agency belongs to the caller's provider company.
   - RESTRICT targets clear: no rows in agency_parent_relationships and
     customer_tenant_agencies still reference the agency. If any exist,
     FAIL with a preconditions error — do NOT sever silently; severance is
     step 5 and must be an explicit, authorized action.

3. Capture an immutable agency snapshot.
   - SERVER-side read of the agency row plus its key related rows
     (administrators, status history count, customer assignments) into a
     JSONB snapshot. Read happens inside the same transaction.
   - The snapshot is the source of identity/provider context for the audit
     row because the agency row will cease to exist after step 6.

4. Insert the durable deletion audit event into the non-cascading destination.
   - INSERT INTO public.provider_agency_deletions (...)
     via record_provider_agency_deletion() (migration 115, SECURITY DEFINER,
     EXECUTE to service_role only) or a service_role client insert.
   - Fields: provider_company_id (server-derived), agency_id (loose ref, NO
     FK), agency_code, agency_name, deleted_by (server-derived auth UUID,
     NEVER client-supplied), deleted_at, snapshot (JSONB), correlation_id,
     deletion_reason.
   - NOT inserted into agency_audit_entries as the only permanent record:
     agency_audit_entries is ON DELETE CASCADE from agencies and would be
     destroyed with the agency. It may receive a supplementary audit row, but
     provider_agency_deletions is the durable record.

5. Sever permitted relationships through the authorized server-side workflow.
   - Delete agency_parent_relationships rows referencing the agency (parent or
     child side) and customer_tenant_agencies rows referencing it.
   - Runs under service_role (bypasses RLS); not exposed to the desktop.
   - This is what makes the RESTRICT FKs allow the agency delete in step 6.

6. Delete the agency.
   - DELETE FROM public.agencies WHERE id = <agency id>.
   - CASCADE destroys agency_administrators, agency_status_history,
     agency_audit_entries (intentional — permanent purge definition).
   - RESTRICT FKs already cleared in step 5.
   - Client path: policy-mediated via 115's agencies_mc_admin_delete
     (AS RESTRICTIVE: archived + own provider + no relationships). Server
     path: service_role bypasses RLS.

7. Verify the agency no longer exists.
   - SELECT count(*) FROM agencies WHERE id = <id> inside the transaction ->
     must be 0. If not 0, raise exception -> rollback.

8. Commit.

9. Verify the durable audit event exists after commit.
   - SELECT 1 FROM provider_agency_deletions WHERE correlation_id = <cid> ->
     must be 1 row. Because provider_agency_deletions has no FK to agencies,
     it survives commit even though the agency is gone.
   - If missing -> alert (this indicates a between-commit-and-verify anomaly;
     investigate before any further deletion of that provider's agencies).
```

## 3. Failure / rollback behavior

- If ANY step 1–7 fails, the transaction rolls back: no agency deletion, no
  severance, no audit row. The caller sees a clear error and no state change.
- Step 9 is a post-commit verification; failure there does not roll back
  (commit already happened) but triggers an investigation alert. The audit
  row, if inserted in step 4, is durable.
- No multi-transaction partial-success workflow: severing in one transaction
  and deleting in another is explicitly avoided unless its recovery guarantees
  are designed and tested (they are not in this phase).

## 4. Authorization boundaries

| Actor | Can | How |
|---|---|---|
| Desktop/Electron client | Request deletion only | HTTP route; no service-role key; no direct table access |
| Node server (service_role) | Steps 2–7 | Bypasses RLS; enforces preconditions in code |
| record_provider_agency_deletion() | Step 4 insert | SECURITY DEFINER, EXECUTE to service_role only |
| authenticated (client) | Read own provider's audit rows | RLS SELECT policy provider_company_id = current_mc_provider_company_id() |
| authenticated (client) | Insert/update/delete audit rows | NO INSERT policy; AS RESTRICTIVE UPDATE/DELETE deny |
| anon | Nothing | No policies for anon |

## 5. Why provider_agency_deletions and not agency_audit_entries

- agency_audit_entries.agency_id FK is ON DELETE CASCADE -> the row dies with
  the agency. It cannot be the only permanent-deletion record.
- provider_agency_deletions.agency_id has NO FK -> survives deletion; preserves
  provider_company_id (identity + provider context) and the snapshot.

## 6. Rollback design

Rollback is automatic (single transaction). Any exception in steps 1–7 aborts
everything. There is no manual rollback script because nothing is partially
applied. The only irreversible action is the commit itself; step 9's post-commit
check is an alerting gate, not a rollback point.

## 7. Out of scope for this phase

- Node route implementation (`server/routes/motherCompany.js` DELETE permanent path).
- `record_provider_agency_deletion()` caller in Node code (function exists in
  migration 115; wiring is a later phase requiring owner approval).
- Live deployment (migration 115 is deferred per Part F).
