const { app, BrowserWindow, shell, ipcMain, Tray, Menu, screen } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

// The hosted web app the desktop shell wraps.
// Override at runtime with DIFFERENTLY_URL for local testing.
const APP_URL = process.env.DIFFERENTLY_URL || 'https://app.differently.work';

// Custom scheme used for the Google OAuth deep-link callback.
const PROTOCOL = 'differently';

// Microsoft Store(appx) 빌드인지. Electron이 appx 컨테이너 안에서 실행될 때만 true다.
// Store 빌드에서는 두 가지가 달라진다:
//  1) 업데이트는 스토어가 담당한다 — electron-updater가 GitHub Releases를 보고
//     스스로 설치를 시도하면 AppContainer 권한에서 실패하고, 스토어 정책에도 어긋난다.
//  2) differently:// 프로토콜은 런타임 등록(setAsDefaultProtocolClient)이 아니라
//     AppxManifest의 windows.protocol 확장으로 등록된다(package.json build.protocols).
const IS_WINDOWS_STORE = process.windowsStore === true;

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
let pendingOpenFocus = false; // 펫 더블클릭이 창 준비 전에 왔을 때 대기시킬 '집중 화면 열기' 요청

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
// 마지막으로 받은 (done 아님) 펫 상태. 완료 축하가 끝난 뒤, 세션이 아직 진행 중
// (휴식/미로 등 active)이면 펫을 숨기지 않고 다시 띄우기 위해 보관한다.
let petLastState = { active: false, overtime: false, resting: false, task: '', remaining: 0 };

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
  // Windows: 투명·프레임리스 창을 resize하면 레이어 버퍼가 다시 그려지지 않아 창이 투명
  // (=사라진 것처럼) 해지는 알려진 Electron 버그가 있다. 보이는 상태였다면 hide→showInactive로
  // 컴포지터가 표면을 재생성하도록 강제해 펫이 그대로 유지되게 한다.
  if (petWindow.isVisible()) {
    petWindow.hide();
    petWindow.showInactive();
  }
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
      // 축하가 끝났을 때 세션이 아직 진행 중이면(집중 종료 후 휴식/미로 등) 숨기지
      // 말고 마지막 상태로 다시 띄운다 → 휴식 모드에서도 펫이 계속 떠있다.
      if (petLastState.active) {
        if (petWindow) petWindow.webContents.send('pet-state', petLastState);
        showPet();
      } else {
        hidePet();
      }
      refreshTray();
    }, 2000);
    return;
  }

  const state = {
    active: !!(s && s.active),
    overtime: !!(s && s.overtime),
    resting: !!(s && s.resting),
    task: (s && s.task) || '',
    remaining: (s && s.remaining) || 0,
  };
  petLastState = state;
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
  if (!mainWindow.isVisible()) mainWindow.show();
  // Windows: 항상-위(always-on-top)인 펫 창의 클릭에서 부르면 OS가
  // SetForegroundWindow 를 막아 창이 앞으로 안 나온다(더블클릭이 "먹통"처럼 보임).
  // alwaysOnTop 을 잠깐 켰다 끄면 확실히 최상단으로 끌어올릴 수 있다.
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(false);
}

