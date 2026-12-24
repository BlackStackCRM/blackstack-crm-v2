/**
 * Database Connection Manager — T-05: SQLite Connection Isolation
 *
 * Provides explicit connection ownership to prevent HTTP handlers and
 * background workers from sharing a single cached connection.
 *
 * Architecture:
 * - HTTP request handlers: use a dedicated connection pool (or single connection with health checks)
 * - Background workers (retry-worker, subscriptionRenewalWorker): each gets its own dedicated connection
 * - Migrations: use a separate dedicated connection
 * - Backup/restore: use a separate dedicated connection
 *
 * Each connection has:
 * - Independent lifecycle (open, validate, configure, close)
 * - Health checks and auto-reconnect
 * - WAL mode with busy_timeout = 30000ms (30s)
 * - Foreign keys enabled
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { _resolveDbPath, _OPEN_CONNECTIONS, _LIVE, _releasePath, _pathDrift, _boundDbPath, _isRebindSafe, ConnectionAdapter: BaseConnectionAdapter } = require('./connection');

// ============================================================
// Connection Adapter (extends base from connection.js)
// ============================================================

class ConnectionAdapter extends BaseConnectionAdapter {
  constructor(db, owner) {
    super(db);
    this._owner = owner; // Track who owns this connection
    this._healthy = true;
    this._lastHealthCheck = 0;
  }

  /**
   * Configure connection with SQLite pragmas (WAL mode, busy_timeout, etc.)
   * T-05: busy_timeout increased to 30000ms (30s) for better concurrency.
   */
  configure() {
    this.pragma('busy_timeout = 30000');
    this.pragma('journal_mode = WAL');
    this.pragma('synchronous = FULL');
    this.pragma('foreign_keys = ON');
  }

  /**
   * Health check: verify connection is still usable.
   * Called periodically and before critical operations.
   */
  async healthCheck() {
    const now = Date.now();
    // Don't check more than once per second
    if (now - this._lastHealthCheck < 1000) {
      return this._healthy;
    }
    this._lastHealthCheck = now;
    try {
      this.prepare('SELECT 1').get();
      this._healthy = true;
      return true;
    } catch (err) {
      console.error(`[ConnectionManager] Health check failed for ${this._owner}:`, err.message);
      this._healthy = false;
      return false;
    }
  }

  /**
   * Reconnect if connection is unhealthy.
   */
  async reconnect() {
    console.log(`[ConnectionManager] Reconnecting ${this._owner}...`);
    try {
      this.close();
      const DB_PATH = _resolveDbPath();
      const rawDb = new DatabaseSync(DB_PATH);
      const wrappedDb = new BaseConnectionAdapter(rawDb);
      // Replace internal db reference
      this._db = wrappedDb._db;
      this.configure();
      this._healthy = true;
      console.log(`[ConnectionManager] Reconnected ${this._owner} successfully`);
      return true;
    } catch (err) {
      console.error(`[ConnectionManager] Reconnect failed for ${this._owner}:`, err.message);
      this._healthy = false;
      return false;
    }
  }

  getOwner() {
    return this._owner;
  }

  isHealthy() {
    return this._healthy;
  }

  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch (err) {
        console.error(`[ConnectionManager] Error closing ${this._owner}:`, err.message);
      }
      this._db = null;
    }
  }
}

// ============================================================
// Connection Manager
// ============================================================

class ConnectionManager {
  constructor() {
    this._connections = new Map(); // owner -> ConnectionAdapter
    this._defaultOwner = 'http';
    this._shuttingDown = false;
  }

