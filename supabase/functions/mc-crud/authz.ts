// ============================================================================
// mc-crud AUTHORIZATION CORE (pure, Deno-free, unit-testable)
// ----------------------------------------------------------------------------
// WHY THIS FILE EXISTS
//   Phase 2.17 found that mc-crud authorized the CALLER (allow-list + permission)
//   but never authorized the TARGET. `agency.create` took providerCompanyId from
//   the request payload and every update/status/sub-agency/customer action
//   accepted an arbitrary id. An MC-A administrator could therefore write into
//   MC-B's hierarchy.
//
//   This module is the single authorization authority. `index.ts` is a thin
//   adapter: it verifies the app JWT, resolves the caller's Supabase Auth UUID,
//   loads the allow-list row, builds `Scope` via resolveScope(), injects the
//   service-role lookups, and then calls planAction(). No privileged client is
//   used before planAction() succeeds.
//
// RULES (fail closed)
//   1. The provider company id comes ONLY from the allow-list row.
//   2. A payload providerCompanyId is NEVER read.
//   3. req.user.companyId / session claims are NEVER an ownership source.
//   4. Every target (agency, parent agency, customer, customer's agency) must be
//      inside the caller's provider scope, otherwise 403 and NO write.
//   5. A missing/inactive allow-list row, a NULL provider, or an unresolved
//      legacy 'default' provider denies the action.
// ============================================================================

export interface AllowListRow {
  user_id: string;
  provider_company_id?: string | null;
  permissions?: string[] | null;
  is_active?: boolean | null;
}

export interface Scope {
  actorId: string;
  providerCompanyId: string;
  permissions: string[];
}

export interface AgencyRow {
  id: string;
  provider_company_id: string | null;
  agency_code?: string | null;
}

export interface CustomerRow {
  company_id: string;
  agency_id: string;
}

export interface Lookups {
  agency(id: string): Promise<AgencyRow | null>;
  customer(companyId: string): Promise<CustomerRow | null>;
}

export interface Plan {
  rpc: string;
  args: Record<string, unknown>;
}

/** Legacy ownership sentinel. NEVER a valid Mother Company identity. */
const LEGACY_PROVIDER_IDS = new Set(['', 'default', 'DEFAULT', 'Default']);

export function isLegacyProvider(value: unknown): boolean {
  return LEGACY_PROVIDER_IDS.has(String(value ?? '').trim());
}

export class AuthzError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = 'AuthzError';
    this.code = code;
    this.status = status;
  }
}

export const ACTION_PERMISSION: Record<string, string> = {
  'agency.create': 'mother_company.agencies.create',
  'agency.update': 'mother_company.agencies.edit',
  'agency.status': 'mother_company.agencies.status',
  'subagency.create': 'agency_control.subagencies.create',
  'subagency.status': 'agency_control.agencies.manage',
  'customer.create': 'agency_control.customers.manage',
  'customer.reassign': 'agency_control.customers.manage',
  'customer.access': 'agency_control.customers.manage',
};

export const SUPPORTED_ACTIONS = Object.freeze(Object.keys(ACTION_PERMISSION));

/**
 * Build the caller's scope from the AUTHORITATIVE allow-list row.
 * Throws AuthzError (fail closed) when ownership cannot be established.
 */
export function resolveScope(
  row: AllowListRow | null | undefined,
  opts: { allowLegacyDefault?: boolean } = {},
): Scope {
  if (!row || !row.user_id) {
    throw new AuthzError('MC_ACCESS_REQUIRED', 'Mother Company access required.');
  }
  if (row.is_active === false) {
    throw new AuthzError('MC_INACTIVE', 'Mother Company access is disabled.');
  }
  const provider = String(row.provider_company_id ?? '').trim();
  if (!provider) {
    throw new AuthzError('MC_PROVIDER_UNRESOLVED', 'Mother Company ownership is not configured.');
  }
  if (isLegacyProvider(provider) && opts.allowLegacyDefault !== true) {
    throw new AuthzError(
      'LEGACY_PROVIDER_UNRESOLVED',
      'Legacy provider identity cannot grant Mother Company access.',
    );
  }
  const permissions = Array.isArray(row.permissions)
    ? row.permissions.map((p) => String(p)).filter(Boolean)
    : [];
  return { actorId: String(row.user_id), providerCompanyId: provider, permissions };
}

/** Explicit permission code check. '*' is honoured ONLY for platform operators. */
export function assertPermission(scope: Scope, required: string): void {
  if (scope.permissions.includes('*') || scope.permissions.includes(required)) return;
  throw new AuthzError('PERMISSION_DENIED', 'You do not have permission for this action.');
}

/**
 * Ownership gate for a target that belongs to a provider.
 * A NULL/empty target provider is unresolved -> deny (never "match everything").
 */
export function assertProviderOwnership(
  scope: Scope,
  targetProvider: string | null | undefined,
  label = 'resource',
): void {
  const target = String(targetProvider ?? '').trim();
  if (!target) {
    throw new AuthzError('OWNERSHIP_UNRESOLVED', `Ownership of ${label} could not be established.`);
  }
  if (target !== scope.providerCompanyId) {
    throw new AuthzError('CROSS_MC_DENIED', `This ${label} belongs to another Mother Company.`);
  }
}

function requireId(value: unknown, code: string, message: string): string {
  const id = String(value ?? '').trim();
  if (!id) throw new AuthzError(code, message, 400);
  return id;
}

/**
 * Decide the RPC + args for an action, enforcing ownership on EVERY target.
 * `lookups` are service-role reads performed only after this caller's scope is
 * known; they are injected so the logic is unit-testable without Deno.
 */
