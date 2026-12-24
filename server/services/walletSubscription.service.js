const { AuthorizationError, NotFoundError, AppError } = require('../utils/errors');

class WalletSubscriptionService {
  constructor(db) {
    // T-05: Accept optional db for connection isolation (not used by this service, which uses Supabase only)
    // but kept for API compatibility with workers that pass their dedicated connection
    this._db = db;
  }

  _supabaseClient(caller) {
    // Create an RLS-scoped Supabase client using the user's token
    const { getUserAccessToken } = require('../auth/userTokenProvider');
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
    // getUserAccessToken is async; caller must await. This is a sync helper
    // that returns the config; actual client creation is async in methods.
    return { getUserAccessToken, getSupabaseUrl, getAnonKey, supabaseCreateClient };
  }

  async _getClient() {
    const { getUserAccessToken } = require('../auth/userTokenProvider');
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
    const token = await getUserAccessToken();
    if (!token) throw new AuthorizationError('Supabase access token unavailable.');
    const url = getSupabaseUrl();
    const key = getAnonKey();
    if (!url || !key) throw new AuthorizationError('Supabase not configured.');
    return supabaseCreateClient(url, key, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  async _getServiceClient() {
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
    const url = getSupabaseUrl();
    const key = getAnonKey();
    if (!url || !key) throw new AuthorizationError('Supabase not configured.');
    return supabaseCreateClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  caller(identity) {
    const session = (identity && typeof identity === 'object' && identity.hierarchyRole !== undefined)
      ? identity
      : null;
    if (!session) throw new AuthorizationError('An active account is required.');
    const caller = {
      role: session.hierarchyRole,
      localUserId: session.userId || session.user_id,
      localCompanyId: session.companyId || session.company_id,
      localAgencyId: session.agencyId || session.agency_id,
      walletScope: session.walletScope || null,
    };
    if (caller.role !== 'platform' && (!caller.walletScope || !caller.walletScope.ok)) {
      throw new AuthorizationError('Supabase wallet scope unavailable.');
    }
    return caller;
  }

  agencyScope(agencyId, caller) {
    if (caller && caller.walletScope && caller.walletScope.ok) {
      return [...(caller.walletScope.visibleAgencyIds || [])];
    }
    return [];
  }

  accountInfo(companyId, caller) {
    if (!caller || !caller.walletScope || !caller.walletScope.ok) {
      throw new AuthorizationError('Supabase wallet scope unavailable.');
    }
    const info = caller.walletScope.accountInfoMap.get(companyId);
    if (!info) throw new NotFoundError('Account', companyId);
    return info;
  }

  accessibleCompanyIds(caller) {
    if (!caller || !caller.walletScope || !caller.walletScope.ok) {
      throw new AuthorizationError('Supabase wallet scope unavailable.');
    }
    return [...(caller.walletScope.accessibleCompanyIds || [])];
  }

  // ============================================================
  // WALLET METHODS
  // ============================================================

  async listWallets(userId) {
    const caller = this.caller(userId);
    const ids = this.accessibleCompanyIds(caller);
    if (!ids.length) return { wallets: [], transactions: [] };
    const client = await this._getClient();

    // Fetch wallets from Supabase
    const { data: walletRows, error: wErr } = await client
      .from('wallets')
      .select('company_id, balance_minor, currency, updated_at')
      .in('company_id', ids);
    if (wErr) throw new AppError('Failed to fetch wallets: ' + wErr.message, 'DB_ERROR', 500);

    const walletByCompany = new Map((walletRows || []).map((w) => [w.company_id, w]));

    const wallets = ids.map((companyId) => {
      const info = this.accountInfo(companyId, caller);
      const wallet = walletByCompany.get(companyId);
      const balanceMinor = wallet ? wallet.balance_minor : 0;
      return {
        companyId: companyId,
        accountName: info.name,
        type: info.type,
        balanceMinor: balanceMinor,
        balance: balanceMinor / 100,
        currency: wallet ? wallet.currency : 'INR',
        updatedAt: wallet ? wallet.updated_at : null,
        agencyId: info.agencyId,
        status: info.status,
      };
    });

    // Fetch transactions
    const { data: txRows, error: tErr } = await client
      .from('wallet_transactions')
      .select('*')
      .in('receiver_company_id', ids)
      .order('created_at', { ascending: false });
    if (tErr) throw new AppError('Failed to fetch transactions: ' + tErr.message, 'DB_ERROR', 500);

    const transactions = (txRows || []).map((t) => ({
      ...t,
      amount: t.amount_minor / 100,
      senderPreviousBalance: t.sender_previous_minor == null ? null : t.sender_previous_minor / 100,
      senderUpdatedBalance: t.sender_updated_minor == null ? null : t.sender_updated_minor / 100,
      receiverPreviousBalance: t.receiver_previous_minor / 100,
      receiverUpdatedBalance: t.receiver_updated_minor / 100,
    }));

    return { wallets, transactions };
  }

  async walletDetails(userId, companyId) {
    const caller = this.caller(userId);
    this.assertCanSee(caller, companyId);
    const client = await this._getClient();

    const { data: wallet, error: wErr } = await client
      .from('wallets')
      .select('*')
      .eq('company_id', companyId)
      .maybeSingle();
    if (wErr) throw new AppError('Failed to fetch wallet: ' + wErr.message, 'DB_ERROR', 500);

    const info = this.accountInfo(companyId, caller);
    const balanceMinor = wallet ? wallet.balance_minor : 0;

    const { data: txRows, error: tErr } = await client
      .from('wallet_transactions')
      .select('*')
      .or(`receiver_company_id.eq.${companyId},sender_company_id.eq.${companyId}`)
      .order('created_at', { ascending: false });
    if (tErr) throw new AppError('Failed to fetch transactions: ' + tErr.message, 'DB_ERROR', 500);

    const transactions = (txRows || []).map((t) => ({
      ...t,
      amount: t.amount_minor / 100,
    }));

    return {
      wallet: {
        ...(wallet || { company_id: companyId, balance_minor: 0, currency: 'INR', updated_at: null }),
        ...info,
        balance: balanceMinor / 100,
      },
      transactions,
    };
  }

  async credit(userId, targetCompanyId, amount, idempotencyKey, description) {
    const caller = this.caller(userId);
    const target = this.accountInfo(targetCompanyId, caller);
    this.assertCanSee(caller, targetCompanyId);
    const client = await this._getClient();

    const amountMinor = Math.round(Number(amount) * 100);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) throw new AppError('Amount must be positive.', 'INVALID_AMOUNT', 400);

    const senderCompanyId = caller.role === 'platform' ? caller.localCompanyId : null;
    const senderAccountType = caller.role === 'platform' ? 'platform_treasury' : (caller.role || 'platform');
    const idempKey = idempotencyKey || `credit:${Date.now()}:${Math.random()}`;
    const requestHash = require('crypto').createHash('sha256').update(JSON.stringify({ targetCompanyId, amountMinor, description })).digest('hex');

    const { data, error } = await client.rpc('credit_wallet', {
      p_sender_company_id: senderCompanyId,
      p_target_company_id: targetCompanyId,
      p_amount_minor: amountMinor,
      p_idempotency_key: idempKey,
      p_request_hash: requestHash,
      p_description: description || null,
      p_sender_account_type: senderAccountType,
      p_receiver_account_type: target.type || 'customer_tenant',
      p_created_by: caller.localUserId || null,
    });

    if (error) throw new AppError('Credit failed: ' + error.message, 'DB_ERROR', 500);
    if (data && data.error) throw new AppError(data.message || data.error, data.error, 409);

    return {
      ok: true,
      transactionId: data.transaction_id,
      senderBalance: data.sender_balance,
      recipientBalance: data.recipient_balance,
    };
  }

  assertCanSee(caller, companyId) {
    if (!this.accessibleCompanyIds(caller).includes(companyId)) {
      throw new AuthorizationError('Access denied to company: ' + companyId);
    }
  }

  // ============================================================
  // SUBSCRIPTION PLAN METHODS
  // ============================================================

  async plans() {
    const client = await this._getClient();
    const { data, error } = await client
      .from('subscription_plans')
      .select('*')
      .order('created_at', { ascending: true });
    if (error) throw new AppError('Failed to fetch plans: ' + error.message, 'DB_ERROR', 500);
    return (data || []).map((p) => ({
      ...p,
      active: p.active === true || p.active === 1,
      auto_renew: p.auto_renew === true || p.auto_renew === 1,
    }));
  }

  async ownPlans(userId) {
    const caller = this.caller(userId);
    const client = await this._getClient();
    const accountType = caller.role === 'platform' ? null : caller.role;
    let query = client.from('subscription_plans').select('*').eq('active', true);
    if (accountType) query = query.eq('account_type', accountType);
    const { data, error } = await query.order('created_at', { ascending: true });
    if (error) throw new AppError('Failed to fetch plans: ' + error.message, 'DB_ERROR', 500);
    return (data || []).map((p) => ({
      ...p,
      active: p.active === true || p.active === 1,
      auto_renew: p.auto_renew === true || p.auto_renew === 1,
    }));
  }

  async createPlan(userId, body) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();
    const id = 'plan_' + require('crypto').randomUUID();
    const { data, error } = await client
      .from('subscription_plans')
      .insert({
        id,
        name: body.name,
        account_type: body.accountType,
        price_minor: Math.round(Number(body.price) * 100),
        duration_days: body.durationDays || (body.durationValue || 1) * (body.durationUnit === 'month' ? 30 : body.durationUnit === 'year' ? 365 : 1),
        active: body.active !== false,
        auto_renew: body.autoRenew !== false,
        description: body.description || null,
        created_by: caller.localUserId || null,
        duration_unit: body.durationUnit || 'day',
        duration_value: body.durationValue || 1,
      })
      .select()
      .single();
    if (error) throw new AppError('Failed to create plan: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async updatePlan(userId, planId, body) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();
    const updates = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.price !== undefined) updates.price_minor = Math.round(Number(body.price) * 100);
    if (body.active !== undefined) updates.active = body.active;
    if (body.autoRenew !== undefined) updates.auto_renew = body.autoRenew;
    if (body.description !== undefined) updates.description = body.description;
    const { data, error } = await client
      .from('subscription_plans')
      .update(updates)
      .eq('id', planId)
      .select()
      .single();
    if (error) throw new AppError('Failed to update plan: ' + error.message, 'DB_ERROR', 500);
    if (!data) throw new NotFoundError('Plan', planId);
    return data;
  }

  // ============================================================
  // SUBSCRIPTION METHODS
  // ============================================================

  async subscriptions() {
    const client = await this._getClient();
    const { data, error } = await client
      .from('subscriptions')
      .select('*, companies(name)')
      .order('created_at', { ascending: true });
    if (error) throw new AppError('Failed to fetch subscriptions: ' + error.message, 'DB_ERROR', 500);
    return (data || []).map((s) => ({
      ...s,
      account_name: s.companies?.name || s.company_id,
    }));
  }

  async subscriptionDetails(userId, companyId) {
    const caller = this.caller(userId);
    this.assertCanSee(caller, companyId);
    const client = await this._getClient();
    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sErr) throw new AppError('Failed to fetch subscription: ' + sErr.message, 'DB_ERROR', 500);
    if (!sub) return null;

    const { data: plan } = await client
      .from('subscription_plans')
      .select('*')
      .eq('id', sub.plan_id)
      .maybeSingle();

    const { data: webhook } = await client
      .from('payment_webhook_events')
      .select('provider_payment_id')
      .eq('subscription_id', sub.id)
      .order('processed_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    return {
      ...sub,
      plan: plan || null,
      latest_provider_payment_id: webhook?.provider_payment_id || null,
    };
  }

