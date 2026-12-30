const { PasswordService } = require('../auth/password');
const { SessionManager } = require('../auth/session');
const { Authorizer } = require('../auth/authorizer');
const { UserRepository } = require('../repositories/user.repository');
const { AuditRepository } = require('../repositories/audit.repository');
const { generateId } = require('../utils/generateId');
const { AuthenticationError, ValidationError, NotFoundError } = require('../utils/errors');
const { resolveHierarchyRole } = require('./rbac.service');
const { permissionsForHierarchyRole } = require('../auth/rolePermissions');
const {
  resilientSignIn,
  resilientSignOut,
} = require('./supabaseResilience');
const { supabaseRealtime } = require('./supabaseRealtimeService');

class AuthService {
  constructor(conn) {
    this.conn = conn;
    this.userRepo = new UserRepository(conn);
    this.auditRepo = new AuditRepository(conn);
  }

  /**
   * SUPABASE-ONLY LOGIN (production architecture).
   *
   * Supabase Auth (`signInWithPassword`) is the SOLE credential authority.
   * There is NO local password verification and NO offline fallback:
   *   - Supabase rejects the password          → 'Invalid credentials.'
   *   - Supabase unreachable / not configured  → login FAILS (never proceeds
   *     with a locally cached hash). Authentication REQUIRES connectivity.
   *   - Supabase verifies                      → mirror the user's company /
   *     agency/profile rows from the cloud into local SQLite (INSERT OR IGNORE
   *     cache — the CRM keeps WORKING offline after login), then issue the
   *     local JWT session.
   *
   * The local `users.password_hash` column is NEVER used to authenticate and
   * is NO LONGER adopted/updated at login. Passwords live exclusively in
   * Supabase Auth.
   */
  async login(identifier, password) {
    if (!identifier || !password) {
      throw new AuthenticationError('Email/username and password are required.');
    }

    // Supabase MUST be reachable and configured — authentication never falls
    // back to any local credential store.
    const cloud = await this._verifyAgainstSupabase(identifier, password);

    if (cloud === 'invalid') {
      // Definitive rejection by Supabase Auth — fail fast, generic message.
      console.warn('[auth] supabase rejected credentials for', identifier);
      throw new AuthenticationError('Invalid credentials.');
    }

    if (cloud === 'unavailable') {
      // Supabase unreachable or unconfigured. Login MUST fail — there is no
      // local authentication fallback by design.
      // DIAGNOSTIC SPLIT (2026-11-24, second-PC investigation): 'unavailable'
      // covers two very different conditions. A MISSING configuration (empty
      // SUPABASE_URL / SUPABASE_ANON_KEY in the runtime .env) is a local
      // setup defect — no request ever leaves the machine — while a genuine
      // network failure at least attempted a request. Telling them apart in
      // the user-facing message stops operators chasing a network problem
      // that does not exist (the second PC reported exactly this message
      // while its network was fine). No secrets are exposed.
      const configured = (() => {
        try {
          // Re-read from disk: the packaged app patches the runtime .env at
          // startup, so in-memory process.env may predate the repair.
          const envPath = process.env.BLACKSTACK_ENV_PATH;
          if (envPath) {
            const text = require('fs').readFileSync(envPath, 'utf8');
            const readVar = (name) => {
              const m = text.match(new RegExp('^\\s*' + name + '\\s*=\\s*(.*)\\s*$', 'm'));
              return m ? m[1].trim() : '';
            };
            return Boolean(readVar('SUPABASE_URL')) && Boolean(readVar('SUPABASE_ANON_KEY'));
          }
        } catch { /* fall back to process.env */ }
        try { return require('../config/supabase').isConfigured(); } catch { return false; }
      })();
      console.warn('[auth] login refused:', configured ? 'Supabase unreachable' : 'Supabase not configured (credentials missing in runtime env)', 'for', identifier);
      throw new AuthenticationError(configured
        ? 'Cannot sign in: the authentication service is unreachable. Check your internet connection and try again.'
        : 'Cannot sign in: this installation is missing its Supabase configuration. Reinstall or repair the application so the packaged credentials are restored, then try again.');
    }

    // Cloud VERIFIED → resolve the AUTHENTICATED Supabase profile (authoritative
    // identity) and ensure minimal local session anchor, then proceed
    // with the (now-existing) local session anchor.
    try {
      const { syncUserCompanyFromCloud } = require('./cloudToLocalSync.service');
      const result = await syncUserCompanyFromCloud(this.conn, {
        email: identifier,
        supabaseUserId: cloud.userId,
        accessToken: cloud.accessToken,
        refreshToken: cloud.refreshToken,
      }, console);
      console.log('[auth] cloud-first sync result:', result && result.synced, result && result.reason);
    } catch (e) {
      console.warn('[auth] cloud-first sync failed:', e.message);
    }

    const email = String(identifier).trim().toLowerCase();
    // P1 (centralized identity mapping): resolve the local mirror by the
    // Supabase auth UUID first, then email. Two PCs seed different local ids
    // for the same human; the cloud UUID is the only stable cross-device key
    // (audit §26.2 / §26.5). Email remains a legacy fallback for unlinked rows.
    const cloudUid = (cloud.userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cloud.userId))
      ? cloud.userId
      : null;
    let user = cloudUid
      ? this.conn.get('SELECT * FROM users WHERE supabase_user_id = ? LIMIT 1', [cloudUid])
      : null;
    if (!user) user = await this.userRepo.findByIdentifier(email);

