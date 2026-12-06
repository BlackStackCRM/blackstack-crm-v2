/**
 * Migration 108 Verification Script
 * Runs V108-1 through V108-15 against Supabase
 */

const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://qzxvcxywotqeqvwerofi.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_91_ih8mjZCt3mKXVe-71MQ_swCRPR3A';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const TARGET_MC_ADMIN_UID = '21e8db5d-ba09-4a63-a108-56199a51ba69';

async function runQuery(sql, description) {
  console.log(`\n[${description}]`);
  console.log(`SQL: ${sql.trim()}`);
  try {
    // Use rpc to run arbitrary SQL - we'll need a different approach
    // Let me try using the REST API directly
    const response = await fetch(`${SUPABASE_URL}/rest/v1/`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify({ query: sql })
    });
    
    if (!response.ok) {
      const error = await response.text();
      console.log(`RESULT: ERROR - ${response.status} ${error}`);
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
  console.log(`\n[RPC: ${functionName}]`);
  try {
    const { data, error } = await supabase.rpc(functionName, params);
    if (error) {
      console.log(`RESULT: ERROR - ${error.message}`);
      return { error: true, details: error };
    }
    console.log(`RESULT:`, JSON.stringify(data, null, 2));
    return { error: false, data };
  } catch (e) {
    console.log(`RESULT: EXCEPTION - ${e.message}`);
    return { error: true, exception: e.message };
  }
}

async function main() {
  console.log('============================================');
  console.log('MIGRATION 108 VERIFICATION');
  console.log('============================================');
  console.log(`Supabase URL: ${SUPABASE_URL}`);
  console.log(`Target MC Admin UID: ${TARGET_MC_ADMIN_UID}`);
  
  // V108-1: Column provider_company_id exists
  console.log('\n--- V108-1: Column provider_company_id exists ---');
  const v108_1 = await supabase
    .from('information_schema.columns')
    .select('column_name, data_type, is_nullable')
    .eq('table_name', 'mother_company_admins')
    .eq('column_name', 'provider_company_id');
  console.log('V108-1 RESULT:', JSON.stringify(v108_1.data, null, 2));

  // V108-2: FK constraint
  console.log('\n--- V108-2: FK constraint fk_mc_admins_provider_company ---');
  const v108_2 = await supabase
    .from('pg_constraint')
    .select('conname')
    .eq('conname', 'fk_mc_admins_provider_company');
  console.log('V108-2 RESULT:', JSON.stringify(v108_2.data, null, 2));

  // V108-3: Authorized admin seeded with 'default'
  console.log('\n--- V108-3: Authorized admin seeded ---');
  const v108_3 = await supabase
    .from('mother_company_admins')
    .select('user_id, provider_company_id, is_active')
    .eq('user_id', TARGET_MC_ADMIN_UID);
  console.log('V108-3 RESULT:', JSON.stringify(v108_3.data, null, 2));

  // V108-4: No other admin rows modified
  console.log('\n--- V108-4: Other admin rows ---');
  const v108_4 = await supabase
    .from('mother_company_admins')
    .select('user_id, provider_company_id')
    .neq('user_id', TARGET_MC_ADMIN_UID);
  console.log('V108-4 RESULT:', JSON.stringify(v108_4.data, null, 2));

  // V108-5: Function exists, SECURITY DEFINER, pinned search_path
  console.log('\n--- V108-5: current_mc_provider_company_id() function ---');
  const v108_5 = await supabase
    .from('pg_proc')
    .select('proname, prosecdef, proconfig')
    .eq('proname', 'current_mc_provider_company_id');
  console.log('V108-5 RESULT:', JSON.stringify(v108_5.data, null, 2));

  // V108-6: Function body
  console.log('\n--- V108-6: Function body ---');
  const v108_6 = await supabase.rpc('pg_get_functiondef', { func: 'public.current_mc_provider_company_id()' });
  console.log('V108-6 RESULT:', JSON.stringify(v108_6.data, null, 2));

  // V108-7: visible_agency_ids() function
  console.log('\n--- V108-7: visible_agency_ids() function ---');
  const v108_7 = await supabase.rpc('pg_get_functiondef', { func: 'public.visible_agency_ids()' });
  console.log('V108-7 RESULT:', JSON.stringify(v108_7.data, null, 2));

  // V108-8: visible_company_ids() function
  console.log('\n--- V108-8: visible_company_ids() function ---');
  const v108_8 = await supabase.rpc('pg_get_functiondef', { func: 'public.visible_company_ids()' });
  console.log('V108-8 RESULT:', JSON.stringify(v108_8.data, null, 2));

  // V108-9: Policy rewritten
  console.log('\n--- V108-9: companies_subtree_read policy ---');
  const v108_9 = await supabase
    .from('pg_policies')
    .select('policyname, cmd, roles, qual')
    .eq('tablename', 'companies')
    .eq('policyname', 'companies_subtree_read');
  console.log('V108-9 RESULT:', JSON.stringify(v108_9.data, null, 2));

  // V108-10: anon NO EXECUTE
  console.log('\n--- V108-10: anon NO EXECUTE ---');
  const v108_10_1 = await supabase.rpc('has_function_privilege', { role: 'anon', func: 'public.current_mc_provider_company_id()', priv: 'EXECUTE' });
  const v108_10_2 = await supabase.rpc('has_function_privilege', { role: 'anon', func: 'public.visible_agency_ids()', priv: 'EXECUTE' });
  const v108_10_3 = await supabase.rpc('has_function_privilege', { role: 'anon', func: 'public.visible_company_ids()', priv: 'EXECUTE' });
  console.log('V108-10 anon_cmcpci:', JSON.stringify(v108_10_1.data));
  console.log('V108-10 anon_vai:', JSON.stringify(v108_10_2.data));
  console.log('V108-10 anon_vci:', JSON.stringify(v108_10_3.data));

  // V108-11: authenticated HAS EXECUTE
  console.log('\n--- V108-11: authenticated HAS EXECUTE ---');
  const v108_11_1 = await supabase.rpc('has_function_privilege', { role: 'authenticated', func: 'public.current_mc_provider_company_id()', priv: 'EXECUTE' });
  const v108_11_2 = await supabase.rpc('has_function_privilege', { role: 'authenticated', func: 'public.visible_agency_ids()', priv: 'EXECUTE' });
  const v108_11_3 = await supabase.rpc('has_function_privilege', { role: 'authenticated', func: 'public.visible_company_ids()', priv: 'EXECUTE' });
  console.log('V108-11 auth_cmcpci:', JSON.stringify(v108_11_1.data));
  console.log('V108-11 auth_vai:', JSON.stringify(v108_11_2.data));
  console.log('V108-11 auth_vci:', JSON.stringify(v108_11_3.data));

  // V108-12: anon reads zero
  console.log('\n--- V108-12: anon reads zero ---');
  // This requires SET ROLE anon which we can't do via anon key
  console.log('V108-12: SKIPPED - requires SET ROLE anon (not possible via anon key)');

  // V108-13, 14, 15: Require authenticated MC Admin JWT
  console.log('\n--- V108-13/14/15: REQUIRE AUTHENTICATED MC ADMIN JWT ---');
  console.log('V108-13: SKIPPED - requires authenticated MC Admin session');
  console.log('V108-14: SKIPPED - requires authenticated MC Admin session');
  console.log('V108-15: SKIPPED - requires authenticated MC Admin session');

  console.log('\n============================================');
  console.log('VERIFICATION COMPLETE');
  console.log('============================================');
}

main().catch(console.error);