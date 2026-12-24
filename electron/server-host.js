/**
 * Starts the existing CRM server in-process and returns a handle with stop().
 * Reuses server/app.js — no duplicate server implementation.
 *
 * Phase 1 desktop hardening (spec §20 / audit G2+G3):
 *  - Sets BLACKSTACK_DESKTOP=1 so server/app.js binds to 127.0.0.1 ONLY.
 *  - Server/app.js handles port binding with atomic retry on EADDRINUSE.
 *  - Records the chosen port (process.env.PORT + log).
 *  - stop() relies on app.js's graceful SIGTERM shutdown (closes the
 *    http.Server, then SQLite), which now exists and is process-safe.
 */
const path = require('path');

const DESKTOP_PORT_FALLBACKS = [34567, 34568, 34569, 34570, 34571, 34572];

async function startServer({ log = console.log } = {}) {
  process.env.DEMO_MODE = process.env.DEMO_MODE || 'false';
  process.env.BLACKSTACK_DESKTOP = '1'; // server/app.js binds 127.0.0.1 only

  const requested = parseInt(process.env.PORT || '34567', 10);
  process.env.PORT = String(requested);

  // Loading server/app.js runs safe migrations and starts listening (async).
  // Port binding with EADDRINUSE retry is handled inside server/app.js.
  const appModule = require(path.join(__dirname, '../server/app'));
  log('CRM server module loaded (desktop binding 127.0.0.1, port ' + requested + ')');

  // Wait for server to actually start listening
  await new Promise((resolve, reject) => {
    const checkServer = () => {
      const { getHttpServer } = require(path.join(__dirname, '../server/app'));
      const httpServer = getHttpServer();
      if (httpServer && httpServer.listening) {
        // Update the actual port in case it fell back
        const actualPort = httpServer.address().port;
        if (actualPort !== requested) {
          process.env.PORT = String(actualPort);
          log(`Server bound to fallback port ${actualPort}`);
        }
        resolve();
      } else {
        setTimeout(checkServer, 50);
      }
    };
    checkServer();
    // Timeout after 30 seconds
    setTimeout(() => reject(new Error('Server failed to start listening')), 30000);
  });

  // Phase D: expose the server handle globally so the auto-updater can close
  // the Express HTTP server and SQLite BEFORE quitAndInstall(). stop() MUST use
  // httpServer.close() (graceful), NOT process.kill() — the latter would kill
  // the entire Electron main process before quitAndInstall() can complete.
  const serverHandle = {
    app: appModule,
    port: parseInt(process.env.PORT, 10),
    stop: async () => {
      // Graceful shutdown handled by app.js SIGTERM handler (closes http.Server
      // then SQLite). Runs only at app exit.
      // NOTE: server/app.js exports getHttpServer(); we call close() directly
      // instead of process.kill() to avoid killing the Electron main process.
      const { getHttpServer } = require(path.join(__dirname, '../server/app'));
      const httpServer = getHttpServer();
      if (httpServer && typeof httpServer.close === 'function') {
        await new Promise((resolve, reject) => {
          const onClose = () => { try { resolve(); } catch { resolve(); } };
          const onTimeout = () => { try { resolve(); } catch { resolve(); } };
          httpServer.close(onClose);
          // Force-fire the close after a grace period so the app doesn't hang.
          // The app's shutdown() also has a 10s timeout that process.exit()s if
          // the close doesn't complete, which is acceptable as a belt-and-braces.
          setTimeout(() => {
            try { httpServer.close(() => {}); } catch { /* already closed */ }
            resolve();
          }, 5000).unref();
        });
        log('CRM HTTP server closed for update install');
      } else {
        log('WARNING: no httpServer available for graceful close before update install');
      }
    },
  };
  global.__serverHandle = serverHandle;

  return serverHandle;
}

module.exports = { startServer, DESKTOP_PORT_FALLBACKS };