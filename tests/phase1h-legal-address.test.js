// Phase 1H — Legal Name + Address support (W1-W6): static contract assertions.
// Read-only: reads source files only. No network, no DB, no account creation.
import { test, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('migration adds legal_name + address columns to companies', () => {
  const src = read('supabase/migrations/20261231123400_phase1h_customer_legal_address.sql');
  for (const needle of [
    'ADD COLUMN IF NOT EXISTS legal_name',
    'ADD COLUMN IF NOT EXISTS address',
    'ADD COLUMN IF NOT EXISTS city',
    'ADD COLUMN IF NOT EXISTS state',
    'ADD COLUMN IF NOT EXISTS country',
    'ADD COLUMN IF NOT EXISTS pincode',
    'public.companies',
  ]) expect(src).toContain(needle);
});

test('mc_create_customer signature accepts legal_name + address', () => {
  const src = read('supabase/migrations/20261231123400_phase1h_customer_legal_address.sql');
  expect(src).toContain('p_legal_name          text DEFAULT NULL,');
  expect(src).toContain('p_address             text DEFAULT NULL,');
  expect(src).toContain('p_city                text DEFAULT NULL,');
  expect(src).toContain('p_state               text DEFAULT NULL,');
  expect(src).toContain("p_country             text DEFAULT 'India',");
  expect(src).toContain('p_pincode             text DEFAULT NULL');
  expect(src).toContain('legal_name, address, city, state, country, pincode, status');
});

test('Edge Function persists legal_name/address on customer tenant company upsert', () => {
  const src = read('supabase/functions/provision-agency-admin/core.ts');
  expect(src).toContain('companyUpsert.legal_name = companyLegalName;');
  expect(src).toContain('companyUpsert.address = companyAddress;');
  expect(src).toContain('companyUpsert.city = companyCity;');
  expect(src).toContain('companyUpsert.state = companyState;');
  expect(src).toContain('companyUpsert.country = companyCountry;');
  expect(src).toContain('companyUpsert.pincode = companyPincode;');
});

test('provisionCustomerAuthUser forwards legal_name + address', () => {
  const src = read('server/services/agency-admin-provision.js');
  expect(src).toContain('legal_name: legal_name || null,');
  expect(src).toContain('address: address || null,');
  expect(src).toContain('city: city || null,');
  expect(src).toContain('state: state || null,');
  expect(src).toContain('country: country || null,');
  expect(src).toContain('pincode: pincode || null,');
});

test('motherCompany customer-tenant routes forward restPayload fields', () => {
  const src = read('server/routes/motherCompany.js');
  expect(src).toContain('legal_name: restPayload.legal_name,');
  expect(src).toContain('address: restPayload.address,');
  expect(src).toContain('city: restPayload.city,');
  expect(src).toContain('state: restPayload.state,');
  expect(src).toContain('country: restPayload.country,');
  expect(src).toContain('pincode: restPayload.pincode,');
});

test('rbac /accounts/create forwards legal_name + address to provisioning', () => {
  const src = read('server/routes/rbac.js');
  expect(src).toContain('legal_name: b.legal_name,');
  expect(src).toContain('address: b.address,');
  expect(src).toContain('city: b.city,');
  expect(src).toContain('state: b.state,');
  expect(src).toContain('country: b.country,');
  expect(src).toContain('pincode: b.pincode,');
});

test('createChildAccount accepts + forwards legal_name + address', () => {
  const src = read('server/services/rbac.service.js');
  expect(src).toContain('async function createChildAccount(caller, { email, password, targetRole, displayName, parentAgencyId, legal_name, address, city, state, country, pincode })');
  expect(src).toContain('provisionCustomerAuthUser({ email: mail, password, parentAgencyId: caller.localAgencyId, fullName, username, customerName: fullName, callerJwt: bearer, legal_name, address, city, state, country, pincode });');
});

test('agency-control POST /customers accepts + forwards legal_name + address', () => {
  const src = read('server/routes/agencyControl.js');
  expect(src).toContain("body('legal_name').optional().isString().trim().isLength({ max: 200 }),");
  expect(src).toContain("body('address').optional().isString().trim().isLength({ max: 500 }),");
  expect(src).toContain('legal_name: payload.legal_name,');
  expect(src).toContain('address: payload.address,');
});

test('createCustomer service destructures + forwards tenant fields', () => {
  const src = read('server/services/agencyControl.service.js');
  expect(src).toContain('async createCustomer(userId, { name, legal_name, address, city, state, country, pincode, agencyId },');
  expect(src).toContain('payload: { name: clean, legal_name: cleanLegalName, address: cleanAddress, city: cleanCity, state: cleanState, country: cleanCountry, pincode: cleanPincode },');
});

test('createCustomerTenantSupabaseFirst persists tenant fields into companyPayload', () => {
  const src = read('server/services/agency.service.js');
  expect(src).toContain("legal_name: payload?.legal_name,");
  expect(src).toContain("address: payload?.address,");
  expect(src).toContain("city: payload?.city,");
  expect(src).toContain("state: payload?.state,");
  expect(src).toContain("country: payload?.country || 'India',");
  expect(src).toContain("pincode: payload?.pincode,");
});

test('renameCustomer accepts tenant fields and best-effort cloud update', () => {
  const src = read('server/services/agencyControl.service.js');
  expect(src).toContain('{ name, email, full_name, legal_name, address, city, state, country, pincode }, callerAgencyId = null, auditCtx = null) {');
  expect(src).toContain('cloudUpdate.legal_name = cleanLegalName;');
  expect(src).toContain('cloudUpdate.address = cleanAddress;');
});

test('customer detail read-back includes tenant fields (Supabase select + return)', () => {
  const src = read('server/services/agencyControl.service.js');
  expect(src).toContain("from('companies').select('id, name, legal_name, address, city, state, country, pincode, status')");
  expect(src).toContain('legal_name: company.legal_name,');
  expect(src).toContain('address: company.address,');
});

test('W1 DA create form includes Legal Name + Address (+ state)', () => {
  const src = read('public/js/pages/mother-company.js');
  expect(src).toContain("this.field('mc-f-address'");
  expect(src).toContain("this.field('mc-f-state'");
  expect(src).toContain("this.field('mc-f-legalname'");
  expect(src).toContain("address: val('mc-f-address').trim(),");
});

test('W2/W4 sub-agency create form includes Legal Name + Address (+ state)', () => {
  const src = read('public/js/pages/mother-company.js');
  expect(src).toContain("this.field('mc-sa-legalname'");
  expect(src).toContain("this.field('mc-sa-address'");
  expect(src).toContain("this.field('mc-sa-state'");
  expect(src).toContain("legal_name: val('mc-sa-legalname').trim(),");
  expect(src).toContain("address: val('mc-sa-address').trim(),");
});

test('W3/W5 customer-tenant create form includes Legal Name + Address', () => {
  const src = read('public/js/pages/mother-company.js');
  expect(src).toContain("this.field('mc-ct-legalname'");
  expect(src).toContain("this.field('mc-ct-address'");
  expect(src).toContain("legal_name: val('mc-ct-legalname').trim(),");
  expect(src).toContain("address: val('mc-ct-address').trim(),");
});

test('W6 customer-tenant create form includes Legal Name + Address', () => {
  const src = read('public/js/pages/hierarchy.js');
  expect(src).toContain('id="h-c-legalname"');
  expect(src).toContain('id="h-c-address"');
  expect(src).toContain('id="h-c-city"');
  expect(src).toContain("legal_name: val('h-c-legalname').trim(),");
  expect(src).toContain("address: val('h-c-address').trim(),");
});

test('agency-control quick create forms include Legal Name + Address', () => {
  const src = read('public/js/pages/agency-control.js');
  expect(src).toContain('id="ac-sa-legalname"');
  expect(src).toContain('id="ac-sa-address"');
  expect(src).toContain('id="ac-ct-legalname"');
  expect(src).toContain('id="ac-ct-address"');
  expect(src).toContain("legal_name: document.getElementById('ac-sa-legalname')?.value?.trim()");
  expect(src).toContain("address: document.getElementById('ac-sa-address')?.value?.trim()");
  expect(src).toContain("legal_name: document.getElementById('ac-ct-legalname')?.value?.trim()");
  expect(src).toContain("address: document.getElementById('ac-ct-address')?.value?.trim()");
});