  async ownSubscription(userId) {
    const caller = this.caller(userId);
    const companyId = caller.localCompanyId;
    if (!companyId) return null;
    const client = await this._getClient();
    const { data: sub, error } = await client
      .from('subscriptions')
      .select('*')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new AppError('Failed to fetch subscription: ' + error.message, 'DB_ERROR', 500);
    if (!sub) return null;

    const { data: renewals } = await client
      .from('subscription_renewal_attempts')
      .select('*')
      .eq('company_id', companyId)
      .order('attempted_at', { ascending: false })
      .limit(20);

    return { subscription: sub, renewals: renewals || [] };
  }

  async createOwnPendingSubscription(userId, planId) {
    const caller = this.caller(userId);
    const companyId = caller.localCompanyId;
    if (!companyId) throw new AppError('No company assigned.', 'NO_COMPANY', 400);
    const client = await this._getClient();

    const { data: plan, error: pErr } = await client
      .from('subscription_plans')
      .select('*')
      .eq('id', planId)
      .eq('active', true)
      .maybeSingle();
    if (pErr || !plan) throw new NotFoundError('Plan', planId);

    const id = 'sub_' + require('crypto').randomUUID();
    const { data, error } = await client
      .from('subscriptions')
      .insert({
        id,
        company_id: companyId,
        account_type: plan.account_type,
        plan_id: plan.id,
        plan_name: plan.name,
        amount_minor: plan.price_minor,
        duration_days: plan.duration_days,
        starts_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + plan.duration_days * 86400000).toISOString(),
        status: 'PENDING',
        payment_status: 'PENDING',
        auto_renew: plan.auto_renew,
        assigned_by: caller.localUserId || null,
        duration_unit: plan.duration_unit,
        duration_value: plan.duration_value,
        end_date: new Date(Date.now() + plan.duration_days * 86400000).toISOString(),
      })
      .select()
      .single();
    if (error) throw new AppError('Failed to create subscription: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async assignSubscription(userId, companyId, body) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    this.assertCanSee(caller, companyId);
    const client = await this._getClient();

    const { data: plan, error: pErr } = await client
      .from('subscription_plans')
      .select('*')
      .eq('id', body.planId)
      .eq('active', true)
      .maybeSingle();
    if (pErr || !plan) throw new NotFoundError('Plan', body.planId);

    const info = this.accountInfo(companyId, caller);
    const id = 'sub_' + require('crypto').randomUUID();
    const { data, error } = await client
      .from('subscriptions')
      .insert({
        id,
        company_id: companyId,
        account_type: info.type === 'platform' ? 'agency' : (info.type || 'customer_tenant'),
        plan_id: plan.id,
        plan_name: plan.name,
        amount_minor: plan.price_minor,
        duration_days: plan.duration_days,
        starts_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + plan.duration_days * 86400000).toISOString(),
        status: 'PENDING',
        payment_status: 'PENDING',
        auto_renew: plan.auto_renew,
        assigned_by: caller.localUserId || null,
        duration_unit: plan.duration_unit,
        duration_value: plan.duration_value,
        end_date: new Date(Date.now() + plan.duration_days * 86400000).toISOString(),
      })
      .select()
      .single();
    if (error) throw new AppError('Failed to assign subscription: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async updateSubscription(userId, subscriptionId, body) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();

    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('id', subscriptionId)
      .maybeSingle();
    if (sErr || !sub) throw new NotFoundError('Subscription', subscriptionId);

    const updates = {};
    if (body.autoRenew !== undefined) updates.auto_renew = body.autoRenew;
    if (body.status !== undefined && body.status !== 'ACTIVE') updates.status = body.status;
    // Block manual ACTIVE/end-date changes per existing business rule

    const { data, error } = await client
      .from('subscriptions')
      .update(updates)
      .eq('id', subscriptionId)
      .select()
      .single();
    if (error) throw new AppError('Failed to update subscription: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async deleteSubscription(userId, subscriptionId) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();

    // Check for references
    const { data: wtx } = await client
      .from('wallet_transactions')
      .select('id')
      .eq('subscription_id', subscriptionId)
      .limit(1);
    if (wtx && wtx.length > 0) throw new AppError('Cannot delete subscription with wallet transactions.', 'HAS_REFERENCES', 409);

    const { data: pwe } = await client
      .from('payment_webhook_events')
      .select('id')
      .eq('subscription_id', subscriptionId)
      .limit(1);
    if (pwe && pwe.length > 0) throw new AppError('Cannot delete subscription with payment events.', 'HAS_REFERENCES', 409);

    const { error } = await client
      .from('subscriptions')
      .delete()
      .eq('id', subscriptionId);
    if (error) throw new AppError('Failed to delete subscription: ' + error.message, 'DB_ERROR', 500);
    return { ok: true };
  }

  async manuallyExtendSubscription(userId, subscriptionId, days) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();

    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('id', subscriptionId)
      .maybeSingle();
    if (sErr || !sub) throw new NotFoundError('Subscription', subscriptionId);

    const currentEnd = new Date(sub.end_date || sub.expires_at);
    const newEnd = new Date(currentEnd.getTime() + days * 86400000);

    const { data, error } = await client
      .from('subscriptions')
      .update({ expires_at: newEnd.toISOString(), end_date: newEnd.toISOString(), updated_at: new Date().toISOString() })
      .eq('id', subscriptionId)
      .select()
      .single();
    if (error) throw new AppError('Failed to extend subscription: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async manuallyChangeSubscriptionStatus(userId, subscriptionId, status) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();

    const { data, error } = await client
      .from('subscriptions')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', subscriptionId)
      .select()
      .single();
    if (error) throw new AppError('Failed to change status: ' + error.message, 'DB_ERROR', 500);
    if (!data) throw new NotFoundError('Subscription', subscriptionId);
    return data;
  }

  // ============================================================
  // PAYMENT METHODS
  // ============================================================

  async payOwnSubscription(userId) {
    const caller = this.caller(userId);
    const companyId = caller.localCompanyId;
    if (!companyId) throw new AppError('No company assigned.', 'NO_COMPANY', 400);
    const client = await this._getClient();

    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sErr || !sub) throw new NotFoundError('Subscription', companyId);
    // PHASE 3 UI FIX: the actual unpaid marker is payment_status, not status.
    // The MC assign flow can leave a subscription status=ACTIVE while the ₹
    // payment never happened (payment_status PENDING) — that mixed state made
    // the Wallet page hide the pay button and this endpoint return 409. The
    // atomic RPC remains the ONLY writer of ACTIVE/PAID, after a successful
    // debit; we merely widen the eligibility check to the real unpaid marker.
    const unpaid = sub.status === 'PENDING'
      || (String(sub.payment_status || '').toUpperCase() === 'PENDING'
        && !['CANCELLED', 'EXPIRED'].includes(String(sub.status || '').toUpperCase()));
    if (!unpaid) throw new AppError('Subscription is not pending payment.', 'NOT_PENDING', 409);

    const idempKey = `wallet-subscription:${sub.id}:${sub.end_date || sub.expires_at}`;

    const { data, error } = await client.rpc('pay_subscription_from_wallet', {
      p_company_id: companyId,
      p_subscription_id: sub.id,
      p_amount_minor: sub.amount_minor,
      p_idempotency_key: idempKey,
      p_request_hash: require('crypto').createHash('sha256').update(idempKey).digest('hex'),
      p_created_by: caller.localUserId || null,
    });

    if (error) throw new AppError('Payment failed: ' + error.message, 'DB_ERROR', 500);
    if (data && data.error) throw new AppError(data.message || data.error, data.error, 409);

    return { ok: true, ...data };
  }

