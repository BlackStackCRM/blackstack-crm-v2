// Supabase Edge Function: provision-agency-admin
// ----------------------------------------------------------------------------
// TRUSTED server-side provisioning for all four account levels. The Supabase
// SERVICE ROLE key lives ONLY here (as a function secret) and is never shipped
// in the desktop app.
//
// Caller authentication: the desktop sends the user's SUPABASE AUTH ACCESS
// TOKEN as the Bearer token. It is verified server-side with
// admin.auth.getUser(token) — the token's subject is the caller identity and
// cannot be forged. Role / active status / permissions are then resolved from
// TRUSTED Supabase tables (mother_company_admins / profiles) in core.ts.
//
// This removes the previous per-install HS256 app-JWT scheme, which could not
// be verified centrally because every desktop installation generates its own
// random signing secret.
//
// Deploy (operator, requires the service-role secret) — NOT done automatically:
//   supabase link --project-ref <ref>
//   supabase secrets set SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
//   supabase functions deploy provision-agency-admin
//   supabase secrets set SUPABASE_ANON_KEY=<anon-key>   # optional, for CORS apikey
// Config the desktop with: SUPABASE_PROVISION_URL (this function's URL).
// ----------------------------------------------------------------------------

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleProvision } from './core.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' } }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) {
    return json({ error: { code: 'PROVISION_NOT_CONFIGURED', message: 'Provisioning is not configured on the server.' } }, 503);
  }

  // 1. Verify the caller's SUPABASE AUTH ACCESS TOKEN before any privileged use.
  const authHeader = req.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: { code: 'UNAUTHORIZED', message: 'Missing caller token.' } }, 401);

  // Service-role client is constructed here but NOT used until authz passes.
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData || !userData.user) {
    return json({ error: { code: 'UNAUTHORIZED', message: 'Invalid caller token.' } }, 401);
  }
  const caller = {
    sub: userData.user.id,
    email: userData.user.email,
    app_metadata: userData.user.app_metadata || {},
  };

  let body: any;
  try { body = await req.json(); } catch { return json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body.' } }, 400); }

  const { status, body: out } = await handleProvision({ admin, caller, body });
  return json(out, status);
});