  /**
   * Get or create a connection for a specific owner.
   * Each owner gets their own dedicated connection.
   * @param {string} owner - Unique identifier for the connection owner (e.g., 'http', 'retry-worker', 'subscription-worker', 'migration', 'backup')
   * @returns {ConnectionAdapter}
   */
  getConnection(owner = this._defaultOwner) {
    if (this._shuttingDown) {
      throw new Error('Connection manager is shutting down');
    }

    let conn = this._connections.get(owner);
    if (!conn) {
      const DB_PATH = _resolveDbPath();
      const dbDir = path.dirname(DB_PATH);
      if (!fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
      }

      const rawDb = new DatabaseSync(DB_PATH);
      conn = new ConnectionAdapter(rawDb, owner);
      conn.configure();

      // Register with connection tracking from connection.js
      const rec = { db: conn, resolvedPath: path.resolve(DB_PATH) };
      _OPEN_CONNECTIONS.push(rec);
      _LIVE.add(rec);
      conn._rec = rec;

      this._connections.set(owner, conn);
      console.log(`[ConnectionManager] Created new connection for owner: ${owner}`);
    }

    // Validate connection health
    if (!conn.isHealthy()) {
      console.warn(`[ConnectionManager] Connection for ${owner} is unhealthy, attempting reconnect...`);
      conn.reconnect();
    }

    return conn;
  }

  /**
   * Get the HTTP connection (default for request handlers).
   * @returns {ConnectionAdapter}
   */
  getHttpConnection() {
    return this.getConnection('http');
  }

  /**
   * Get a dedicated connection for the retry worker.
   * @returns {ConnectionAdapter}
   */
  getRetryWorkerConnection() {
    return this.getConnection('retry-worker');
  }

  /**
   * Get a dedicated connection for the subscription renewal worker.
   * @returns {ConnectionAdapter}
   */
  getSubscriptionWorkerConnection() {
    return this.getConnection('subscription-worker');
  }

  /**
   * Get a dedicated connection for migrations.
   * @returns {ConnectionAdapter}
   */
  getMigrationConnection() {
    return this.getConnection('migration');
  }

  /**
   * Get a dedicated connection for backup/restore operations.
   * @returns {ConnectionAdapter}
   */
  getBackupConnection() {
    return this.getConnection('backup');
  }

  /**
   * Close a specific connection by owner.
   * @param {string} owner
   */
  closeConnection(owner) {
    const conn = this._connections.get(owner);
    if (conn) {
      if (conn._rec) {
        _releasePath(conn._rec);
      }
      conn.close();
      this._connections.delete(owner);
      console.log(`[ConnectionManager] Closed connection for owner: ${owner}`);
    }
  }

  /**
   * Close all connections gracefully.
   * Called during application shutdown.
   */
  async closeAll() {
    this._shuttingDown = true;
    console.log('[ConnectionManager] Closing all connections...');
    for (const [owner, conn] of this._connections.entries()) {
      try {
        if (conn._rec) {
          _releasePath(conn._rec);
        }
        conn.close();
        console.log(`[ConnectionManager] Closed connection for ${owner}`);
      } catch (err) {
        console.error(`[ConnectionManager] Error closing ${owner}:`, err.message);
      }
    }
    this._connections.clear();
    console.log('[ConnectionManager] All connections closed');
  }

  /**
   * Get status of all connections.
   * @returns {Object}
   */
  getStatus() {
    const status = {};
    for (const [owner, conn] of this._connections.entries()) {
      status[owner] = {
        healthy: conn.isHealthy(),
        owner: conn.getOwner(),
      };
    }
    return status;
  }

  /**
   * Check if a connection exists for an owner.
   * @param {string} owner
   * @returns {boolean}
   */
  hasConnection(owner) {
    return this._connections.has(owner);
  }
}

// Singleton instance
let _managerInstance = null;

function getConnectionManager() {
  if (!_managerInstance) {
    _managerInstance = new ConnectionManager();
  }
  return _managerInstance;
}

function resetConnectionManager() {
  if (_managerInstance) {
    _managerInstance.closeAll();
    _managerInstance = null;
  }
}

module.exports = {
  ConnectionManager,
  getConnectionManager,
  resetConnectionManager,
  ConnectionAdapter,
};