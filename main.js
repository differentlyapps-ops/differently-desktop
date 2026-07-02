const { app, BrowserWindow, shell, ipcMain } = require('electron');
const path = require('path');

// The hosted web app the desktop shell wraps.
// Override at runtime with DIFFERENTLY_URL for local testing.
const APP_URL = process.env.DIFFERENTLY_URL || 'https://app.differently.work';

// Custom scheme used for the Google OAuth deep-link callback.
const PROTOCOL = 'differently';

// Google rejects sign-in from "Electron"/embedded user agents. The desktop
// login flow opens Google in the real browser instead, but keep a clean
// Chrome UA for everything else the window loads.
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// Hosts that stay INSIDE the app window. Everything else (incl. Google auth)
// opens in the user's default browser.
const APP_HOST = new URL(APP_URL).host;
function isInternal(url) {
  try {
    return new URL(url).host === APP_HOST;
  } catch {
    return true;
  }
}

let mainWindow;
let pendingAuthUrl = null; // deep link that arrived before the window was ready

function deliverAuth(url) {
  if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('auth-callback', url);
  } else {
    pendingAuthUrl = url;
  }
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
}

function handleDeepLink(url) {
  if (url && url.startsWith(`${PROTOCOL}://`)) deliverAuth(url);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 380,
    minHeight: 600,
    backgroundColor: '#141413',
    title: 'Differently',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL(APP_URL);

  // flush any deep link that arrived before the renderer finished loading
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingAuthUrl) {
      mainWindow.webContents.send('auth-callback', pendingAuthUrl);
      pendingAuthUrl = null;
    }
  });

  // target=_blank / window.open -> external browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternal(url)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // clicking an external link -> hand off to the default browser
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isInternal(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- single instance + protocol registration -------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Windows/Linux: a second launch (from the browser opening the deep link)
  // forwards its argv here instead of starting a new process.
  app.on('second-instance', (_event, argv) => {
    const url = argv.find((a) => a.startsWith(`${PROTOCOL}://`));
    if (url) handleDeepLink(url);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // macOS delivers deep links through this event.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  if (process.defaultApp) {
    // dev mode: `electron . differently://...`
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }

  app.whenReady().then(() => {
    app.userAgentFallback = CHROME_UA;

    ipcMain.on('open-external', (_event, url) => {
      if (typeof url === 'string') shell.openExternal(url);
    });

    createWindow();

    // Windows cold-start via protocol: the URL is in the initial argv.
    const initialUrl = process.argv.find((a) => a.startsWith(`${PROTOCOL}://`));
    if (initialUrl) handleDeepLink(initialUrl);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
