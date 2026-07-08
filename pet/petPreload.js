const { contextBridge, ipcRenderer } = require('electron');

// Bridge for the pet renderer (pet.html). The main process pushes timer
// state here; a double-click asks the main process to open the app.
contextBridge.exposeInMainWorld('petAPI', {
  onState: (cb) => ipcRenderer.on('pet-state', (_e, s) => cb(s)),
  onCelebrate: (cb) => ipcRenderer.on('pet-celebrate', (_e, s) => cb(s)),
  onReset: (cb) => ipcRenderer.on('pet-reset', () => cb()),
  // double-click the pet → bring the Differently app forward
  open: () => ipcRenderer.send('pet-open'),
  // drag the pet → move its window by a screen-space delta
  move: (dx, dy) => ipcRenderer.send('pet-move', { dx, dy }),
});
