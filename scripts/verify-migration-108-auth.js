/**
 * Migration 108 Verification - With Authentication
 */

const SUPABASE_URL = 'https://qzxvcxywotqeqvwerofi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_91_ih8mjZCt3mKXVe-71MQ_swCRPR3A';

const TARGET_MC_ADMIN_UID = '21e8db5d-ba09-4a63-a108-56199a51ba69';
const MC_ADMIN_EMAIL = 'admin@blackstack.local';
const MC_ADMIN_PASSWORD = 'astra1998'; // From earlier test

async function fetchWithAuth(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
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
    console.log(`Access Token: ${data.access_token ? data.access_token.substring(0, 20) + '...' : 'none'}`);
    console.log(`Refresh Token: ${data.refresh_token ? data.refresh_token.substring(0, 20) + '...' : 'none'}`);
    console.log(`User ID: ${data.user?.id}`);
    return data;
  } else {
    console.log('SIGN IN: FAILED', JSON.stringify(data, null, 2));
    return null;
  }
}

async function runRPCWithToken(functionName, accessToken, params = {}) {
  console.log(`\n[RPC with auth] ${functionName}(${JSON.stringify(params)})`);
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
  
  console.log(`\n[QUERY with auth] ${table} - ${JSON.stringify(filters)}`);
  
  try {
    const response = await fetchWithAuth(url, { method: 'GET' });
    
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
  console.log('MIGRATION 108 VERIFICATION (WITH AUTH)');
  console.log('============================================');
  
  // First, sign in as MC Admin
  const authResult = await signIn(MC_ADMIN_EMAIL, MC_ADMIN_PASSWORD);
  if (!authResult || !authResult.access_token) {
    console.log('Cannot proceed without authentication');
    return;
  }
  
  const accessToken = authResult.access_token;
  const refreshToken = authResult.refresh_token;
  const userId = authResult.user?.id;
  
  console.log(`\nAuthenticated as: ${userId}`);
  console.log(`Expected UID: ${TARGET_MC_ADMIN_UID}`);
  console.log(`Match: ${userId === TARGET_MC_ADMIN_UID ? 'YES' : 'NO'}`);
  
  // V108-1: Check provider_company_id column exists
  console.log('\n--- V108-1: Check provider_company_id column in mother_company_admins ---');
  await queryTableWithToken('mother_company_admins', 'user_id,provider_company_id,is_active', accessToken);
  
  // V108-3: Authorized admin seeded
  console.log('\n--- V108-3: Authorized admin seeded ---');
  await queryTableWithToken('mother_company_admins', 'user_id,provider_company_id,is_active', accessToken, { user_id: TARGET_MC_ADMIN_UID });
  
  // V108-4: Other admin rows
  console.log('\n--- V108-4: Other admin rows ---');
  // Can't easily do NOT EQUAL via REST, but we can check all
  await queryTableWithToken('mother_company_admins', 'user_id,provider_company_id,is_active', accessToken);
  
  // V108-5/6: Function calls
  console.log('\n--- V108-15: current_mc_provider_company_id() ---');
  await runRPCWithToken('current_mc_provider_company_id', accessToken);
  
  console.log('\n--- V108-13: visible_agency_ids() ---');
  await runRPCWithToken('visible_agency_ids', accessToken);
  
  console.log('\n--- V108-14: visible_company_ids() ---');
  await runRPCWithToken('visible_company_ids', accessToken);
  
  // V108-12: anon reads zero - can't test directly
  console.log('\n--- V108-12: anon reads zero (SKIPPED - need anon context) ---');
  
  // V108-7/8: Function definitions - need pg_get_functiondef which isn't exposed
  console.log('\n--- V108-7/8: Function definitions (SKIPPED - pg_get_functiondef not exposed via REST) ---');
  
  // V108-9: Policy check - need pg_policies which isn't exposed
  console.log('\n--- V108-9: Policy check (SKIPPED - pg_policies not exposed via REST) ---');
  
  // V108-10/11: Privilege checks - need has_function_privilege
  console.log('\n--- V108-10/11: Privilege checks (SKIPPED - has_function_privilege not exposed via REST) ---');
  
  console.log('\n============================================');
  console.log('VERIFICATION COMPLETE');
  console.log('============================================');
}

main().catch(console.error);