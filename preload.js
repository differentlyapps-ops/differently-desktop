const { contextBridge, ipcRenderer } = require('electron');

// Bridge exposed to the web app running inside the desktop shell.
// The web app checks `window.differentlyDesktop` to switch its Google
// sign-in to the external-browser + deep-link flow.
contextBridge.exposeInMainWorld('differentlyDesktop', {
  isDesktop: true,

  // open the Google OAuth URL in the user's real browser
  openExternal: (url) => ipcRenderer.send('open-external', url),

  // Push focus-timer state to the desktop pet (Brain companion window).
  //   petUpdate({ active, overtime, task, remaining })  — live timer state
  //   petUpdate({ done: true, task })                    — completion celebration
  petUpdate: (state) => ipcRenderer.send('pet-update', state),

  // receive the differently://auth-callback?code=… deep link
  onAuthCallback: (cb) => {
    const listener = (_event, url) => cb(url);
    ipcRenderer.on('auth-callback', listener);
    return () => ipcRenderer.removeListener('auth-callback', listener);
  },
});
