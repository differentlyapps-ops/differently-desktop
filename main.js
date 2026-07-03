const { app, BrowserWindow, shell, ipcMain, Tray, Menu, screen } = require('electron');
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

// ── Digital pet (Brain) ──────────────────────────────────────────────────
// A transparent, always-on-top companion window. It floats above everything
// during focus sessions — even when the main app window is closed — showing
// the current task + remaining time, and switching to a "flow" (몰아일체)
// look during overtime. Double-clicking the pet opens the main app.
//
// The web app (inside mainWindow) pushes timer state through the preload
// bridge: window.differentlyDesktop.petUpdate(state). That arrives here as the
// 'pet-update' IPC message and is forwarded to the pet renderer. No HTTP, so
// there is no mixed-content issue with the https app.
const PET_W = 180;
const PET_H = 175;
const PET_MARGIN = 24;

let petWindow = null;
let petCelebrating = false;
let petCelebrateTimer = null;

function createPet() {
  const { workArea } = screen.getPrimaryDisplay();
  const x = workArea.x + workArea.width - PET_W - PET_MARGIN;
  const y = workArea.y + workArea.height - PET_H - PET_MARGIN;

  petWindow = new BrowserWindow({
    width: PET_W,
    height: PET_H,
    x,
    y,
    show: false, // hidden until a focus session starts
    transparent: true,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'pet', 'petPreload.js'),
      contextIsolation: true,
    },
  });

  petWindow.setAlwaysOnTop(true, 'screen-saver');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  petWindow.loadFile(path.join(__dirname, 'pet', 'pet.html'));

  petWindow.on('closed', () => {
    petWindow = null;
  });
}

function showPet() {
  if (petWindow && !petWindow.isVisible()) petWindow.showInactive();
}
function hidePet() {
  if (petWindow && petWindow.isVisible()) petWindow.hide();
}

// Apply a timer-state payload coming from the web app.
function applyPetState(s) {
  if (!petWindow) return;

  // Completion celebration → "해냈다" bubble, then fade away.
  if (s && s.done) {
    if (petCelebrateTimer) clearTimeout(petCelebrateTimer);
    petCelebrating = true;
    showPet();
    petWindow.webContents.send('pet-celebrate', { task: s.task || '' });
    petCelebrateTimer = setTimeout(() => {
      petCelebrating = false;
      if (petWindow) petWindow.webContents.send('pet-reset');
      hidePet();
      refreshTray();
    }, 2000);
    return;
  }

  const state = {
    active: !!(s && s.active),
    overtime: !!(s && s.overtime),
    task: (s && s.task) || '',
    remaining: (s && s.remaining) || 0,
  };
  petWindow.webContents.send('pet-state', state);

  if (petCelebrating) return;
  if (state.active) showPet();
  else hidePet();
  refreshTray();
}

// Bring the main app forward (recreating it if the user closed the window).
function openMainApp() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ── Tray ──────────────────────────────────────────────────────────────────
// Because the pet keeps the app alive after the main window is closed, the
// tray is the way back in (open app / show-hide pet / quit).
let tray = null;

function refreshTray() {
  if (!tray) return;
  const petVisible = petWindow && petWindow.isVisible();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Differently 열기', click: openMainApp },
      {
        label: petVisible ? '펫 숨기기' : '펫 보이기',
        click: () => {
          if (!petWindow) return;
          petWindow.isVisible() ? hidePet() : showPet();
          refreshTray();
        },
      },
      { type: 'separator' },
      {
        label: '종료',
        click: () => {
          app.isQuitting = true;
          app.quit();
        },
      },
    ])
  );
}

function createTray() {
  try {
    tray = new Tray(path.join(__dirname, 'pet', 'tray.png'));
  } catch {
    return; // tray icon missing — skip silently
  }
  tray.setToolTip('Differently');
  tray.on('click', openMainApp);
  refreshTray();
}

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

    // Timer state from the web app → forward to the pet renderer.
    ipcMain.on('pet-update', (_event, state) => applyPetState(state));
    // Double-click on the pet → bring the main app forward.
    ipcMain.on('pet-open', () => openMainApp());

    createWindow();
    createPet();
    createTray();

    // Windows cold-start via protocol: the URL is in the initial argv.
    const initialUrl = process.argv.find((a) => a.startsWith(`${PROTOCOL}://`));
    if (initialUrl) handleDeepLink(initialUrl);

    app.on('activate', () => {
      if (!mainWindow) createWindow();
      else openMainApp();
    });
  });

  // The pet is meant to outlive the main window (floats on top even after the
  // app tab is closed), so we do NOT quit when all windows close. The tray's
  // "종료" is the explicit way out. macOS keeps its usual app-stays-running feel.
  app.on('window-all-closed', () => {
    // no-op: tray + pet keep the process alive until the user quits.
  });

  app.on('before-quit', () => {
    app.isQuitting = true;
  });
}