export async function planAction(
  scope: Scope,
  action: string,
  payload: Record<string, unknown>,
  lookups: Lookups,
): Promise<Plan> {
  const required = ACTION_PERMISSION[action];
  if (!required) {
    throw new AuthzError('UNKNOWN_ACTION', 'Unknown action.', 400);
  }
  assertPermission(scope, required);

  const p = payload || {};

  switch (action) {
    case 'agency.create': {
      // The provider is FORCED from the allow-list. A payload providerCompanyId
      // is never read (Phase 2.17 B3).
      return {
        rpc: 'mc_create_agency',
        args: {
          p_provider_company_id: scope.providerCompanyId,
          p_agency_code: String(p.agencyCode ?? ''),
          p_name: p.name ?? null,
          p_legal_name: p.legalName ?? null,
          p_contact_name: p.contactName ?? null,
          p_contact_email: p.contactEmail ?? null,
          p_contact_phone: p.contactPhone ?? null,
          p_address: p.address ?? null,
          p_city: p.city ?? null,
          p_state: p.state ?? null,
          p_country: p.country ?? 'India',
          p_pincode: p.pincode ?? null,
          p_notes: p.notes ?? null,
          p_created_by: scope.actorId,
          p_provider_company_name: p.providerCompanyName ?? null,
        },
      };
    }

    case 'agency.update':
    case 'agency.status':
    case 'subagency.status': {
      const id = requireId(p.id, 'BAD_REQUEST', 'An agency id is required.');
      const target = await lookups.agency(id);
      if (!target) throw new AuthzError('AGENCY_NOT_FOUND', 'Agency not found.', 404);
      assertProviderOwnership(scope, target.provider_company_id, 'agency');

      if (action === 'agency.update') {
        return {
          rpc: 'mc_update_agency',
          args: {
            p_id: id,
            p_name: p.name ?? null,
            p_legal_name: p.legalName ?? null,
            p_contact_name: p.contactName ?? null,
            p_contact_email: p.contactEmail ?? null,
            p_contact_phone: p.contactPhone ?? null,
            p_address: p.address ?? null,
            p_city: p.city ?? null,
            p_state: p.state ?? null,
            p_country: p.country ?? null,
            p_pincode: p.pincode ?? null,
            p_notes: p.notes ?? null,
            p_actor: scope.actorId,
          },
        };
      }
      return {
        rpc: 'mc_set_agency_status',
        args: {
          p_id: id,
          p_status: String(p.status ?? ''),
          p_reason: p.reason ?? null,
          p_actor: scope.actorId,
        },
      };
    }

    case 'subagency.create': {
      const parentId = requireId(p.parentAgencyId, 'BAD_REQUEST', 'A parent agency id is required.');
      const parent = await lookups.agency(parentId);
      if (!parent) throw new AuthzError('AGENCY_NOT_FOUND', 'Parent agency not found.', 404);
      assertProviderOwnership(scope, parent.provider_company_id, 'parent agency');
      return {
        rpc: 'mc_create_subagency',
        args: { p_parent_id: parentId, p_name: p.name, p_created_by: scope.actorId },
      };
    }

    case 'customer.create': {
      const agencyId = requireId(p.agencyId, 'BAD_REQUEST', 'An agency id is required.');
      const agency = await lookups.agency(agencyId);
      if (!agency) throw new AuthzError('AGENCY_NOT_FOUND', 'Agency not found.', 404);
      assertProviderOwnership(scope, agency.provider_company_id, 'agency');
      return {
        rpc: 'mc_create_customer',
        args: {
          p_name: p.name,
          p_agency_id: agencyId,
          // FORCED from the allow-list, never from the payload.
          p_provider_company_id: scope.providerCompanyId,
          p_assigned_by: scope.actorId,
        },
      };
    }

    case 'customer.reassign': {
      const companyId = requireId(p.companyId, 'BAD_REQUEST', 'A customer company id is required.');
      const newAgencyId = requireId(p.agencyId, 'BAD_REQUEST', 'A target agency id is required.');

      const current = await lookups.customer(companyId);
      if (!current) throw new AuthzError('CUSTOMER_NOT_FOUND', 'Customer not found.', 404);
      const currentAgency = await lookups.agency(current.agency_id);
      if (!currentAgency) throw new AuthzError('AGENCY_NOT_FOUND', 'Customer agency not found.', 404);
      // The customer must already be inside the caller's scope (no stealing).
      assertProviderOwnership(scope, currentAgency.provider_company_id, 'customer');

      const target = await lookups.agency(newAgencyId);
      if (!target) throw new AuthzError('AGENCY_NOT_FOUND', 'Target agency not found.', 404);
      assertProviderOwnership(scope, target.provider_company_id, 'target agency');

      return {
        rpc: 'mc_reassign_customer',
        args: { p_company_id: companyId, p_new_agency_id: newAgencyId, p_assigned_by: scope.actorId },
      };
    }

    case 'customer.access': {
      const companyId = requireId(p.companyId, 'BAD_REQUEST', 'A customer company id is required.');
      const current = await lookups.customer(companyId);
      if (!current) throw new AuthzError('CUSTOMER_NOT_FOUND', 'Customer not found.', 404);
      const agency = await lookups.agency(current.agency_id);
      if (!agency) throw new AuthzError('AGENCY_NOT_FOUND', 'Customer agency not found.', 404);
      assertProviderOwnership(scope, agency.provider_company_id, 'customer');
      return {
        rpc: 'mc_set_customer_access',
        args: { p_company_id: companyId, p_status: String(p.status ?? '') },
      };
    }

    default:
      // Includes any future delete action: unsupported actions fail closed.
      throw new AuthzError('UNKNOWN_ACTION', 'Unknown action.', 400);
  }
}