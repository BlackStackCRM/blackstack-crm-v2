/**
 * Migration 108 Verification Script - Direct REST API approach
 */

const SUPABASE_URL = 'https://qzxvcxywotqeqvwerofi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_91_ih8mjZCt3mKXVe-71MQ_swCRPR3A';

const TARGET_MC_ADMIN_UID = '21e8db5d-ba09-4a63-a108-56199a51ba69';

async function queryTable(table, select = '*', filters = {}) {
  let url = `${SUPABASE_URL}/rest/v1/${table}?select=${select}`;
  const filterParams = [];
  for (const [key, value] of Object.entries(filters)) {
    filterParams.push(`${key}=eq.${value}`);
  }
  if (filterParams.length > 0) {
    url += '&' + filterParams.join('&');
  }
  
  console.log(`\n[QUERY] ${table} - ${JSON.stringify(filters)}`);
  console.log(`URL: ${url}`);
  
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
      }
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

async function runRPC(functionName, params = {}) {
  console.log(`\n[RPC] ${functionName}(${JSON.stringify(params)})`);
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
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

async function main() {
  console.log('============================================');
  console.log('MIGRATION 108 VERIFICATION (REST API)');
  console.log('============================================');
  
  // P1: Check default company
  console.log('\n--- P1: Default company ---');
  await queryTable('companies', 'id,name,status', { id: 'default' });
  
  // P2: Check MC admin
  console.log('\n--- P2: Mother Company Admin ---');
  await queryTable('mother_company_admins', 'user_id,email,is_active', { user_id: TARGET_MC_ADMIN_UID });
  
  // P3: Check agencies with provider_company_id
  console.log('\n--- P3: Agencies with provider_company_id=default ---');
  await queryTable('agencies', 'id,name,provider_company_id', { provider_company_id: 'default' });
  
  // V108-1: Column exists
  console.log('\n--- V108-1: Check provider_company_id column via agencies table ---');
  await queryTable('agencies', 'id,provider_company_id').catch(() => {});
  // Try to see if column exists by selecting from agencies
  await queryTable('agencies', 'id,provider_company_id', {}).then(r => {
    if (r.data && r.data.length > 0) {
      const hasCol = 'provider_company_id' in r.data[0];
      console.log(`Column provider_company_id exists in agencies: ${hasCol}`);
    }
  });
  
  // Try mother_company_admins
  console.log('\n--- V108-1: Check provider_company_id column in mother_company_admins ---');
  await queryTable('mother_company_admins', 'user_id,provider_company_id,is_active').then(r => {
    if (r.data && r.data.length > 0) {
      const hasCol = 'provider_company_id' in r.data[0];
      console.log(`Column provider_company_id exists in mother_company_admins: ${hasCol}`);
    } else {
      console.log('Table exists but no rows (or RLS blocking)');
    }
  });
  
  // Try to call the RPC functions
  console.log('\n--- V108-5/6: Try calling current_mc_provider_company_id() ---');
  await runRPC('current_mc_provider_company_id');
  
  console.log('\n--- V108-7: Try calling visible_agency_ids() ---');
  await runRPC('visible_agency_ids');
  
  console.log('\n--- V108-8: Try calling visible_company_ids() ---');
  await runRPC('visible_company_ids');
  
  // Check pg_proc via RPC
  console.log('\n--- V108-5: Check function definition via pg_get_functiondef ---');
  await runRPC('pg_get_functiondef', { func: 'public.current_mc_provider_company_id()' });
  await runRPC('pg_get_functiondef', { func: 'public.visible_agency_ids()' });
  await runRPC('pg_get_functiondef', { func: 'public.visible_company_ids()' });
  
  console.log('\n============================================');
  console.log('VERIFICATION COMPLETE');
  console.log('============================================');
}

main().catch(console.error);