// 펫 더블클릭 → 앱을 앞으로 + 웹앱에 '집중 화면 열기'를 지시.
// 집중 시간이 끝나고 휴식이 시작될 때 앱을 다시 켜지 않고 펫만 더블클릭하면
// 바로 전체화면 집중 화면이 뜨도록 한다(요청). 창이 아직 로딩 중이면 대기시켰다가
// did-finish-load에서 흘려보낸다.
function openFocusScreen() {
  openMainApp();
  if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('open-focus');
  } else {
    pendingOpenFocus = true;
  }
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
  // Microsoft Store 빌드는 스토어가 업데이트를 관리한다. 여기서 손대면 안 된다.
  if (IS_WINDOWS_STORE) return;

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
    // 표준 네이티브 프레임 — OS 기본 창버튼(최소화·최대화·닫기)이 항상 보인다.
    // (preload의 frameless:false와 일치. 이전엔 titleBarStyle:'hidden'이라 OS 버튼이
    //  사라지고 커스텀 창버튼도 비활성이라 아무 버튼도 없던 문제를 해결.)
    frame: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL(APP_URL);

  // 최대화/복원 상태를 웹앱 창버튼에 반영.
  const sendMaxState = () => {
    if (mainWindow) mainWindow.webContents.send('win:maximize-changed', mainWindow.isMaximized());
  };
  mainWindow.on('maximize', sendMaxState);
  mainWindow.on('unmaximize', sendMaxState);

  // flush any deep link that arrived before the renderer finished loading
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingAuthUrl) {
      mainWindow.webContents.send('auth-callback', pendingAuthUrl);
      pendingAuthUrl = null;
    }
    if (pendingOpenFocus) {
      mainWindow.webContents.send('open-focus');
      pendingOpenFocus = false;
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

  if (IS_WINDOWS_STORE) {
    // Store 빌드는 AppxManifest가 이미 프로토콜을 등록해 둔다.
    // AppContainer에서는 런타임 레지스트리 쓰기가 막혀 있어 호출해도 실패한다.
  } else if (process.defaultApp) {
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
      // 보안: 렌더러가 넘긴 URL은 http(s)만 외부 브라우저로 연다. file://·custom
      // protocol 등을 shell.openExternal로 넘기면(렌더러가 XSS로 오염된 경우)
      // 로컬 파일·프로토콜 핸들러가 실행될 수 있어 스킴을 화이트리스트로 제한한다.
      if (typeof url !== 'string') return;
      try {
        const scheme = new URL(url).protocol;
        if (scheme === 'http:' || scheme === 'https:') shell.openExternal(url);
      } catch {
        // 파싱 불가한 문자열은 무시.
      }
    });

    // ── 커스텀 창버튼(웹앱 DesktopTitleBar) 제어 ──
    ipcMain.on('win:minimize', () => {
      if (mainWindow) mainWindow.minimize();
    });
    ipcMain.on('win:maximize-toggle', () => {
      if (!mainWindow) return;
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    });
    ipcMain.on('win:close', () => {
      if (mainWindow) mainWindow.close();
    });
    ipcMain.handle('win:is-maximized', () => (mainWindow ? mainWindow.isMaximized() : false));

    // (구버전 호환) 웹앱이 titlebar-color를 보내도 무시한다.
    // 예전엔 setTitleBarOverlay로 OS 네이티브 창버튼(항상 표시)을 켰지만,
    // 이제 창버튼은 웹앱 DesktopTitleBar가 상단 hover 시에만 그린다. 네이티브
    // 오버레이를 켜면 그 hover 버튼 위에 항상 겹쳐 보이므로 활성화하지 않는다.
    ipcMain.on('titlebar-color', () => {
      /* no-op: 네이티브 창버튼 오버레이 비활성화(완전 프레임리스) */
    });

    // Timer state from the web app → forward to the pet renderer.
    ipcMain.on('pet-update', (_event, state) => applyPetState(state));
    // Double-click on the pet → bring the main app forward AND open the focus screen.
    ipcMain.on('pet-open', () => openFocusScreen());
    // Drag the pet → move its window by the given screen-space delta.
    ipcMain.on('pet-move', (_event, d) => {
      if (!petWindow || !d) return;
      const b = petWindow.getBounds();
      petWindow.setBounds({
        x: Math.round(b.x + (Number(d.dx) || 0)),
        y: Math.round(b.y + (Number(d.dy) || 0)),
        width: b.width,
        height: b.height,
      });
    });

    // 자동 업데이트 브릿지.
    ipcMain.handle('app:version', () => app.getVersion());
    ipcMain.handle('update:get', () => updateState);
    ipcMain.on('update:check', () => {
      // Store 빌드는 업데이트를 스토어가 담당한다 — 여기서 확인하지 않는다.
      if (app.isPackaged && !IS_WINDOWS_STORE) autoUpdater.checkForUpdates().catch(() => {});
    });
    ipcMain.on('update:restart', () => {
      if (IS_WINDOWS_STORE) return;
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
