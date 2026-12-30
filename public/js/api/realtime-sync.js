// SUPABASE REALTIME — Push-Based WebSocket Sync Client (Frontend)
//
// Connects the Electron desktop frontend directly to Supabase Realtime WebSocket
// using the anon key and the authenticated user's JWT (RLS-respecting).
// Delivers INSERT/UPDATE/DELETE events immediately — no polling delay.
//
// Fallback: 10s polling via GET /api/sync/changes when WebSocket is disconnected.
//
// Lifecycle:
//   RealtimeSync.start()  — after session validation (crm_token in localStorage)
//   RealtimeSync.stop()   — on logout
//   Page modules register/unregister handlers via RealtimeSync.register(table, cb)
//   Same lifecycle as SyncClient, so page modules do NOT need to change.
//
// Design:
//   - WebSocket push is PRIMARY: events delivered as soon as they arrive
//   - Polling is FALLBACK: only used when WebSocket is disconnected
//   - Dedup: per-table last-event timestamp prevents double-delivery between
//     WS events and polling events
//   - 6 tables: agencies, agency_administrators, agency_status_history,
//     customer_tenant_agencies, profiles, subscriptions
//   - On logout: disconnect channels, stop polling, clear state

(function () {
  'use strict';

  const POLL_INTERVAL_MS = 10000;
  const TRACKED_TABLES = [
    'agencies',
    'agency_administrators',
    'agency_status_history',
    'customer_tenant_agencies',
    'profiles',
    'subscriptions',
  ];
  const SUPABASE_URL = window.SUPABASE_URL || '';
  const SUPABASE_ANON_KEY = window.SUPABASE_ANON_KEY || '';

  let supabase = null;
  let channels = new Map(); // table -> channel
  let channelStatus = new Map(); // table -> 'subscribed' | 'connecting' | 'error'
  let realtimeConnected = false;
  let pollTimer = null;
  let wsTimer = null;
  let running = false;
  let handlers = new Map(); // table -> Set<callback>
  let lastEventAt = {}; // table -> server-side timestamp of last delivered event

  function getJwt() {
    return localStorage.getItem('crm_token');
  }

  function dispatch(table, payload, source) {
    const set = handlers.get(table);
    if (!set || set.size === 0) return;
    const evt = { table, payload, source, timestamp: Date.now() };
    const event = new CustomEvent('sync:change:' + table, { detail: evt });
    window.dispatchEvent(event);
    set.forEach((cb) => {
      try { cb(evt); } catch { /* handler errors are non-fatal */ }
    });
  }

  function dedupKey(table, eventType, record) {
    const id = record && record.id !== undefined ? record.id : 'unknown';
    return table + ':' + eventType + ':' + id;
  }

  function makeSupabaseClient() {
    if (typeof window.supabase === 'undefined') return null;
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
    try {
      return window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });
    } catch (e) {
      console.warn('[realtime-sync] failed to create supabase client:', e.message);
      return null;
    }
  }

  function subscribeChannel(table) {
    if (!supabase || !running) return;
    if (channels.has(table)) return; // prevent duplicate subscriptions

    const jwt = getJwt();
    if (!jwt) return;

    // Set the user's JWT so Realtime enforces RLS server-side
    try {
      supabase.realtime.setAuth(jwt);
    } catch (e) {
      console.warn('[realtime-sync] setAuth failed for', table, e.message);
      return;
    }

    const channel = supabase.channel('rt-' + table);
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table },
      (payload) => {
        const now = Date.now();
        // Dedup: same record+event within 5 seconds
        const key = dedupKey(table, payload.eventType, payload.new || payload.old);
        if (channel.__dedup && channel.__dedup.get(key) && now - channel.__dedup.get(key) < 5000) return;
        if (!channel.__dedup) channel.__dedup = new Map();
        channel.__dedup.set(key, now);
        if (channel.__dedup.size > 500) {
          for (const [k, ts] of channel.__dedup) {
            if (now - ts > 60000) channel.__dedup.delete(k);
          }
        }
console.log('[realtime-sync] WS event received:', table, payload.eventType, 'id=', (payload.new || payload.old || {}).id);
        const evt = {
          table,
          eventType: payload.eventType,
          record: payload.new || payload.old,
          oldRecord: payload.old && payload.eventType === 'UPDATE' ? payload.old : null,
          timestamp: payload.commit_timestamp || new Date(now).toISOString(),
          raw: payload,
        };
        // Mark last event time for dedup with polling. Use the server commit
        // timestamp so client/server clocks don't cause duplicates.
        const commitTs = payload.commit_timestamp ? new Date(payload.commit_timestamp).getTime() : now;
        if (!Number.isNaN(commitTs)) lastEventAt[table] = Math.max(lastEventAt[table] || 0, commitTs);
        dispatch(table, evt, 'websocket');
      },
    );

    channel.subscribe((status) => {
      console.log('[realtime-sync] channel', table, 'status:', status);
      if (status === 'SUBSCRIBED') {
        channelStatus.set(table, 'subscribed');
        realtimeConnected = true;
        ensurePolling();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        channelStatus.set(table, 'error');
        realtimeConnected = false;
        channels.delete(table);
        // Fallback: poll this table now to catch missed changes
        pollSingleTable(table);
        ensurePolling();
      }
    });

    channels.set(table, channel);
  }

  function pollSingleTable(table) {
    if (!running) return;
    if (!getJwt()) return;
    window.API.get('/api/sync/changes', {}, { silent: true })
      .then((result) => {
        const data = (result && result.data) || result || {};
        const ts = data.lastChangeByTable && data.lastChangeByTable[table];
        if (ts === null || ts === undefined) return;
        const tsNum = typeof ts === 'string' ? new Date(ts).getTime() : Number(ts);
        if (Number.isNaN(tsNum)) return;
        // Skip if we have a recent WS event for this table
        if (lastEventAt[table] && lastEventAt[table] >= tsNum) return;
        lastEventAt[table] = tsNum;
        dispatchPoll(table, { timestamp: tsNum, serverTime: data.serverTime });
      })
      .catch(() => { /* non-fatal */ });
  }

  function pollAll() {
    if (!running) return;
    if (!getJwt()) return;
    window.API.get('/api/sync/changes', {}, { silent: true })
      .then((result) => {
        const data = (result && result.data) || result || {};
        const byTable = data.lastChangeByTable || {};
        for (const table of TRACKED_TABLES) {
          const serverTs = byTable[table];
          if (serverTs === null || serverTs === undefined) continue;
          const tsNum = typeof serverTs === 'string' ? new Date(serverTs).getTime() : Number(serverTs);
          if (Number.isNaN(tsNum)) continue;
          // Skip if we have a recent WS event for this table
          if (lastEventAt[table] && lastEventAt[table] >= tsNum) continue;
          lastEventAt[table] = tsNum;
          dispatchPoll(table, { timestamp: tsNum, serverTime: data.serverTime });
        }
      })
      .catch(() => { /* non-fatal */ });
  }

  function dispatchPoll(table, payload) {
    const set = handlers.get(table);
    if (!set || set.size === 0) return;
    const evt = { table, payload, source: 'poll', timestamp: Date.now() };
    const event = new CustomEvent('sync:change:' + table, { detail: evt });
    window.dispatchEvent(event);
    set.forEach((cb) => {
      try { cb(evt); } catch { /* handler errors are non-fatal */ }
    });
  }

  function anyUnhealthy() {
    for (const table of TRACKED_TABLES) {
      if (channelStatus.get(table) !== 'subscribed') return true;
    }
    return false;
  }

  function startPolling() {
    if (pollTimer) return;
    console.log('[realtime-sync] polling fallback ACTIVATED (10s)');
    pollTimer = window.setInterval(pollAll, POLL_INTERVAL_MS);
    pollAll();
  }

  function stopPolling() {
    if (pollTimer) {
      console.log('[realtime-sync] polling fallback STOPPED (WebSocket healthy)');
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Polling is the FALLBACK: only run when at least one table is not
  // actively subscribed over WebSocket. When every channel is SUBSCRIBED the
  // 10s poll is stopped entirely so push delivery has no polling delay.
  function ensurePolling() {
    if (!running) return;
    if (!supabase) {
      // No Supabase client available: polling is the only transport.
      startPolling();
      return;
    }
    if (anyUnhealthy()) startPolling();
    else stopPolling();
  }

  function start() {
    if (running) return;
    running = true;

    if (!supabase) {
      supabase = makeSupabaseClient();
    }

    if (!supabase) {
      // No supabase-js loaded or no credentials — polling only
      startPolling();
      return;
    }

    // Set auth token before subscribing
    const jwt = getJwt();
    if (jwt) {
      try { supabase.realtime.setAuth(jwt); } catch (e) { /* non-fatal */ }
    }

    // Subscribe to all 6 tables via WebSocket
    for (const table of TRACKED_TABLES) {
      channelStatus.set(table, 'connecting');
      subscribeChannel(table);
    }

    // Catch up immediately once, then keep polling only for channels that
    // are not actively subscribed (WS disconnected/error).
    ensurePolling();

    // Detect global WebSocket disconnection — mark all tables unhealthy so
    // the fallback poll resumes until channels rejoin and SUBSCRIBED.
    wsTimer = window.setInterval(() => {
      if (!running) return;
      if (supabase && supabase.realtime && !supabase.realtime.isConnected()) {
        console.log('[realtime-sync] WebSocket disconnected — switching to polling fallback');
        for (const table of TRACKED_TABLES) channelStatus.set(table, 'error');
        realtimeConnected = false;
        ensurePolling();
      }
    }, 3000);
  }

  function stop() {
    running = false;
    if (pollTimer) { window.clearInterval(pollTimer); pollTimer = null; }
    if (wsTimer) { window.clearInterval(wsTimer); wsTimer = null; }

    if (supabase) {
      for (const channel of channels.values()) {
        try { channel.unsubscribe(); } catch { /* non-fatal */ }
      }
      channels.clear();
      channelStatus.clear();
      try { supabase.realtime.disconnect(); } catch { /* non-fatal */ }
      supabase = null;
    }
    realtimeConnected = false;
    lastEventAt = {};
  }

  function register(table, handler) {
    if (!handlers.has(table)) handlers.set(table, new Set());
    handlers.get(table).add(handler);
  }

  function unregister(table, handler) {
    const set = handlers.get(table);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) handlers.delete(table);
  }

  function isRunning() {
    return running;
  }

  function isRealtimeConnected() {
    return realtimeConnected;
  }

  window.RealtimeSync = {
    start,
    stop,
    register,
    unregister,
    isRunning,
    isRealtimeConnected,
    TRACKED_TABLES,
  };

  // Backward-compatible alias: page modules call SyncClient, but it delegates
  // to RealtimeSync. The old polling-only implementation is replaced entirely.
  window.SyncClient = {
    start: () => { window.RealtimeSync.start(); },
    stop: () => { window.RealtimeSync.stop(); },
    register: (table, handler) => { window.RealtimeSync.register(table, handler); },
    unregister: (table, handler) => { window.RealtimeSync.unregister(table, handler); },
    isRunning: () => window.RealtimeSync.isRunning(),
    TRACKED_TABLES,
  };
})();