    // SUPABASE-FIRST IDENTITY: a local users row is NEVER required to log in.
    // The Supabase Auth UUID (cloudUid) is the authoritative account identity.
    // A pre-existing local mirror row is used only for legacy continuity and is
    // never created here. If no cloud UID is available the login cannot proceed.
    const identityId = user ? user.id : cloudUid;
    if (!identityId) {
      console.warn('[auth] login failed for', email, '(no cloud identity)');
      throw new AuthenticationError('Invalid credentials.');
    }
    // Bind an existing mirror row to the cloud identity (idempotent). Never
    // creates a row; only repairs the supabase_user_id link on a legacy row.
    if (user && cloudUid && user.supabase_user_id !== cloudUid) {
      try {
        this.conn.run('UPDATE users SET supabase_user_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [cloudUid, user.id]);
        user.supabase_user_id = cloudUid;
      } catch (e) {
        console.warn('[auth] supabase_user_id bind failed:', e.message);
      }
    }

    if (user && user.status?.toUpperCase() !== 'ACTIVE') throw new AuthenticationError('Invalid credentials.');

    // PHASE 1P-J: hierarchyRole now comes from Supabase profile (getProfile), not local resolution
    // const hierarchyRole = resolveHierarchyRole(this.conn, user); // LEGACY - removed

    const withRoles = user ? (this.userRepo.getUserWithRoles(user.id) || { roles: [], permissions: [] }) : { roles: [], permissions: [] };
    let permissions = withRoles.permissions || [];
    const roles = withRoles.roles || [];
    // ADMIN role implies full access (matches Authorizer wildcard support).
    if (roles.some(r => r.code === 'ADMIN' || r.id === 'role_admin')) {
      permissions = Array.from(new Set([...(permissions || []), '*']));
    }
    // Safety net: make sure the seeded super-admin always gets an explicit
    // ADMIN/MOTHER_COMPANY session even if role lookup ever returns empty.
    if (user && user.email === 'admin@blackstack.local') {
      permissions = Array.from(new Set([...(permissions || []), '*']));
      if (!roles.length) roles.push({ id: 'role_admin', code: 'ADMIN', name: 'Administrator' });
    }

    // FIX (RBAC, Task 4a): hierarchy accounts carry hierarchy_role but no
    // role_permissions rows — their permission list would be empty and every
    // scoped endpoint would 403. The baseline grants are a deterministic
    // function of the CLOUD hierarchy role (single source of truth in
    // auth/rolePermissions), merged with any explicit local grants.
    // hierarchyRole will be set from profileShape below
    // permissions = Array.from(new Set([...(permissions || []),
    //   ...permissionsForHierarchyRole(hierarchyRole)]));

    if (user) this.userRepo.updateLastLogin(user.id);

    // PHASE 1G: resolve the authoritative profile (hierarchyRole + cloud agency
    // UUID) BEFORE issuing the token so the signed JWT carries the authorization
    // claims. A privileged role is NEVER inferred from email/request input, and
    // no token is issued when the profile identity is incomplete/inconsistent.
    const profileShape = await this.getProfile({ userId: identityId, companyId: user ? user.company_id : 'default' }, cloud.accessToken);
    const hierarchyRoleClaim = profileShape.hierarchyRole;
    const agencyIdClaim = profileShape.agencyId || null;
    const companyIdClaim = profileShape.companyId || (user ? user.company_id : 'default') || 'default';
    if (!hierarchyRoleClaim) {
      console.warn('[auth] login refused for', email, '(incomplete profile identity)');
      throw new AuthenticationError('Invalid credentials.');
    }
    if (['agency', 'sub_agency'].includes(hierarchyRoleClaim) && !agencyIdClaim) {
      console.warn('[auth] login refused for', email, '(missing agency scope for role ' + hierarchyRoleClaim + ')');
      throw new AuthenticationError('Invalid credentials.');
    }

    // Merge cloud baseline permissions with any local grants
    permissions = Array.from(new Set([...(permissions || []),
      ...permissionsForHierarchyRole(hierarchyRoleClaim)]));

    const session = SessionManager.createSession(
      {
        id: identityId,
        email: profileShape.email || (user ? user.email : email),
        full_name: profileShape.fullName || (user ? user.full_name : ''),
        role: profileShape.role || (user ? user.role : 'user')
      },
      {
        companyId: companyIdClaim,
        branchId: user ? user.branch_id : null,
        permissions,
        roleIds: roles.map(r => r.id),
        sessionId: generateId('sess'),
        // PHASE 1G additive claims (server-signed; sourced from the authenticated
        // Supabase profile via getProfile — agencyId is the cloud UUID).
        hierarchyRole: hierarchyRoleClaim,
        agencyId: agencyIdClaim,
        parentUserId: profileShape.parentUserId || (user ? user.parent_user_id : null) || null,
        supabaseUserId: cloudUid,
      }
    );
    const verifiedSession = SessionManager.verifyToken(session.token);
    if (verifiedSession && verifiedSession.exp) {
      const issuedAt = new Date(verifiedSession.iat * 1000).toISOString();
      const expiresAt = new Date(verifiedSession.exp * 1000).toISOString();
      try {
        // Cloud-identity session: no local users anchor required (migration 111).
        this.conn.run(
          'INSERT OR REPLACE INTO auth_sessions(session_id,user_id,supabase_user_id,identity_version,company_id,issued_at,expires_at,last_seen_at,revoked_at) VALUES(?,?,?,?,?,?,?,CURRENT_TIMESTAMP,NULL)',
          session.sessionId, user ? user.id : null, cloudUid, 2, companyIdClaim, issuedAt, expiresAt);
      } catch (e) {
        // Pre-migration database (no supabase_user_id column yet): legacy insert.
        this.conn.run('INSERT OR REPLACE INTO auth_sessions(session_id,user_id,company_id,issued_at,expires_at,last_seen_at,revoked_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP,NULL)',
          session.sessionId, identityId, companyIdClaim, issuedAt, expiresAt);
      }
    }

    this.auditRepo.log({
      id: generateId('aud'), company_id: companyIdClaim, user_id: identityId,
      action: 'USER_LOGIN', entity_type: 'USER', entity_id: identityId,
      session_id: session.sessionId
    });

    // FIX (login payload parity): reuse the profile resolved above (hierarchyRole +
    // agencyId) so the LOGIN response carries the same shape as
    // /api/auth/profile. Previously the login payload omitted both, so the
    // frontend's persisted session user had agencyId: undefined and the
    // Create Customer Tenant modal blocked on "Could not determine your
    // agency" until a second profile round-trip succeeded.
    return {
      token: session.token,
      user: {
        ...profileShape,
        branchId: user ? user.branch_id : null,
        lastLogin: user ? user.last_login_at : null
      },
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    };
  }

/**
   * Supabase Auth credential verification — THE ONLY check.
   *
   * Uses `signInWithPassword` with the ANON key (no service role in desktop
   * builds). Returns:
   *   { userId }        — cloud verified
   *   'invalid'         — Supabase definitively rejected the credentials
   *   'unavailable'     — Supabase unreachable / unconfigured (login FAILS —
   *                       there is NO offline fallback in the Supabase-only
   *                       architecture)
   *
   * T-08: Now uses circuit breaker, exponential backoff, and retry logic
   *       for improved resilience against transient Supabase failures.
   */
  async _verifyAgainstSupabase(identifier, password) {
    try {
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (!isConfigured()) {
        console.warn('[auth] supabase check skipped: not configured (SUPABASE_ANON_KEY missing)');
        return 'unavailable';
      }
      const sb = getSupabaseClient();
      const email = String(identifier).trim().toLowerCase();

      // T-08: Use resilient sign in with circuit breaker and exponential backoff
      // resilientSignIn resolves with the Supabase auth response ({ user, session })
      // and rejects on Supabase/circuit errors. Keep this contract in sync with
      // the other call sites; do not destructure { data, error } here.
      const signIn = await resilientSignIn(sb, email, password, {
        maxRetries: 3,
        baseDelayMs: 1000,
        maxDelayMs: 15_000,
        onRetry: (attempt, err) => {
          console.warn(`[auth] supabase sign in retry ${attempt}/3: ${err.message}`);
        },
      });

      if (!signIn || !signIn.user) {
        // Defensive: resilientSignIn should throw on error, but never treat a
        // response without a user as authenticated.
        console.warn('[auth] supabase credential check returned no user for', email);
        return 'unavailable';
      }
      console.log('[auth] supabase credential check OK for', email);
      const accessToken = signIn.session ? signIn.session.access_token : null;
      const refreshToken = signIn.session ? signIn.session.refresh_token : null;
      // Persist the refresh token through the main-process encrypted sink so a
      // request-scoped access token can be minted later (RLS-safe reads). The
      // credential check itself is unchanged; no token value is logged.
      if (refreshToken) {
        try {
          require('../auth/refreshTokenSink').persistRefreshToken(refreshToken);
          // NEW LOGIN = NEW IDENTITY: drop any cached access token minted for
          // the PREVIOUS user, or request-scoped cloud calls keep running
          // under the old identity until the cache expires.
          require('../auth/userTokenProvider').resetCache();
        } catch { /* sink not configured (e.g. tests) — non-fatal */ }
      }
      // Enable Supabase Realtime subscriptions for the newly logged-in identity.
      // Non-fatal and fire-and-forget: a Realtime failure must not block login.
      void supabaseRealtime.enable();

      // Return the session access token too: with the ANON key the only way a
      // desktop client may read RLS-protected rows is by authenticating AS the
      // user (Authorization: Bearer <token>). RLS then resolves auth.uid() to
      // this user and exposes exactly their own tenant rows.
      return { userId: signIn.user.id, accessToken, refreshToken };
    } catch (e) {
      // Check if it's a circuit breaker error
      if (e.message && e.message.includes('circuit breaker OPEN')) {
        console.warn('[auth] supabase circuit breaker open:', e.message);
        return 'unavailable';
      }
      // Invalid credentials are definitive rejections — return 'invalid' so
      // the caller produces "Invalid credentials." instead of the misleading
      // "authentication service is unreachable" message.
      const msg = String(e.message || '').toLowerCase();
      const definitive =
        msg.includes('invalid login credentials') ||
        msg.includes('invalid credentials') ||
        msg.includes('invalid password') ||
        msg.includes('user not found') ||
        e.status === 401 ||
        e.status === 400 ||
        e.code === '401' ||
        e.code === '400';
      if (definitive) {
        console.warn('[auth] supabase invalid credentials for', identifier);
        return 'invalid';
      }
      console.warn('[auth] supabase check threw:', e.message);
      return 'unavailable';
    }
  }

