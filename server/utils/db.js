const { getConnectionManager } = require('../database/connectionManager');

// T-05: Use connection manager for HTTP connection (default owner)
let _httpConn = null;

function getConn() {
  if (!_httpConn) {
    const manager = getConnectionManager();
    _httpConn = manager.getHttpConnection();
  }
  return _httpConn;
}

const getConnection = getConn;

/**
 * Return the HTTP connection without creating one.
 * Returns the existing cache only, or null when nothing has connected yet.
 */
function _peekCachedConnection() {
  return _httpConn || null;
}

/**
 * Close the HTTP cached connection (used by backup/restore to unlock the db file).
 * This only closes the HTTP connection, not worker connections.
 */
function _closeCachedConnection() {
  if (_httpConn) {
    try {
      const manager = getConnectionManager();
      manager.closeConnection('http');
    } catch { /* already closed */ }
    _httpConn = null;
  }
}

/**
 * T-05: Get a dedicated connection for a specific worker.
 * Each worker gets its own isolated connection.
 */
function getWorkerConnection(workerName) {
  const manager = getConnectionManager();
  return manager.getConnection(workerName);
}

/**
 * T-05: Close a specific worker connection.
 */
function closeWorkerConnection(workerName) {
  const manager = getConnectionManager();
  manager.closeConnection(workerName);
}

/**
 * T-05: Get connection manager status for monitoring.
 */
function getConnectionStatus() {
  const manager = getConnectionManager();
  return manager.getStatus();
}

/**
 * T-05: Close all connections (for graceful shutdown).
 */
async function closeAllConnections() {
  const manager = getConnectionManager();
  await manager.closeAll();
  _httpConn = null;
}

module.exports = {
  getConn,
  getConnection,
  _closeCachedConnection,
  _peekCachedConnection,
  getWorkerConnection,
  closeWorkerConnection,
  getConnectionStatus,
  closeAllConnections,
};