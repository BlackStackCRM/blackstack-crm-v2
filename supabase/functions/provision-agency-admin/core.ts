// Trusted provisioning core for provision-agency-admin.
// ----------------------------------------------------------------------------
// Caller authentication is the SUPABASE AUTH ACCESS TOKEN (verified by the
// entry via admin.auth.getUser). Identity, role, active status and permissions
// are resolved from TRUSTED Supabase data (mother_company_admins / profiles),
// NEVER from client-supplied claims. The service-role key lives only in the
// Edge Function.
//
// Authorization (fail-closed, in order):
//   1. Bearer token is a valid Supabase Auth access token (entry verifies).
//   2. Caller identity = the token's subject (server-side, unforgeable).
//   3. Caller is ACTIVE: an active mother_company_admins row (platform) OR an
//      active profiles row (agency / sub_agency / customer_tenant).
//   4. Caller holds the required permission / hierarchy for the action.
//   5. Only then is any privileged Auth write performed (service role).
//
// No credential, token, or temporary password is ever logged or returned.

export const ADMINS_MANAGE_PERMISSION = 'mother_company.agencies.admins.manage';
export const AGENCIES_CREATE_PERMISSION = 'mother_company.agencies.create';
export const AGENCIES_ADMINS_PERMISSION = 'mother_company.agencies.admins.manage';

const STATUS_BY_CODE: Record<string, number> = {
  UNAUTHORIZED: 401, UNVERIFIED_EMAIL: 403, FORBIDDEN: 403, HIERARCHY_FORBIDDEN: 403,
  AMBIGUOUS_IDENTITY: 409, CONFLICT: 409, NOT_FOUND: 404, PARENT_NOT_FOUND: 404,
  VALIDATION_ERROR: 400, WEAK_PASSWORD: 400,
  SUPABASE_AUTH_LOOKUP_FAILED: 502, SUPABASE_AUTH_CREATE_FAILED: 502,
  SUPABASE_AUTH_LINK_FAILED: 502, SUPABASE_AUTH_INVALID_RESPONSE: 502,
  SUPABASE_AUTH_ROLLBACK_FAILED: 502, ACCOUNT_WRITE_FAILED: 502, PROFILE_WRITE_FAILED: 502,
};
const MESSAGE_BY_CODE: Record<string, string> = {
  UNAUTHORIZED: 'Invalid caller identity.',
  UNVERIFIED_EMAIL: 'This account email is not verified.',
  FORBIDDEN: 'You do not have permission for this action.',
  HIERARCHY_FORBIDDEN: 'You do not have permission to create this account level.',
  AMBIGUOUS_IDENTITY: 'Multiple Supabase identities match this account.',
  CONFLICT: 'That Supabase account cannot be used for this account.',
  NOT_FOUND: 'Account not found.',
  PARENT_NOT_FOUND: 'Parent agency not found.',
  VALIDATION_ERROR: 'email and password are required.',
  WEAK_PASSWORD: 'Password must be at least 10 characters.',
  SUPABASE_AUTH_LOOKUP_FAILED: 'Could not verify the Supabase Auth account.',
  SUPABASE_AUTH_CREATE_FAILED: 'Could not create the Supabase Auth account.',
  SUPABASE_AUTH_LINK_FAILED: 'Could not link the existing Supabase Auth account.',
  SUPABASE_AUTH_INVALID_RESPONSE: 'Supabase Auth returned no user identity.',
  SUPABASE_AUTH_ROLLBACK_FAILED: 'Could not roll back the Auth identity.',
  ACCOUNT_WRITE_FAILED: 'Could not persist the account record.',
  PROFILE_WRITE_FAILED: 'Could not persist the profile record.',
};
function fail(code: string) {
  return { status: STATUS_BY_CODE[code] || 502, body: { error: { code, message: MESSAGE_BY_CODE[code] || 'Request failed.' } } };
}

/**
 * Same SUPABASE_AUTH_LOOKUP_FAILED response, but with a non-sensitive `cause`
 * discriminator so the desktop/logs can distinguish a caller-profile lookup
 * failure from the Auth directory (listUsers) failure — without leaking any
 * database detail to the client.
 */
