import * as electron from 'electron/main';
console.log('electron/main import:', electron);
console.log('electron keys:', Object.keys(electron));
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = electron;
console.log('app:', app);

// Make modules available globally for CommonJS require
global.electronModules = { app, BrowserWindow, ipcMain, dialog, shell, safeStorage };

// Defer loading main.js until after modules are set
setImmediate(() => {
  import('./main.js').catch(console.error);
});