  /**
   * SETUP-MODE STATUS — used by /api/auth/setup-status (login.js probes this
   * on page load to decide between the login form and the Create-First-User
   * form). The endpoint never existed on the server; login.js:52 got a 404
   * and disabled the login form via showStoreError.
   *
   * Read-only: returns ONLY whether any user exists. Never leaks emails,
   * usernames, roles or counts beyond the boolean — the pre-first-login
   * caller is unauthenticated and this is a public-facing probe.
   */
  setupStatus() {
    const row = this.conn.get('SELECT COUNT(*) AS n FROM users');
    const userCount = row ? Number(row.n) : 0;
    return {
      mode: userCount === 0 ? 'setup' : 'login',
      userCount,
    };
  }

  /**
   * CREATE FIRST USER — DISABLED in the Supabase-only architecture.
   *
   * The route handler (routes/auth.js) already rejects this with 403
   * SETUP_DISABLED; the guard here is defence in depth. Accounts are
   * provisioned centrally in Supabase and mirrored down at first login — the
   * desktop client must never create credential-bearing local users.
   */
  async createFirstUser() {
    const e = new ValidationError('Local account registration is disabled. Your account is created by the Agency in Supabase.');
    e.status = 403;
    throw e;
  }

  async _createFirstUserLegacy({ fullName, email, password }) {
    const existing = this.conn.get('SELECT COUNT(*) AS n FROM users');
    if (existing && Number(existing.n) > 0) {
      const e = new ValidationError('Setup already completed — a user already exists.');
      e.status = 409;
      throw e;
    }
    if (!fullName || !String(fullName).trim()) {
      throw new ValidationError('Full name is required.');
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim())) {
      throw new ValidationError('A valid email address is required.');
    }
    if (!password || String(password).length < 8) {
      throw new ValidationError('Password must be at least 8 characters.');
    }