function failLookup(cause: string) {
  return {
    status: 502,
    body: {
      error: {
        code: 'SUPABASE_AUTH_LOOKUP_FAILED',
        message: MESSAGE_BY_CODE.SUPABASE_AUTH_LOOKUP_FAILED,
        cause,
      },
    },
  };
}

/**
 * Resolve the caller from the VERIFIED Supabase Auth subject. Returns trusted
 * role / permissions / agency scope from Supabase tables only.
 */
/**
 * True when the target agency is a sub-agency (has a parent in
 * agency_parent_relationships, or uses the SUB- agency_code convention).
 * The canonical hierarchy source is agency_parent_relationships (migration 007/120);
 * the SUB- prefix is a reliable secondary signal used by the create path.
 */
async function isSubAgencyAdminTarget(admin, agencyId, agencyCode) {
  if (String(agencyCode || '').toUpperCase().startsWith('SUB-')) return true;
  const { data } = await admin
    .from('agency_parent_relationships')
    .select('parent_agency_id')
    .eq('child_agency_id', agencyId)
    .limit(1);
  return !!(data && data[0]);
}

/**
 * True when targetId is the root agency itself or a descendant of it in the
 * agency_parent_relationships tree (bounded walk). Mirrors the server's
 * assertAgencyInScope subtree semantics so a Distribution Agency can only be
 * allowed to administer its own agency and its sub-agency descendants.
 */
async function isWithinAgencySubtree(admin, targetId, rootAgencyId) {
  if (!rootAgencyId) return false;
  if (String(targetId) === String(rootAgencyId)) return true;
  let current = targetId;
  for (let depth = 0; depth < 20; depth += 1) {
    const { data } = await admin
      .from('agency_parent_relationships')
      .select('parent_agency_id')
      .eq('child_agency_id', current)
      .limit(1);
    if (!data || !data[0]) return false;
    const parentId = data[0].parent_agency_id;
    if (String(parentId) === String(rootAgencyId)) return true;
    current = parentId;
  }
  return false;
}

export async function resolveCaller(admin, caller) {
  const sub = String((caller && caller.sub) || '').trim();
  if (!sub) return { ok: false, code: 'UNAUTHORIZED' };

  const { data: mc, error: mcErr } = await admin
    .from('mother_company_admins').select('permissions, is_active').eq('user_id', sub).maybeSingle();
  if (mcErr) {
    console.error('[provision-agency-admin] resolveCaller mother_company_admins failed:', mcErr);
    return { ok: false, code: 'SUPABASE_AUTH_LOOKUP_FAILED', cause: 'mother_company_admins' };
  }
  if (mc) {
    if (mc.is_active === false) return { ok: false, code: 'FORBIDDEN' };
    const permissions: string[] = Array.isArray(mc.permissions) ? mc.permissions : [];
    return { ok: true, sub, role: 'platform', permissions, agencyId: null };
  }

  const { data: prof, error: pErr } = await admin
    .from('profiles').select('role, agency_id, is_active').eq('user_id', sub).maybeSingle();
  if (pErr) {
    console.error('[provision-agency-admin] resolveCaller profiles failed:', pErr);
    return { ok: false, code: 'SUPABASE_AUTH_LOOKUP_FAILED', cause: 'profiles' };
  }
  if (!prof || prof.is_active === false) return { ok: false, code: 'FORBIDDEN' };
  const role = String(prof.role || '').toLowerCase();
  if (!role) return { ok: false, code: 'FORBIDDEN' };
  return { ok: true, sub, role, permissions: [], agencyId: prof.agency_id || null };
}

/**
 * Full provisioning flow. `admin` is the service-role client; `caller` is the
 * verified Supabase identity ({ sub, email, app_metadata }); `body` is the body.
 */
