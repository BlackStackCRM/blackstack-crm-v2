/**
 * POST-BUILD PACKAGE VERIFIER — generic across versions (defaults to 1.2.30).
 *
 * Usage: node scripts/verify-package.js
 *        APP_VERSION=1.2.31 DIST_DIR=dist-1.2.31 node scripts/verify-package.js
 *
 * 1. Extracts app.asar from <dist>/win-unpacked/resources.
 * 2. Confirms the fixed hierarchy/permission files are packaged.
 * 3. Confirms NO service-role credential or secret key material in app code
 *    (third-party node_modules string literals are excluded — they are not
 *    credentials) and that packaged resources/blackstack.env is desktop-safe.
 * 4. Confirms the stable.yml checksum/size match the ACTUAL installer bytes.
 * 5. Confirms the app-update channel is still `stable` (no latest.yml needed).
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = process.env.APP_VERSION || '1.2.30';
const DIST = path.resolve(ROOT, process.env.DIST_DIR || `dist-${VERSION}`);
const ASAR = path.join(DIST, 'win-unpacked', 'resources', 'app.asar');
const INSTALLER = path.join(DIST, `BlackStack-CRM-Setup-${VERSION}.exe`);
const RESOURCES = path.join(DIST, 'win-unpacked', 'resources');
const OUT = path.join(ROOT, `tmp-verify-${VERSION}`);

if (!fs.existsSync(ASAR)) {
  console.error('FAIL: app.asar not found at', ASAR);
  process.exit(1);
}
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
execSync(`npx asar extract "${ASAR}" "${OUT}"`, { cwd: ROOT, stdio: 'pipe' });

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

// 1. Fixed frontend files present and current
const rp = fs.readFileSync(path.join(OUT, 'public/js/auth/role-permissions.js'), 'utf8');
check('role-permissions.js has canCreateSubAgency', rp.includes('canCreateSubAgency'));
check('role-permissions.js uses agency_control.subagencies.create', rp.includes('agency_control.subagencies.create'));

const html = fs.readFileSync(path.join(OUT, 'public/index.html'), 'utf8');
check('index.html loads hierarchy.js', html.includes('/js/pages/hierarchy.js'));
check('index.html loads agency-control.js', html.includes('/js/pages/agency-control.js'));

const sb = fs.readFileSync(path.join(OUT, 'public/js/components/Sidebar.js'), 'utf8');
check('Sidebar has My Hierarchy entry', sb.includes("path: 'hierarchy'"));
check('Sidebar has Agency Control entry', sb.includes("path: 'agency-control'"));

const appjs = fs.readFileSync(path.join(OUT, 'public/js/app.js'), 'utf8');
check('app.js routes hierarchy', appjs.includes("'hierarchy': { module: 'hierarchy' }"));

const hierarchy = fs.readFileSync(path.join(OUT, 'public/js/pages/hierarchy.js'), 'utf8');
check('hierarchy.js removes via the entity route (not /entities)', hierarchy.includes('/agency-control/sub-agencies/${encodeURIComponent(id)}'));
check('hierarchy.js posts parentAgencyId to /accounts/create', hierarchy.includes('parentAgencyId: this.agencyId'));

// 2. Fixed backend files
const rbac = fs.readFileSync(path.join(OUT, 'server/routes/rbac.js'), 'utf8');
check('rbac.js guards /accounts/create with permission resolver', rbac.includes('requirePermission((req)'));
check('rbac.js passes parentAgencyId into creation', rbac.includes('parentAgencyId: requestedParent'));

const mRbac = fs.readFileSync(path.join(OUT, 'server/middleware/rbac.js'), 'utf8');
check('middleware/rbac.js forwards async errors (403 delivery)', mRbac.includes('next(err)'));

const rolePerms = fs.readFileSync(path.join(OUT, 'server/auth/rolePermissions.js'), 'utf8');
for (const code of ['agency_control.subagencies.view', 'agency_control.subagencies.create', 'agency_control.customers.manage']) {
  check(`agency baseline grants ${code}`, rolePerms.includes(`'${code}'`));
}

const acSvc = fs.readFileSync(path.join(OUT, 'server/services/agencyControl.service.js'), 'utf8');
check('agency control identifies children via relationship table', acSvc.includes('agency_parent_relationships'));
check('agency control does not use SUB- code filter', !/agency_code LIKE 'SUB-%'/i.test(acSvc));
check('agency control lists customers via CTA mapping', acSvc.includes('customer_tenant_agencies'));
check('agency control uses provider_company_id for CTA provider', acSvc.includes('caller.provider_company_id'));
check('agency control new sub-agency inherits parent provider', acSvc.includes('parentProvider'));

const errMap = fs.readFileSync(path.join(OUT, 'server/utils/errorMapping.js'), 'utf8');
check('error mapping surfaces curated 5xx codes', errMap.includes('ACCOUNT_WRITE_FAILED'));

const rbacSvc = fs.readFileSync(path.join(OUT, 'server/services/rbac.service.js'), 'utf8');
check('rbac.service mirrors created accounts locally', rbacSvc.includes('mirrorChildAccountLocally'));
check('rbac.service resolves platform parent to a cloud id', rbacSvc.includes('cloudParentForEdge'));

const aap = fs.readFileSync(path.join(OUT, 'server/services/agency-admin-provision.js'), 'utf8');
check('provisioning forwards parent_agency_id', aap.includes('parent_agency_id: parentAgencyId'));

const core = fs.readFileSync(path.join(ROOT, 'supabase/functions/provision-agency-admin/core.ts'), 'utf8');
check('Edge Function writes hierarchy via agency_parent_relationships', core.includes("from('agency_parent_relationships')"));
check('Edge Function uses SUB- code for sub-agencies', core.includes("newRole === 'sub_agency' ? 'SUB-'"));
check('Edge Function never writes parent_agency_id into agencies',
  !/from\('agencies'\)\.upsert\([\s\S]{0,400}?parent_agency_id/.test(core));

// 3. No service-role credentials / secrets in app code (skip third-party node_modules)
// Only actual key values are credentials. Identifiers such as
// `SUPABASE_SERVICE_ROLE_KEY` / `service_role` in server code are legitimate
// env-var names and must not fail the build; the packaged desktop env is
// checked separately below for an actual key value.
const SECRET_PATTERNS = [
  /sb_secret_[A-Za-z0-9_-]{16,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/,
  /SUPABASE_SERVICE_ROLE_KEY\s*=\s*["']?[A-Za-z0-9_-]{16,}/,
];
const secretHits = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue; // library string literals are not credentials
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(js|mjs|json|env|txt|html|ts)$/.test(e.name)) continue;
    let txt = '';
    try { txt = fs.readFileSync(p, 'utf8'); } catch { continue; }
    for (const re of SECRET_PATTERNS) {
      if (re.test(txt)) secretHits.push(path.relative(OUT, p) + ' :: ' + re);
    }
  }
};
walk(OUT);
check('no service-role key values in app code', secretHits.length === 0, secretHits.slice(0, 5).join('; '));

// Packaged desktop env (extraResources, outside the asar) must be desktop-safe
const packagedEnv = path.join(RESOURCES, 'blackstack.env');
check('packaged resources/blackstack.env exists', fs.existsSync(packagedEnv));
if (fs.existsSync(packagedEnv)) {
  const env = fs.readFileSync(packagedEnv, 'utf8');
  check('packaged blackstack.env carries no service-role key', !/service_role|SERVICE_ROLE/.test(env));
  check('packaged blackstack.env is desktop-safe (no secret key)', !/SUPABASE_SERVICE_ROLE_KEY\s*=/i.test(env));
}
const eb = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
const mapping = (eb.extraResources || []).find((r) => r.to === 'blackstack.env');
check('electron-builder maps .env.release -> blackstack.env', Boolean(mapping) && mapping.from === '.env.release');

// 4. stable.yml checksum/size vs the actual installer
const ymlPath = path.join(DIST, 'stable.yml');
check('stable.yml present (not latest.yml)', fs.existsSync(ymlPath) && !fs.existsSync(path.join(DIST, 'latest.yml')));
if (fs.existsSync(ymlPath) && fs.existsSync(INSTALLER)) {
  const yml = fs.readFileSync(ymlPath, 'utf8');
  const shaMatch = yml.match(/^\s*sha512:\s*(\S+)$/m);
  const sizeMatch = yml.match(/^\s*size:\s*(\d+)$/m);
  const buf = fs.readFileSync(INSTALLER);
  const actualSha512 = crypto.createHash('sha512').update(buf).digest('base64');
  const actualSize = String(buf.length);
  check('stable.yml sha512 matches installer', Boolean(shaMatch) && shaMatch[1] === actualSha512);
  check('stable.yml size matches installer', Boolean(sizeMatch) && sizeMatch[1] === actualSize, `${actualSize} bytes`);
}

// 5. Updater channel remains stable
const updater = path.join(ROOT, 'resources', 'app-update.yml');
if (fs.existsSync(updater)) {
  check('app-update.yml channel is stable', /channel:\s*stable/.test(fs.readFileSync(updater, 'utf8')));
}

// 6. Package version
const pkg = JSON.parse(fs.readFileSync(path.join(OUT, 'package.json'), 'utf8'));
check(`packaged version is ${VERSION}`, pkg.version === VERSION, pkg.version);

fs.rmSync(OUT, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);