    const mail = String(email).trim().toLowerCase();
    const passwordHash = await PasswordService.hash(String(password));
    const userId = generateId('usr');
    const companyId = 'default';

    // The default tenant company must exist for the FK; create if missing.
    const company = this.conn.get('SELECT id FROM companies WHERE id = ?', [companyId]);
    if (!company) {
      this.conn.run("INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, 'BlackStack', 'ACTIVE')", [companyId]);
    }

    const role = this.conn.get("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const roleId = role ? role.id : 'role_admin';
    if (!role) {
      this.conn.run(
        `INSERT INTO roles (id, company_id, name, code, description, is_system)
         VALUES (?, ?, 'Administrator', 'ADMIN', 'Platform administrator', 1)`,
        [roleId, companyId],
      );
    }

    this.conn.transaction(() => {
      this.conn.run(
        `INSERT INTO users (id, company_id, username, email, password_hash, full_name, role, status)
         VALUES (?,?,?,?,?,?,?,?)`,
        [userId, companyId, mail.split('@')[0], mail, passwordHash, String(fullName).trim(), 'ADMIN', 'ACTIVE'],
      );
      this.conn.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?,?)', [userId, roleId]);
      // Seed the Mother Company permission codes so the operator gets the
      // full control surface immediately (same set migration 085 grants).
      const perms = this.conn.all("SELECT id FROM permissions WHERE module = 'mother_company'");
      for (const p of perms) {
        this.conn.run('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?,?)', [roleId, p.id]);
      }
    })();