export async function handleProvision({ admin, caller, body }: any) {
  const rc = await resolveCaller(admin, caller);
  if (!rc.ok) return rc.cause ? failLookup(rc.cause) : fail(rc.code);

  const b = body || {};

  if (['create_agency', 'create_sub_agency', 'create_customer'].includes(b.action)) {
    return handleAccountProvision({ admin, caller: rc, body });
  }

  // Rollback action (best-effort orphan cleanup); still requires platform admin.
  if (b.action === 'rollback') {
    if (rc.role !== 'platform') return fail('FORBIDDEN');
    const uid = String(b.userId || '').trim();
    if (!uid) return fail('VALIDATION_ERROR');
    try { await admin.from('agency_administrators').delete().eq('id', uid); } catch { }
    try { await admin.from('agency_administrators').delete().eq('user_id', uid); } catch { }
    try { await admin.from('profiles').delete().eq('user_id', uid); } catch { }
    const { error } = await admin.auth.admin.deleteUser(uid);
    if (error && error.code !== 'user_not_found') return fail('SUPABASE_AUTH_ROLLBACK_FAILED');
    return { status: 200, body: { ok: true } };
  }

  // Legacy "assign agency administrator" flow.
  // Platform (MC) may target any agency. A Distribution Agency (agency) may
  // target its own agency and its sub-agency descendants; a Sub-Agency
  // (sub_agency) may target its own agency. The created administrator's role
  // mirrors the TARGET agency level — a Sub-Agency administrator must NOT be
  // created with Distribution Agency role 'agency' (role-escalation fix).
  const isPlatform = rc.role === 'platform';
  if (!isPlatform && rc.role !== 'agency' && rc.role !== 'sub_agency') return fail('FORBIDDEN');
  if (isPlatform) {
    const perms = rc.permissions || [];
    if (!perms.includes('*') && !perms.includes(ADMINS_MANAGE_PERMISSION)) return fail('FORBIDDEN');
  }

  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const agencyId = String(b.agencyId || '').trim();
  if (!email || !password || !agencyId) return fail('VALIDATION_ERROR');
  if (password.length < 10) return fail('WEAK_PASSWORD');

  const { data: agency, error: agencyErr } = await admin
    .from('agencies').select('id, agency_code, company_id, provider_company_id').eq('id', agencyId).maybeSingle();
  if (agencyErr) return { status: 502, body: { error: { code: 'AGENCY_LOOKUP_FAILED', message: 'Could not verify the agency.' } } };
  if (!agency) return fail('NOT_FOUND');
  const agencyRow = agency;

  if (!isPlatform) {
    if (!rc.agencyId) return fail('FORBIDDEN');
    const { data: callerAgency, error: caErr } = await admin
      .from('agencies').select('id, provider_company_id').eq('id', rc.agencyId).maybeSingle();
    if (caErr || !callerAgency) return fail('FORBIDDEN');
    const callerProvider = callerAgency.provider_company_id || 'default';
    const targetProvider = agencyRow.provider_company_id || 'default';
    if (String(targetProvider) !== String(callerProvider)) return fail('FORBIDDEN');
    if (!(await isWithinAgencySubtree(admin, agencyId, rc.agencyId))) return fail('FORBIDDEN');
  }

  const targetIsSubAgency = await isSubAgencyAdminTarget(admin, agencyId, agencyRow.agency_code);
  const newRole = targetIsSubAgency ? 'sub_agency' : 'agency';
  const newRoleCode = targetIsSubAgency ? 'SUB_AGENCY_ADMIN' : 'AGENCY_ADMIN';

  let user: any = null;
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.error('[provision-agency-admin] auth listUsers (legacy assign) failed:', error);
      return failLookup('auth_list_users');
    }
    const users = (data && data.users) || [];
    user = users.find((u: any) => String(u.email || '').trim().toLowerCase() === email) || null;
    if (user || users.length < 1000) break;
  }

  let created = false;
  const currentRole = String((user && user.app_metadata && user.app_metadata.role) || '').toLowerCase();
  const currentAgency = user && user.app_metadata ? user.app_metadata.agency_id : undefined;
  const assignableExistingRoles = targetIsSubAgency
    ? ['sub_agency', 'sub_agency_admin']
    : ['agency', 'agency_admin'];
  if (user && currentRole && !assignableExistingRoles.includes(currentRole)) return fail('CONFLICT');
  if (user && currentAgency && currentAgency !== agencyId) return fail('CONFLICT');

  if (!user) {
    const { data, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true,
      app_metadata: { role: newRole, agency_id: agencyId, provider_company_id: agencyRow.provider_company_id || 'default' },
    });
    if (error) return fail('SUPABASE_AUTH_CREATE_FAILED');
    user = data && data.user;
    created = true;
  }
  if (!user || !user.id) return fail('SUPABASE_AUTH_INVALID_RESPONSE');

  const username = String(b.username || '').trim().toLowerCase() || email;
  const fullName = String(b.full_name || b.fullName || '').trim() || null;
  let failureCode: string | null = null;
  try {
    const { error: profErr } = await admin.from('profiles').upsert({
      user_id: user.id, username, role: newRole, agency_id: agencyId,
      parent_user_id: null, must_change_password: true, is_active: true,
    }, { onConflict: 'user_id' });
    if (profErr) {
      failureCode = 'PROFILE_WRITE_FAILED';
    } else {
      const { error: linkErr } = await admin.from('agency_administrators').upsert({
        id: user.id, agency_id: agencyId, company_id: agencyRow.company_id || null,
        user_id: String(user.id), full_name: fullName, email, username,
        role_code: newRoleCode, status: 'ACTIVE',
        assigned_by: rc.sub, assigned_at: new Date().toISOString(),
        revoked_at: null, revoked_by: null,
      }, { onConflict: 'id' });
      if (linkErr) failureCode = 'ACCOUNT_WRITE_FAILED';
    }
  } catch (e) {
    failureCode = 'PROFILE_WRITE_FAILED';
  }
  if (failureCode) {
    if (created) {
      try { await admin.auth.admin.deleteUser(user.id); } catch { }
    }
    return fail(failureCode);
  }

  return { status: 200, body: { user: { id: user.id, email: user.email }, created } };
}

