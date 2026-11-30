// Supabase Edge Function: provision-agency-admin
// ----------------------------------------------------------------------------
// TRUSTED server-side provisioning for Mother Company "Assign Agency
// Administrator". The Supabase SERVICE ROLE key lives ONLY here (as a function
// secret) and is never shipped in the desktop app.
//
// Flow:
//   Desktop (anon key + caller App JWT) -> this function -> Supabase Auth Admin
//   -> returns the real Auth user id -> desktop writes the local mirror.
//
// Auth (BLOCKER-2 fix): the caller's DESKTOP APP JWT (HS256, iss blackstack-crm,
// aud blackstack-crm-desktop) is verified with the SAME mechanism as mc-crud
// (verifyAppJwt). It is NOT a Supabase Auth access token, so admin.auth.getUser()
// is NEVER called with it. Identity is resolved from the VERIFIED email to the
// real Supabase Auth UUID (unique + confirmed), then the caller must be an active
// mother_company_admins row holding the EXISTING permission code
// `mother_company.agencies.admins.manage`. Only then is any privileged write done.
//
// Deploy (operator, requires the service-role secret) — NOT done in this phase:
//   supabase link --project-ref <ref>
//   supabase secrets set SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
//   supabase secrets set APP_JWT_SECRET=<JWT_SECRET>   # SAME as mc-crud
//   supabase functions deploy provision-agency-admin
//   supabase secrets set SUPABASE_ANON_KEY=<anon-key>   # optional, for CORS apikey
// Config the desktop with: SUPABASE_PROVISION_URL (this function's URL).
// ----------------------------------------------------------------------------

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { verifyAppJwt } from './jwt.ts';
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
  const jwtSecret = Deno.env.get('APP_JWT_SECRET');
  if (!url || !serviceKey || !jwtSecret) {
    return json({ error: { code: 'PROVISION_NOT_CONFIGURED', message: 'Provisioning is not configured on the server.' } }, 503);
  }

  // 1. Verify the DESKTOP APP JWT before any privileged client is used.
  const authHeader = req.headers.get('Authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return json({ error: { code: 'UNAUTHORIZED', message: 'Missing caller token.' } }, 401);
  const claims = await verifyAppJwt(jwt, jwtSecret);
  if (!claims) return json({ error: { code: 'UNAUTHORIZED', message: 'Invalid caller token.' } }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body.' } }, 400); }

  // Service-role client is constructed here but NOT used until authz passes.
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const { status, body: out } = await handleProvision({ admin, claims, body });
  return json(out, status);
});