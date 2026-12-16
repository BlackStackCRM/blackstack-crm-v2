// Electron modules are available as globals in the Electron main process
console.log('Electron main process started');
console.log('app:', typeof app !== 'undefined' ? 'available' : 'undefined');

// Make modules available globally for CommonJS require
global.electronModules = { app, BrowserWindow, ipcMain, dialog, shell, safeStorage };

// Defer loading main.js until after modules are set
setImmediate(() => {
  import('./main.js').catch(console.error);
});