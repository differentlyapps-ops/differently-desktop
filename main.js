const { app, BrowserWindow, shell, ipcMain, Tray, Menu, screen } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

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
const PET_W = 220;
const PET_H = 210;
const PET_MARGIN = 24;

let petWindow = null;
let petCelebrating = false;
let petCelebrateTimer = null;
let petScale = 1; // 현재 펫 배율 (설정 '펫 크기'가 결정)

// 설정에서 온 크기(%)로 펫 창을 조절 + 우하단 재정렬. 값 변화가 없으면 무시.
function setPetSize(pct) {
  const scale = Math.max(0.5, Math.min(1.6, (Number(pct) || 100) / 100));
  if (!petWindow || Math.abs(scale - petScale) < 0.001) return;
  petScale = scale;
  const w = Math.round(PET_W * scale);
  const h = Math.round(PET_H * scale);
  const { workArea } = screen.getPrimaryDisplay();
  const x = workArea.x + workArea.width - w - PET_MARGIN;
  const y = workArea.y + workArea.height - h - PET_MARGIN;
  petWindow.setBounds({ x, y, width: w, height: h });
}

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

  // 설정 '펫 크기'가 바뀌면 창을 조절(값 변화 없으면 no-op).
  if (s && typeof s.size === 'number') setPetSize(s.size);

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

// ── 자동 업데이트 (electron-updater + GitHub Releases) ──────────────────────
// GH Actions가 태그 푸시 때 latest.yml/설치파일을 Releases에 올린다. 앱은 시작 시
// 조용히 확인 → 새 버전을 백그라운드 다운로드 → 완료되면 렌더러에 알려서
// "다시 시작하여 업데이트" 버튼을 띄운다(누르면 즉시 설치·재시작).
//   status: 'idle' | 'checking' | 'downloading' | 'downloaded'
let updateState = { status: 'idle', version: app.getVersion(), progress: 0, newVersion: null };

function sendUpdate() {
  if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('update-status', updateState);
  }
}

function initAutoUpdate() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    updateState = { ...updateState, status: 'checking' };
    sendUpdate();
  });
  autoUpdater.on('update-available', (info) => {
    updateState = { ...updateState, status: 'downloading', progress: 0, newVersion: info && info.version };
    sendUpdate();
  });
  autoUpdater.on('update-not-available', () => {
    updateState = { ...updateState, status: 'idle', newVersion: null };
    sendUpdate();
  });
  autoUpdater.on('download-progress', (p) => {
    updateState = { ...updateState, status: 'downloading', progress: Math.round((p && p.percent) || 0) };
    sendUpdate();
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateState = { ...updateState, status: 'downloaded', newVersion: info && info.version };
    sendUpdate();
  });
  autoUpdater.on('error', () => {
    // 네트워크·서명 등 오류는 조용히 무시(다음 주기에 재시도).
    updateState = { ...updateState, status: 'idle' };
    sendUpdate();
  });

  if (!app.isPackaged) return; // dev 모드엔 업데이트 서버가 없다.
  autoUpdater.checkForUpdates().catch(() => {});
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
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
    // 프레임리스: OS 기본 제목줄 제거. 창 버튼(최소/최대/닫기)만 오버레이로 남기고,
    // 웹앱(.app-topbar)이 상단 툴바를 제목줄로 전환한다 → 한 줄로 통합(빈 공간 없음).
    // color/symbolColor는 웹앱(DesktopChrome)이 현재 테마 --app-bg 색으로 갱신.
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#141413',
      symbolColor: '#e5e5e5',
      height: 44,
    },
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
    // 재로드 후 UI가 현재 업데이트 상태를 다시 받도록 재전송.
    sendUpdate();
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
    // X(닫기) = 앱 완전 종료(펫·트레이 포함). 최소화는 'closed'가 아니므로 여기 안 옴 →
    // 최소화하면 프로세스·펫이 계속 살아 맨 위에 뜬다. (트레이 종료/자동업데이트가 부른
    // app.quit()은 isQuitting이 이미 true라 여기서 중복 호출 안 함.)
    if (!app.isQuitting) {
      app.isQuitting = true;
      app.quit();
    }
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
    // 메인 창을 닫아도 트레이/펫 때문에 프로세스는 살아있다. 이 상태에서 앱을 다시
    // 실행하면 여기로 오는데, 창이 닫혀 있으면(mainWindow=null) 다시 만들어 줘야 한다.
    // (예전엔 mainWindow가 있을 때만 focus해서, 닫은 뒤 재실행이 먹통이었음.)
    openMainApp();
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

    // 웹앱이 테마색을 알려주면 창 버튼 오버레이 배경을 맞춘다(Windows 전용 API).
    ipcMain.on('titlebar-color', (_event, payload) => {
      if (!mainWindow) return;
      try {
        mainWindow.setTitleBarOverlay({
          color: (payload && payload.color) || '#141413',
          symbolColor: (payload && payload.symbolColor) || '#e5e5e5',
          height: 44,
        });
      } catch {
        // macOS/Linux 등 미지원 플랫폼 — 무시.
      }
    });

    // Timer state from the web app → forward to the pet renderer.
    ipcMain.on('pet-update', (_event, state) => applyPetState(state));
    // Double-click on the pet → bring the main app forward.
    ipcMain.on('pet-open', () => openMainApp());

    // 자동 업데이트 브릿지.
    ipcMain.handle('app:version', () => app.getVersion());
    ipcMain.handle('update:get', () => updateState);
    ipcMain.on('update:check', () => {
      if (app.isPackaged) autoUpdater.checkForUpdates().catch(() => {});
    });
    ipcMain.on('update:restart', () => {
      app.isQuitting = true;
      try {
        autoUpdater.quitAndInstall();
      } catch {
        app.quit();
      }
    });

    createWindow();
    createPet();
    createTray();
    initAutoUpdate();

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
