/**
 * Migration 108 Verification - Extended with agencies/companies check
 */

const SUPABASE_URL = 'https://qzxvcxywotqeqvwerofi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_91_ih8mjZCt3mKXVe-71MQ_swCRPR3A';

const TARGET_MC_ADMIN_UID = '21e8db5d-ba09-4a63-a108-56199a51ba69';
const MC_ADMIN_EMAIL = 'admin@blackstack.local';
const MC_ADMIN_PASSWORD = 'astra1998';

async function fetchWithAuth(url, accessToken, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...options.headers
    }
  });
}

async function signIn(email, password) {
  console.log(`\n[SIGN IN] ${email}`);
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password })
  });
  
  const data = await response.json();
  if (response.ok) {
    console.log('SIGN IN: SUCCESS');
    console.log(`User ID: ${data.user?.id}`);
    return data;
  } else {
    console.log('SIGN IN: FAILED', JSON.stringify(data, null, 2));
    return null;
  }
}

async function runRPCWithToken(functionName, accessToken, params = {}) {
  console.log(`\n[RPC] ${functionName}(${JSON.stringify(params)})`);
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(params)
    });
    
    if (!response.ok) {
      const error = await response.text();
      console.log(`RESULT: ERROR ${response.status} - ${error}`);
      return { error: true, status: response.status, body: error };
    }
    
    const data = await response.json();
    console.log(`RESULT:`, JSON.stringify(data, null, 2));
    return { error: false, data };
  } catch (e) {
    console.log(`RESULT: EXCEPTION - ${e.message}`);
    return { error: true, exception: e.message };
  }
}

async function queryTableWithToken(table, select, accessToken, filters = {}) {
  let url = `${SUPABASE_URL}/rest/v1/${table}?select=${select}`;
  const filterParams = [];
  for (const [key, value] of Object.entries(filters)) {
    filterParams.push(`${key}=eq.${value}`);
  }
  if (filterParams.length > 0) {
    url += '&' + filterParams.join('&');
  }
  
  console.log(`\n[QUERY] ${table} - ${JSON.stringify(filters)}`);
  
  try {
    const response = await fetchWithAuth(url, accessToken, { method: 'GET' });
    
    if (!response.ok) {
      const error = await response.text();
      console.log(`RESULT: ERROR ${response.status} - ${error}`);
      return { error: true, status: response.status, body: error };
    }
    
    const data = await response.json();
    console.log(`RESULT:`, JSON.stringify(data, null, 2));
    return { error: false, data };
  } catch (e) {
    console.log(`RESULT: EXCEPTION - ${e.message}`);
    return { error: true, exception: e.message };
  }
}

async function main() {
  console.log('============================================');
  console.log('MIGRATION 108 VERIFICATION - EXTENDED');
  console.log('============================================');
  
  const authResult = await signIn(MC_ADMIN_EMAIL, MC_ADMIN_PASSWORD);
  if (!authResult || !authResult.access_token) {
    console.log('Cannot proceed without authentication');
    return;
  }
  
  const accessToken = authResult.access_token;
  const userId = authResult.user?.id;
  
  console.log(`\nAuthenticated as: ${userId}`);
  console.log(`Expected UID: ${TARGET_MC_ADMIN_UID}`);
  console.log(`Match: ${userId === TARGET_MC_ADMIN_UID ? 'YES ✓' : 'NO ✗'}`);
  
  // V108-15: current_mc_provider_company_id()
  console.log('\n--- V108-15: current_mc_provider_company_id() ---');
  await runRPCWithToken('current_mc_provider_company_id', accessToken);
  
  // V108-13: visible_agency_ids()
  console.log('\n--- V108-13: visible_agency_ids() ---');
  await runRPCWithToken('visible_agency_ids', accessToken);
  
  // V108-14: visible_company_ids()
  console.log('\n--- V108-14: visible_company_ids() ---');
  await runRPCWithToken('visible_company_ids', accessToken);
  
  // Check agencies table (RLS: agencies_subtree_read)
  console.log('\n--- Agencies visible to MC Admin ---');
  await queryTableWithToken('agencies', 'id,name,company_id,provider_company_id', accessToken);
  
  // Check companies table (RLS: companies_subtree_read)
  console.log('\n--- Companies visible to MC Admin ---');
  await queryTableWithToken('companies', 'id,name,status', accessToken);
  
  // Check customer_tenant_agencies
  console.log('\n--- Customer Tenant Agencies visible to MC Admin ---');
  await queryTableWithToken('customer_tenant_agencies', 'company_id,agency_id', accessToken);
  
  // Check profiles (RLS: profiles_self_read)
  console.log('\n--- Profiles for current user ---');
  await queryTableWithToken('profiles', 'user_id,username,role,agency_id,is_active', accessToken);
  
  console.log('\n============================================');
  console.log('VERIFICATION COMPLETE');
  console.log('============================================');
}

main().catch(console.error);