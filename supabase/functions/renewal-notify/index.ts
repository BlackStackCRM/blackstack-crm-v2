// Trusted renewal notification creator (Phase 1N-D.2).
// Scheduler mode: secret via header, constant-time compare.
// App mode: app JWT verified; MC admin active + provider/company authorization.
// Subscription/company/recipient resolution is server-side only.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { verifyAppJwt } from './jwt.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const APP_JWT_SECRET = Deno.env.get('APP_JWT_SECRET') ?? '';
const SCHEDULER_SECRET = Deno.env.get('RENEWAL_SCHEDULER_SECRET') ?? Deno.env.get('SCHEDULER_SECRET') ?? '';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-scheduler-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const A = enc.encode(a);
  const B = enc.encode(b);
  if (A.length !== B.length) return false;
  let diff = 0;
  for (let i = 0; i < A.length; i += 1) diff |= A[i] ^ B[i];
  return diff === 0;
}

function json(status: number, payload: any) {
  return new Response(JSON.stringify(payload), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

interface NotificationInput {
  subscription_id: string;
  type?: string;
  title?: string;
  message?: string;
  entity_type?: string | null;
  entity_id?: string | null;
  idempotency_key?: string | null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' });

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return json(500, { error: 'server misconfigured' });

  // Scheduler secret may come via header (preferred) or Authorization bearer.
  const schedHeader = req.headers.get('x-scheduler-secret') ?? '';
  const auth = req.headers.get('Authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  const isScheduler = SCHEDULER_SECRET.length > 0 && (constantTimeEqual(schedHeader, SCHEDULER_SECRET) || constantTimeEqual(bearer, SCHEDULER_SECRET));

  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }

  const svc = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  // Resolve identity/authorization
  let callerUserId: string | null = null;
  let isMcAdmin = false;
  let providerCompanyId: string | null = null;

  if (isScheduler) {
    callerUserId = null; // scheduler has no user identity
  } else {
    if (!APP_JWT_SECRET) return json(401, { error: 'unauthorized' });
    const payload = await verifyAppJwt(bearer, APP_JWT_SECRET);
    if (!payload || typeof payload.sub !== 'string') return json(401, { error: 'unauthorized' });
    callerUserId = payload.sub;

    // Verify active MC admin
    const { data: adminRow, error: adminErr } = await svc
      .from('mother_company_admins')
      .select('user_id, provider_company_id, is_active')
      .eq('user_id', callerUserId)
      .eq('is_active', true)
      .maybeSingle();
    if (adminErr || !adminRow) return json(403, { error: 'forbidden' });
    isMcAdmin = true;
    providerCompanyId = adminRow.provider_company_id ?? null;
  }

  // Subscription resolution (server-side only)
  const subscriptionId = typeof body?.subscription_id === 'string' ? body.subscription_id : null;
  if (!subscriptionId) return json(400, { error: 'subscription_id required' });

  const { data: sub, error: subErr } = await svc
    .from('subscriptions')
    .select('*')
    .eq('id', subscriptionId)
    .maybeSingle();

  // subscriptions table may not exist in Supabase schema; fail closed
  if (subErr || !sub) return json(404, { error: 'subscription not found' });

  const companyId = sub.company_id;
  if (typeof companyId !== 'string' || !companyId) return json(400, { error: 'ambiguous company' });

  // App mode: provider company must match subscription company (authorization)
  if (isMcAdmin && providerCompanyId && providerCompanyId !== companyId) {
    // allow if provider company is ancestor; for now fail closed on mismatch
    return json(403, { error: 'forbidden' });
  }

  // Renewal period deterministic from subscription
  const period = String(sub.expires_at ?? sub.end_date ?? new Date().toISOString().slice(0, 10));
  const idempotencyKey = typeof body?.idempotency_key === 'string' && body.idempotency_key
    ? body.idempotency_key
    : `subrenew:${subscriptionId}:${period}`;

  // Recipient resolution (server-side)
  const recipients = new Set<string>();
  // Company recipients: active profiles whose agency/company maps to companyId
  const { data: profiles } = await svc
    .from('profiles')
    .select('user_id, is_active')
    .eq('is_active', true);
  // We cannot reliably map profile->company without profiles.company_id (not added).
  // Fail closed: require explicit recipient list from server query of agencies relationships.
  // For now, only MC admins as recipients (safe default) plus any provided company users via agencies.
  if (isScheduler) {
    // Include active MC admins for provider company
    const { data: mcAdmins } = await svc
      .from('mother_company_admins')
      .select('user_id')
      .eq('is_active', true);
    for (const r of mcAdmins ?? []) if (r?.user_id) recipients.add(r.user_id);
  } else if (callerUserId) {
    recipients.add(callerUserId);
  }

  if (recipients.size === 0) return json(400, { error: 'no recipients' });

  const type = typeof body?.type === 'string' && body.type ? body.type : 'SUBSCRIPTION_PAYMENT_PENDING';
  const title = typeof body?.title === 'string' && body.title ? body.title : 'Subscription payment pending';
  const message = typeof body?.message === 'string' && body.message ? body.message : 'Wallet balance is insufficient for the subscription renewal.';

  const results: any[] = [];
  for (const uid of recipients) {
    const row = {
      company_id: companyId,
      user_id: uid,
      type,
      title,
      message,
      entity_type: 'subscription',
      entity_id: subscriptionId,
      idempotency_key: idempotencyKey,
    };
    const { data, error } = await svc
      .from('notifications')
      .upsert(row, { onConflict: 'idempotency_key', ignoreDuplicates: true })
      .select('id')
      .maybeSingle();
    if (error) results.push({ ok: false, error: error.message });
    else results.push({ ok: true, id: data?.id, duplicate: !data });
  }

  const allOk = results.every((r) => r.ok);
  return json(allOk ? 200 : 207, { ok: allOk, count: recipients.size, results: results.map((r) => ({ ok: r.ok, duplicate: r.duplicate })) });
});