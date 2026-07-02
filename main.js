const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

// The hosted web app the desktop shell wraps.
// Override at runtime with DIFFERENTLY_URL for local testing.
const APP_URL = process.env.DIFFERENTLY_URL || 'https://app.differently.work';

// Google rejects sign-in from "Electron"/embedded user agents
// ("disallowed_useragent"). Present a normal Chrome UA instead.
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// Hosts that should stay INSIDE the app window (app + auth providers).
// Everything else opens in the user's default browser.
const INTERNAL_HOSTS = new Set([
  new URL(APP_URL).host,
  'accounts.google.com',
  'ncolxuiubfkkohnkljad.supabase.co',
]);

function isInternal(url) {
  try {
    return INTERNAL_HOSTS.has(new URL(url).host);
  } catch {
    return true;
  }
}

let mainWindow;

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
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL(APP_URL);

  // target=_blank / window.open -> external in browser, auth popups stay in-app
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

app.whenReady().then(() => {
  // apply the Chrome UA to every webContents (main window + auth popups)
  app.userAgentFallback = CHROME_UA;

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
