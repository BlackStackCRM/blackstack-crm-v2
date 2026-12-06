// ============================================================================
// MC HIERARCHY RESOLUTION (pure, Deno-free, unit-testable)
// ----------------------------------------------------------------------------
// Mirrors migration 108 semantics so the application layer can be verified
// independently of Postgres RLS:
//   * tenant seed  = current_agency_id() (profiles.agency_id) + descendants
//   * MC seed      = agencies whose provider_company_id = caller's MC provider
//   * legacy 'default'/NULL/'' provider => NO MC scope (fail closed)
//   * companies    = agencies.company_id + customer_tenant_agencies.company_id
// ============================================================================

import { isLegacyProvider } from './authz.ts';

export interface AgencyRow {
  id: string;
  provider_company_id: string | null;
  company_id?: string | null;
  agency_code?: string | null;
  name?: string | null;
  status?: string | null;
  is_active?: number | boolean | null;
}

export interface ParentRow {
  child_agency_id: string;
  parent_agency_id: string;
}

export interface CustomerRow {
  company_id: string;
  agency_id: string;
  provider_company_id?: string | null;
}

export interface AllowRow {
  user_id: string;
  provider_company_id?: string | null;
  is_active?: boolean | null;
}

export interface HierarchyInput {
  agencies: AgencyRow[];
  parents?: ParentRow[];
  customers?: CustomerRow[];
  currentAgencyId?: string | null;
  allow?: AllowRow | null;
  allowLegacyDefault?: boolean;
}

export interface HierarchyResult {
  providerCompanyId: string | null;
  visibleAgencyIds: Set<string>;
  agencies: AgencyRow[];
  subAgencies: AgencyRow[];
  customers: CustomerRow[];
  counts: { agencies: number; subAgencies: number; customers: number };
}

/** Resolve the caller's authoritative MC provider (NULL => no MC scope). */
export function resolveCurrentMcProvider(
  allow: AllowRow | null | undefined,
  opts: { allowLegacyDefault?: boolean } = {},
): string | null {
  if (!allow || !allow.user_id || allow.is_active === false) return null;
  const provider = String(allow.provider_company_id ?? '').trim();
  if (!provider) return null;
  if (isLegacyProvider(provider) && opts.allowLegacyDefault !== true) return null;
  return provider;
}

/** Tenant + MC seeds, then transitive descendants. */
export function visibleAgencyIds(input: HierarchyInput): Set<string> {
  const mcProvider = resolveCurrentMcProvider(input.allow, {
    allowLegacyDefault: input.allowLegacyDefault,
  });
  const seeds = new Set<string>();
  if (input.currentAgencyId) seeds.add(String(input.currentAgencyId));
  if (mcProvider) {
    for (const a of input.agencies) {
      if (String(a.provider_company_id ?? '').trim() === mcProvider) seeds.add(a.id);
    }
  }

  const childrenByParent = new Map<string, string[]>();
  for (const r of input.parents || []) {
    const list = childrenByParent.get(String(r.parent_agency_id)) || [];
    list.push(String(r.child_agency_id));
    childrenByParent.set(String(r.parent_agency_id), list);
  }

  const out = new Set<string>();
  const stack = [...seeds];
  while (stack.length) {
    const id = stack.pop() as string;
    if (!id || out.has(id)) continue;
    out.add(id);
    for (const child of childrenByParent.get(id) || []) {
      if (!out.has(child)) stack.push(child);
    }
  }
  return out;
}

/** Companies visible through the agency mapping, customer assignments, and (109) the caller's own provider company. */
export function visibleCompanyIds(
  input: HierarchyInput,
  agencyIds: Set<string> = visibleAgencyIds(input),
): Set<string> {
  const out = new Set<string>();
  for (const a of input.agencies) {
    if (agencyIds.has(a.id) && a.company_id) out.add(String(a.company_id));
  }
  for (const c of input.customers || []) {
    if (agencyIds.has(String(c.agency_id))) out.add(String(c.company_id));
  }
  // Migration 109 parity: the caller's own provider company is visible even when
  // it has zero agencies. The provider comes from the server-side allow-list only
  // (never from a client payload); NULL/inactive/legacy 'default' add nothing.
  const provider = resolveCurrentMcProvider(input.allow, {
    allowLegacyDefault: input.allowLegacyDefault,
  });
  if (provider) {
    const p = String(provider).trim();
    if (p && p.toLowerCase() !== 'default') out.add(p);
  }
  return out;
}

export function buildHierarchy(
  input: HierarchyInput,
  opts: { limit?: number; offset?: number } = {},
): HierarchyResult {
  const agencyIds = visibleAgencyIds(input);
  const agencies = input.agencies.filter((a) => agencyIds.has(a.id));
  const subIds = new Set((input.parents || []).map((r) => String(r.child_agency_id)));
  const subAgencies = agencies.filter((a) => subIds.has(a.id));
  const customers = (input.customers || []).filter((c) => agencyIds.has(String(c.agency_id)));

  const paginate = <T>(rows: T[]) => {
    const offset = Math.max(0, Number(opts.offset) || 0);
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 200));
    return rows.slice(offset, offset + limit);
  };

  const pAgencies = paginate(agencies);
  const pSubs = paginate(subAgencies);
  const pCustomers = paginate(customers);

  return {
    providerCompanyId: resolveCurrentMcProvider(input.allow, {
      allowLegacyDefault: input.allowLegacyDefault,
    }),
    visibleAgencyIds: agencyIds,
    agencies: pAgencies,
    subAgencies: pSubs,
    customers: pCustomers,
    counts: { agencies: agencies.length, subAgencies: subAgencies.length, customers: customers.length },
  };
}

/** Application-level ownership check (mirrors mc-crud planAction). */
export function canAccessAgency(
  providerCompanyId: string | null,
  agency: AgencyRow | null | undefined,
): boolean {
  if (!providerCompanyId || !agency) return false;
  const target = String(agency.provider_company_id ?? '').trim();
  if (!target || isLegacyProvider(target)) return false;
  return target === providerCompanyId;
}