  async processProviderPayment(event) {
    const providerPaymentId = String(event.providerPaymentId || event.paymentId || '').trim();
    const companyId = String(event.companyId || '').trim();
    const subscriptionId = String(event.subscriptionId || '').trim();
    const paymentStatus = String(event.status || '').toLowerCase();
    if (!providerPaymentId || providerPaymentId.length > 200 || !companyId || !subscriptionId || !['paid','succeeded','success'].includes(paymentStatus)) {
      throw new AppError('A successful payment ID, company ID, and subscription ID are required.', 'VALIDATION_ERROR', 400);
    }
    const amountMinor = event.amountMinor == null ? Math.round(Number(event.amount) * 100) : Number(event.amountMinor);
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw new AppError('A valid payment amount is required.', 'VALIDATION_ERROR', 400);
    const currency = String(event.currency || 'INR').toUpperCase();
    if (currency !== 'INR') throw new AppError('Unsupported payment currency.', 'VALIDATION_ERROR', 400);

    const client = await this._getServiceClient();
    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('id', subscriptionId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (sErr || !sub) throw new NotFoundError('Matching subscription', subscriptionId);
    if (sub.amount_minor !== amountMinor) throw new AppError('Payment amount does not match the subscription amount.', 'VALIDATION_ERROR', 400);
    if (sub.status === 'CANCELLED') throw new AppError('Cancelled subscriptions cannot be activated by payment.', 'VALIDATION_ERROR', 400);

    const { data, error } = await client.rpc('process_provider_payment', {
      p_provider_payment_id: providerPaymentId,
      p_company_id: companyId,
      p_subscription_id: subscriptionId,
      p_amount_minor: amountMinor,
      p_currency: currency,
      p_subscription_end_date: sub.end_date || sub.expires_at,
      p_created_by: null,
    });

    if (error) throw new AppError('Provider payment failed: ' + error.message, 'DB_ERROR', 500);
    if (data && data.error) throw new AppError(data.message || data.error, data.error, 409);
    return { duplicate: data.duplicate || false, providerPaymentId, transactionId: data.transaction_id, subscriptionId, status: 'ACTIVE', endDate: data.subscription_end_date, walletBalanceMinor: data.wallet_balance };
  }

  async processProviderRefund(event) {
    const providerPaymentId = String(event.providerPaymentId || event.paymentId || '').trim();
    if (!providerPaymentId) throw new AppError('A provider payment ID is required for a refund.', 'VALIDATION_ERROR', 400);

    const client = await this._getServiceClient();
    const { data, error } = await client.rpc('process_provider_refund', {
      p_provider_payment_id: providerPaymentId,
      p_company_id: event.companyId || '',
      p_subscription_id: event.subscriptionId || '',
      p_amount_minor: event.amountMinor || 0,
      p_created_by: null,
    });

    if (error) throw new AppError('Provider refund failed: ' + error.message, 'DB_ERROR', 500);
    if (data && data.error) throw new AppError(data.message || data.error, data.error, 409);
    return { duplicate: data.duplicate || false, providerPaymentId, status: 'REFUNDED', walletBalanceMinor: data.wallet_balance };
  }

  // ============================================================
  // RENEWAL METHODS
  // ============================================================

  async renewOne(userId, subscriptionId) {
    const caller = this.caller(userId);
    if (caller.role !== 'platform') throw new AuthorizationError('Platform role required.');
    const client = await this._getClient();

    const { data: sub, error: sErr } = await client
      .from('subscriptions')
      .select('*')
      .eq('id', subscriptionId)
      .maybeSingle();
    if (sErr || !sub) throw new NotFoundError('Subscription', subscriptionId);

    const { data, error } = await client.rpc('renew_subscription', {
      p_subscription_id: subscriptionId,
      p_company_id: sub.company_id,
      p_amount_minor: sub.amount_minor,
      p_idempotency_key: `renew:${subscriptionId}:${Date.now()}`,
      p_created_by: caller.localUserId || null,
    });

    if (error) throw new AppError('Renewal failed: ' + error.message, 'DB_ERROR', 500);
    if (data && data.error) throw new AppError(data.message || data.error, data.error, 409);
    return { ok: true, ...data };
  }

  async renewDue() {
    const client = await this._getClient();
    const { data, error } = await client.rpc('renew_due_subscriptions');
    if (error) throw new AppError('Renew due failed: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async expireDue() {
    const client = await this._getClient();
    const { data, error } = await client.rpc('expire_due_subscriptions');
    if (error) throw new AppError('Expire due failed: ' + error.message, 'DB_ERROR', 500);
    return data;
  }

  async notifyPending() {
    // Notify users about pending renewals — simplified for Supabase
    // Full implementation would query subscriptions with insufficient balance
    // and create notifications via Supabase
    return { ok: true, notified: 0 };
  }

  // ============================================================
  // AUDIT
  // ============================================================

  async audit() {
    // Audit logging — could be stored in Supabase audit_logs table
    // For now, log to console
    return { ok: true };
  }
}

module.exports = { WalletSubscriptionService };