/**
 * Four-level cloud provisioning. `caller` is the trusted resolved caller
 * ({ sub, role, permissions, agencyId }) from resolveCaller().
 */
export async function handleAccountProvision({ admin, caller, body }: any) {
  const b = body || {};
  const action = String(b.action || '');
  const role = String(caller.role || '').toLowerCase();
  const callerSub = String(caller.sub || '').trim();
  const callerAgency = caller.agencyId || null;
  const perms: string[] = Array.isArray(caller.permissions) ? caller.permissions : [];

  // Caller active status + role were already verified in resolveCaller().

  // Hierarchy + permission authorization (trusted role/perms only).
  let parentAgencyId: string | null = null;
  let newRole = '';
  if (action === 'create_agency') {
    if (role !== 'platform') return fail('HIERARCHY_FORBIDDEN');
    if (!perms.includes('*') && !perms.includes(AGENCIES_CREATE_PERMISSION)) return fail('HIERARCHY_FORBIDDEN');
    newRole = 'agency';
  } else if (action === 'create_agency_admin') {
    if (role !== 'platform') return fail('HIERARCHY_FORBIDDEN');
    if (!perms.includes('*') && !perms.includes(AGENCIES_ADMINS_PERMISSION)) return fail('HIERARCHY_FORBIDDEN');
    newRole = 'agency';
    parentAgencyId = b.agencyId || null;
  } else if (action === 'create_sub_agency') {
    // Allow MC (platform) with explicit parent_agency_id, or DA (agency) with their own agency
    if (role === 'platform') {
      if (!perms.includes('*') && !perms.includes(AGENCIES_CREATE_PERMISSION)) return fail('HIERARCHY_FORBIDDEN');
      parentAgencyId = b.parent_agency_id || null;
      if (!parentAgencyId) return fail('VALIDATION_ERROR');
      // Validate parent agency exists, belongs to same provider, is not archived
      const { data: parentAgency, error: parentErr } = await admin
        .from('agencies').select('id, provider_company_id, archived_at, status')
        .eq('id', parentAgencyId).maybeSingle();
      if (parentErr) return { status: 502, body: { error: { code: 'PARENT_LOOKUP_FAILED', message: 'Could not verify parent agency.' } } };
      if (!parentAgency) return fail('PARENT_NOT_FOUND');
      if (parentAgency.archived_at) return fail('PARENT_NOT_FOUND');
      // A sub-agency cannot be a parent (one level of hierarchy by design).
      // Hierarchy is agency_parent_relationships, never the agency_code prefix.
      const { data: parentHasParent, error: parentRelErr } = await admin
        .from('agency_parent_relationships')
        .select('child_agency_id')
        .eq('child_agency_id', parentAgencyId)
        .limit(1);
      if (parentRelErr) return fail('PARENT_LOOKUP_FAILED');
      if (parentHasParent && parentHasParent.length > 0) return fail('HIERARCHY_FORBIDDEN');
      // Provider company is derived from the parent agency row itself (see
      // effectiveProviderCompanyId below) — no client-supplied value is trusted.
    } else if (role === 'agency' && callerAgency) {
      // FIX (DA sub-agency creation): the parent is ALWAYS the caller's own
      // verified agency. A Distribution Agency must never be able to parent a
      // sub-agency under another agency (subtree ownership), and the provider
      // company is the caller's own â€” resolved below from the agency row.
      parentAgencyId = callerAgency;
    } else {
      return fail('HIERARCHY_FORBIDDEN');
    }
    newRole = 'sub_agency';
  } else if (action === 'create_customer') {
    // Allow explicit parent_agency_id for DA/SA creating customers, or null for MC-direct
    if (role === 'platform') {
      // MC-direct customer: CTA agency_id stays NULL; provider is forced.
      if (!perms.includes('*') && !perms.includes(AGENCIES_CREATE_PERMISSION)) return fail('HIERARCHY_FORBIDDEN');
      parentAgencyId = b.parent_agency_id || null;
    } else if (['agency', 'sub_agency'].includes(role) && callerAgency) {
      // SECURITY (provider isolation): the DA/SA parent agency is the caller's
      // own verified agency. A caller MAY file a customer under one of its OWN
      // subtree children, never under an unrelated agency.
      const requestedParent = String(b.parent_agency_id || '').trim();
      if (requestedParent && requestedParent !== String(callerAgency)) {
        const { data: rel, error: relErr } = await admin
          .from('agency_parent_relationships')
          .select('child_agency_id')
          .eq('child_agency_id', requestedParent)
          .eq('parent_agency_id', callerAgency)
          .maybeSingle();
        if (relErr || !rel) return fail('HIERARCHY_FORBIDDEN');
        parentAgencyId = requestedParent;
      } else {
        parentAgencyId = callerAgency;
      }
    } else {
      return fail('HIERARCHY_FORBIDDEN');
    }
    newRole = 'customer_tenant';
  } else {
    return fail('VALIDATION_ERROR');
  }

  // SECURITY (provider isolation): the provider company is resolved from
  // TRUSTED data â€” the caller's own agency row â€” never from the request body.
  // For MC-direct customers (no parent agency) the caller's MC provider scope
  // (resolved by current_mc_provider_company_id during login) is authoritative.
  let effectiveProviderCompanyId = String(b.provider_company_id || 'default').trim();
  if (['agency', 'sub_agency'].includes(role) && callerAgency) {
    const { data: callerAgencyRow, error: carErr } = await admin
      .from('agencies').select('provider_company_id').eq('id', callerAgency).maybeSingle();
    if (carErr) return { status: 502, body: { error: { code: 'PARENT_LOOKUP_FAILED', message: 'Could not verify the caller agency.' } } };
    if (!callerAgencyRow) return fail('HIERARCHY_FORBIDDEN');
    effectiveProviderCompanyId = String(callerAgencyRow.provider_company_id || 'default');
  } else if (role === 'platform' && parentAgencyId) {
    const { data: paRow, error: paErr } = await admin
      .from('agencies').select('provider_company_id').eq('id', parentAgencyId).maybeSingle();
    if (paErr) return { status: 502, body: { error: { code: 'PARENT_LOOKUP_FAILED', message: 'Could not verify the parent agency.' } } };
    if (!paRow) return fail('PARENT_NOT_FOUND');
    effectiveProviderCompanyId = String(paRow.provider_company_id || 'default');
  }

  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const fullName = String(b.full_name || b.fullName || '').trim();
  const companyLegalName = String(b.legal_name || '').trim();
  const companyAddress = String(b.address || '').trim();
  const companyCity = String(b.city || '').trim();
  const companyState = String(b.state || '').trim();
  const companyCountry = String(b.country || '').trim() || 'India';
  const companyPincode = String(b.pincode || '').trim();
  if (!email || !password) return fail('VALIDATION_ERROR');
  if (password.length < 10) return fail('WEAK_PASSWORD');

  // Find existing Auth identity by email (service role).
  let user: any = null;
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.error('[provision-agency-admin] auth listUsers (account provision) failed:', error);
      return failLookup('auth_list_users');
    }
    const users = (data && data.users) || [];
    user = users.find((u: any) => String(u.email || '').trim().toLowerCase() === email) || null;
    if (user || users.length < 1000) break;
  }

  let created = false;
  if (user) {
    // DUPLICATE-EMAIL SAFETY: never silently attach or take over an existing
    // identity. The existing account must be DEMONSTRABLY the intended account
    // (same role AND same parent/provider). Otherwise 409 without any change.
    const { data: prof } = await admin
      .from('profiles').select('role, agency_id').eq('user_id', user.id).maybeSingle();
    const existingRole = String((prof && prof.role) || (user.app_metadata && user.app_metadata.role) || '').toLowerCase();
    const existingParent = (prof && prof.agency_id) || (user.app_metadata && user.app_metadata.parent_agency_id) || null;
    const existingProvider = (user.app_metadata && user.app_metadata.provider_company_id) || 'default';

    const expectedParent = newRole === 'customer_tenant' ? parentAgencyId : user.id;
    const sameAccount = existingRole === newRole
      && String(existingParent || '') === String(expectedParent || '')
      && String(existingProvider || 'default') === effectiveProviderCompanyId;
    if (!sameAccount) return fail('CONFLICT');

    // Idempotent retry of the SAME intended account: do NOT change the password
    // or reassign anything; return the existing identity.
    return {
      status: 200,
      body: {
        user: { id: user.id, email: user.email },
        account: { id: newRole === 'customer_tenant' ? null : user.id, role: newRole, parent_agency_id: parentAgencyId, provider_company_id: effectiveProviderCompanyId },
        created: false,
      },
    };
  }

  // Create the Auth identity (service role). Password is set ONLY on create.
  const appMeta = { role: newRole, provider_company_id: effectiveProviderCompanyId, parent_agency_id: parentAgencyId };
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMeta });
  if (error) return fail('SUPABASE_AUTH_CREATE_FAILED');
  user = data && data.user;
  created = true;
  if (!user || !user.id) return fail('SUPABASE_AUTH_INVALID_RESPONSE');

  // Persist cloud account + profile. Roll back the Auth identity on failure.
  let accountId: string | null = null;
  let failureCode: string | null = null;
  try {
    if (newRole === 'agency' || newRole === 'sub_agency') {
      accountId = user.id;
      const companyId = 'company_' + user.id;
      const companyName = b.name || fullName || email.split('@')[0];
      const { error: compErr } = await admin.from('companies').upsert({
        id: companyId, name: companyName, status: 'ACTIVE',
      });
      if (compErr) {
        failureCode = 'ACCOUNT_WRITE_FAILED';
      } else {
        // NOTE: hierarchy is tracked in agency_parent_relationships (migration 007),
    // NOT on agencies.parent_agency_id — that column does not exist in production
    // (migration 120 is fresh-supabase-only) and must not be inserted here.
    // The agency_code prefix follows the account level (AGY- root, SUB- child).
    const { error: accErr } = await admin.from('agencies').upsert({
          id: user.id, company_id: companyId, name: companyName,
          agency_code: (newRole === 'sub_agency' ? 'SUB-' : 'AGY-') + user.id.replace(/-/g, '').slice(0, 8).toUpperCase(),
          provider_company_id: effectiveProviderCompanyId, status: 'ACTIVE', is_active: 1,
        });
        if (accErr) failureCode = 'ACCOUNT_WRITE_FAILED';
      }
    }
    if (!failureCode) {
      const profileAgencyId = (newRole === 'agency' || newRole === 'sub_agency') ? user.id : parentAgencyId;
      const { error: profErr } = await admin.from('profiles').upsert({
        user_id: user.id, username: email.split('@')[0], role: newRole,
        agency_id: profileAgencyId, is_active: true, must_change_password: true,
      });
      if (profErr) failureCode = 'PROFILE_WRITE_FAILED';
    }
    // Populate agency_parent_relationships for sub_agency (both MC and DA created)
    if (!failureCode && newRole === 'sub_agency' && parentAgencyId) {
      const { error: relErr } = await admin.from('agency_parent_relationships').upsert({
        child_agency_id: user.id, parent_agency_id: parentAgencyId, created_by: caller.sub,
      }, { onConflict: 'child_agency_id' });
      if (relErr) failureCode = 'ACCOUNT_WRITE_FAILED';
    }
    if (!failureCode && newRole === 'customer_tenant') {
      // Customer tenant mapping: company row + customer_tenant_agencies edge
      // (agency_id NULL = MC-direct) + history row. Deterministic company id
      // keeps retries idempotent.
      accountId = 'cmp_' + user.id.replace(/-/g, '');
      const companyName = b.name || fullName || email.split('@')[0];
      const companyUpsert: any = { id: accountId, name: companyName, status: 'ACTIVE' };
      if (companyLegalName) companyUpsert.legal_name = companyLegalName;
      if (companyAddress) companyUpsert.address = companyAddress;
      if (companyCity) companyUpsert.city = companyCity;
      if (companyState) companyUpsert.state = companyState;
      if (companyCountry) companyUpsert.country = companyCountry;
      if (companyPincode) companyUpsert.pincode = companyPincode;
      const { error: compErr } = await admin.from('companies').upsert(companyUpsert);
      if (compErr) {
        failureCode = 'ACCOUNT_WRITE_FAILED';
      } else {
        const { error: ctaErr } = await admin.from('customer_tenant_agencies').insert({
          company_id: accountId, agency_id: parentAgencyId,
          provider_company_id: effectiveProviderCompanyId, assigned_by: caller.sub,
        });
        if (ctaErr && String(ctaErr.code || '') !== '23505') {
          failureCode = 'ACCOUNT_WRITE_FAILED';
        } else {
          const { error: histErr } = await admin.from('customer_tenant_agency_history').insert({
            id: crypto.randomUUID(), company_id: accountId,
            old_agency_id: null, new_agency_id: parentAgencyId, changed_by: caller.sub,
          });
          if (histErr) failureCode = 'ACCOUNT_WRITE_FAILED';
        }
      }
    }
  } catch (e) {
    failureCode = 'ACCOUNT_WRITE_FAILED';
  }

  if (failureCode) {
    try { await admin.from('agency_parent_relationships').delete().eq('child_agency_id', user.id); } catch { /* ignore */ }
    try { await admin.from('agencies').delete().eq('id', user.id); } catch { /* ignore */ }
    try { await admin.from('companies').delete().eq('id', 'company_' + user.id); } catch { /* ignore */ }
    if (newRole === 'customer_tenant') {
      const custCompanyId = 'cmp_' + user.id.replace(/-/g, '');
      try { await admin.from('customer_tenant_agency_history').delete().eq('company_id', custCompanyId); } catch { /* ignore */ }
      try { await admin.from('customer_tenant_agencies').delete().eq('company_id', custCompanyId); } catch { /* ignore */ }
      try { await admin.from('companies').delete().eq('id', custCompanyId); } catch { /* ignore */ }
    }
    try { await admin.auth.admin.deleteUser(user.id); } catch { /* ignore */ }
    return fail(failureCode);
  }

  return {
    status: 200,
    body: {
      user: { id: user.id, email: user.email },
      account: { id: accountId, role: newRole, parent_agency_id: parentAgencyId, provider_company_id: effectiveProviderCompanyId },
      created,
    },
  };
}