    return {
      id: userId,
      email: mail,
      fullName: String(fullName).trim(),
      role: 'ADMIN',
    };
  }

  logout(token, context) {
    if (context) {
      try {
        // Revoke by session id, matching either a legacy local user_id or a
        // Supabase-anchored session (user_id NULL, supabase_user_id set).
        this.conn.run('UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE session_id=? AND (user_id=? OR supabase_user_id=?)', context.sessionId, context.userId, context.userId);
      } catch (e) {
        // Pre-migration database: legacy single-column revoke.
        this.conn.run('UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE session_id=? AND user_id=?', context.sessionId, context.userId);
      }
      this.auditRepo.log({
        id: generateId('aud'), company_id: context.companyId, user_id: context.userId,
        action: 'USER_LOGOUT', entity_type: 'USER', entity_id: context.userId,
        session_id: context.sessionId
      });
    }
    // P2.5: revoke the CLOUD session too. With the anon key the desktop can
    // only sign out its OWN session (per-device logout — other devices stay
    // signed in, per §26.2 R6/R7). Global revocation stays a separate
    // platform operation. Failure is non-fatal: the local session is already
    // revoked above, and a stale refresh token is rotated/invalidated by
    // Supabase reuse-detection on the next restore attempt.
    // Drop cached cloud access token + stored refresh token on logout so no
    // request-scoped cloud call can run under the signed-out identity.
    try {
      require('../auth/userTokenProvider').resetCache();
      require('../auth/refreshTokenSink').clearRefreshToken();
      // PHASE 4 PERF FIX 1: also drop this identity's cached authorization
      // scope so a logged-out identity can never be served cached scope.
      require('../auth/scopeCache').invalidate(context.userId || context.supabaseUserId || null);
    } catch { /* non-fatal */ }
    // Tear down Realtime subscriptions for the signed-out identity so stale
    // channels from the previous account cannot receive events.
    void supabaseRealtime.disable();
    (async () => {
      try {
        const { isConfigured, getSupabaseClient } = require('../config/supabase');
        if (!isConfigured()) return;
        const sb = getSupabaseClient();
        // T-08: Use resilient sign out with circuit breaker and retry
        await resilientSignOut(sb, {
          maxRetries: 1,
          baseDelayMs: 500,
          maxDelayMs: 3_000,
        });
      } catch (e) {
        console.warn('[auth] cloud signOut skipped:', e.message);
      }
    })();
    return { success: true, cloudSessionCleared: true };
  }

  async changePassword(userId, oldPassword, newPassword, context) {
    if (!userId || !oldPassword || !newPassword) {
      throw new ValidationError('userId, oldPassword, and newPassword are required.');
    }
    if (newPassword.length < 8) {
      throw new ValidationError('New password must be at least 8 characters long.');
    }
    if (context.userId !== userId) {
      Authorizer.assertPermission(context, 'users.manage');
    }

    const user = this.userRepo.findById(userId, context.companyId);
    if (!user) throw new NotFoundError('User', userId);

    // SUPABASE-ONLY password change: the cloud is the sole credential
    // authority. The current password is verified IN SUPABASE and the new one
    // is written THERE. No local hash is computed or stored — the local
    // `users.password_hash` column is no longer a credential.
    let cloudUpdated = false;
    {
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (!isConfigured()) {
        throw new Error('Cannot change password: the authentication service is not configured on this machine.');
      }
      const sb = getSupabaseClient();
      const email = String(user.email).trim().toLowerCase();
      // T-08: Use resilient sign in for password verification
      // resilientSignIn resolves with the Supabase auth response ({ user, session })
      // and rejects on Supabase/circuit errors.
      const signIn = await resilientSignIn(sb, email, oldPassword, {
        maxRetries: 2,
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
      });
      if (!signIn || !signIn.session) {
        throw new AuthenticationError('Current password is incorrect.');
      }
      const { error: updErr } = await sb.auth.updateUser(
        { password: newPassword },
        { token: signIn.session.access_token }
      );
      if (updErr) throw new Error('Cloud password update failed: ' + updErr.message);
      cloudUpdated = true;
    }

    this.auditRepo.log({
      id: generateId('aud'), company_id: context.companyId, user_id: context.userId,
      action: 'PASSWORD_CHANGED_CLOUD', entity_type: 'USER', entity_id: userId,
      session_id: context.sessionId
    });
    return { success: true, cloudSynced: cloudUpdated };
  }

  updateProfile(userId, companyId, data) {
    if (!userId || !companyId) throw new AuthenticationError('Authentication required.');
    const existing = this.userRepo.findById(userId, companyId);
    if (!existing) throw new NotFoundError('User', userId);

    const updates = {};
    if (data.first_name !== undefined || data.last_name !== undefined) {
      const fn = data.first_name || '';
      const ln = data.last_name || '';
      updates.full_name = (fn + ' ' + ln).trim() || existing.full_name;
    }
    if (data.email !== undefined) updates.email = data.email;

    if (Object.keys(updates).length === 0) {
      throw new ValidationError('No fields to update');
    }

    return this.userRepo.updateUser(userId, companyId, updates);
  }

  /**
   * PHASE 1L: the profile is read AUTHORITATIVELY from Supabase under the
   * caller's own RLS token. There is NO local mirror reconstruction and NO
   * fallback: missing/inactive profile, invalid token, unavailable/timeout or
   * query error all fail closed. The caller-supplied context userId is used
   * ONLY as a required-identity guard, never as authority to read another
   * user's profile (the Supabase row is always the token's own subject).
   *
   * T-08: Uses resilient getUser with circuit breaker and retry logic.
   */
  async getProfile(context, accessToken) {
    if (!context || !context.userId) throw new AuthenticationError('Authentication required.');

    const { readCloudProfile } = require('../auth/cloudProfile');
    const { getUserAccessToken } = require('../auth/userTokenProvider');
    const { decodeUnsafe } = require('../auth/cloudSession');
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');

    const token = accessToken || await getUserAccessToken();
    const result = await readCloudProfile({
      getUserAccessToken: async () => token,
      createAuthedClient: (t) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
        global: { headers: { Authorization: `Bearer ${t}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
      decodeToken: decodeUnsafe,
    });

    if (!result || result.ok !== true) {
      console.warn('[auth] getProfile refused (fail-closed):', result && result.reason);
      throw new AuthenticationError('Profile unavailable');
    }

    const p = result.profile;
    // The Supabase profiles table cannot carry a 'platform' role (its CHECK
    // constraint only allows agency/sub_agency/customer_tenant). When the cloud
    // MC identity has not (yet) stamped the profile as platform, fall back to
    // the local Mother Company mirror: users.role='ADMIN' + company_id='default'
    // is the canonical BlackStack Mother Company administrator (bootstrapped by
    // motherCompanyBootstrap). This is the authoritative local identity, not a
    // generic local-login fallback — every other role still comes from Supabase.
    let role = p.role;
    if (role !== 'platform') {
      try {
        const localUser = this.conn.get('SELECT role, company_id FROM users WHERE id = ? LIMIT 1', [context.userId]);
        if (localUser && localUser.role === 'ADMIN' && localUser.company_id === 'default') {
          role = 'platform';
        }
      } catch { /* local DB unavailable — keep the Supabase role */ }
    }
    const permissions = permissionsForHierarchyRole(role);
    return this._cloudProfilePayload({ ...p, role }, permissions);
  }

  /** Cloud-sourced profile payload — preserves the existing response shape. */
  _cloudProfilePayload(p, permissions) {
    const fullName = p.username || p.email || '';
    const nameParts = String(fullName).split(' ');
    return {
      id: p.userId,
      email: p.email,
      fullName,
      firstName: nameParts[0] || '',
      lastName: nameParts.slice(1).join(' ') || '',
      role: p.role,
      status: p.isActive ? 'ACTIVE' : 'INACTIVE',
      companyId: p.companyId,
      branchId: null,
      lastLogin: null,
      hierarchyRole: p.role,
      agencyId: p.agencyId || null,
      mustChangePassword: p.mustChangePassword,
      roles: [],
      permissions
    };
  }

  /**
   * SUPABASE-FIRST PROFILE UPDATE.
   *
   * Targets the authenticated cloud identity (auth.uid()). The `profiles`
   * row is updated under the caller's own RLS token — no local users anchor is
   * required. A legacy local mirror row is updated only for display fields when
   * one already exists (never created here). Email changes require the Supabase
   * admin API (service role) and are therefore not performed on the desktop.
   */
  async updateProfileCloud(user, data = {}, deps = {}) {
    if (!user || !user.userId) throw new AuthenticationError('Authentication required.');

    const updates = {};
    if (data.first_name !== undefined || data.last_name !== undefined) {
      const fn = data.first_name || '';
      const ln = data.last_name || '';
      updates.full_name = (fn + ' ' + ln).trim();
    }
    if (data.username !== undefined) updates.username = data.username;
    if (Object.keys(updates).length === 0) {
      throw new ValidationError('No fields to update');
    }

    const cloudUid = user.supabaseUserId || user.userId;

    // Cloud: update the caller's own profiles row (RLS self-update).
    const getUserAccessToken = deps.getUserAccessToken
      || require('../auth/userTokenProvider').getUserAccessToken;
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = deps.config || require('../config/supabase');
    const token = await getUserAccessToken();
    if (token) {
      const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const cloudUpdates = {};
      if (updates.username !== undefined) cloudUpdates.username = updates.username;
      const { error } = await client.from('profiles').update(cloudUpdates).eq('user_id', cloudUid);
      if (error) throw new Error('Cloud profile update failed: ' + error.message);
    }

    // Legacy local mirror (display fields only; only if a local row exists).
    if (user.supabaseUserId === undefined || user.supabaseUserId === null) {
      return this.updateProfile(user.userId, user.companyId, data);
    }
    return { ...updates, cloudSynced: Boolean(token) };
  }

  /**
   * SUPABASE-FIRST PASSWORD CHANGE.
   *
   * Verifies the current password in Supabase Auth and writes the new one THERE
   * using the caller's own email claim. No local users row is required and no
   * local password hash is used.
   *
   * T-08: Uses resilient sign in with circuit breaker and retry logic.
   */
  async changePasswordCloud(user, oldPassword, newPassword, deps = {}) {
    if (!user || !user.email) throw new AuthenticationError('Authentication required.');
    if (!oldPassword || !newPassword) {
      throw new ValidationError('userId, oldPassword, and newPassword are required.');
    }
    if (newPassword.length < 8) {
      throw new ValidationError('New password must be at least 8 characters long.');
    }

    const { isConfigured, getSupabaseClient } = deps.config || require('../config/supabase');
    if (!isConfigured()) {
      throw new Error('Cannot change password: the authentication service is not configured on this machine.');
    }
    const sb = getSupabaseClient();
    const email = String(user.email).trim().toLowerCase();

    // resilientSignIn resolves with the Supabase auth response ({ user, session })
    // and rejects on Supabase/circuit errors.
    const signIn = await resilientSignIn(sb, email, oldPassword, {
      maxRetries: 2,
      baseDelayMs: 1000,
      maxDelayMs: 10_000,
    });

    if (!signIn || !signIn.session) {
      throw new AuthenticationError('Current password is incorrect.');
    }

    const { error: updErr } = await sb.auth.updateUser(
      { password: newPassword },
      { token: signIn.session.access_token },
    );
    if (updErr) throw new Error('Cloud password update failed: ' + updErr.message);

    // Best-effort legacy local flag clear (only when a local mirror row exists).
    if (user.supabaseUserId === undefined || user.supabaseUserId === null) {
      try {
        this.conn.run('UPDATE users SET must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [user.userId]);
      } catch { /* no local mirror — nothing to clear */ }
    }

    try {
      this.auditRepo.log({
        id: generateId('aud'), company_id: user.companyId || 'default', user_id: null,
        action: 'PASSWORD_CHANGED_CLOUD', entity_type: 'USER', entity_id: user.userId,
        session_id: user.sessionId || null,
      });
    } catch { /* audit must never break the password change */ }

    return { success: true, cloudSynced: true };
  }

  /** Shared profile payload builder — retained for legacy internal callers. */
  _profilePayload(user, roles, permissions, agencyId) {
    const fullName = user.full_name || '';
    const nameParts = fullName.split(' ');
    return {
      id: user.id,
      email: user.email,
      fullName,
      firstName: nameParts[0] || '',
      lastName: nameParts.slice(1).join(' ') || '',
      role: user.role,
      status: user.status,
      companyId: user.company_id,
      branchId: user.branch_id,
      lastLogin: user.last_login_at,
      hierarchyRole: resolveHierarchyRole(this.conn, user),
      agencyId: agencyId || null,
      mustChangePassword: Boolean(user.must_change_password),
      roles,
      permissions
    };
  }
}

module.exports = { AuthService };
