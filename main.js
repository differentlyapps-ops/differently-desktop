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
// 디자인 기준 크기(1080p 데스크탑 기준). 실제 창 크기는 아래 자동 맞춤 배율이 곱해진다.
const PET_W = 220;
const PET_H = 210;
const PET_MARGIN = 24;
// 화면 대비 펫이 차지할 목표 비율. 노트북(작은 화면·고DPI 배율)에서 펫이 화면을
// 잡아먹지 않도록 시작할 때 작업영역 기준으로 배율을 계산한다.
//
// 🔴 2026-08-14 상향(James: "데스크탑에서 너무 작아졌다"). 왜 작았나:
//   ①캐릭터(#frame)는 창 높이의 60%만 차지한다 — 창 210이어도 뇌는 126px다.
//   ②옛 비율 0.15는 1080p(작업영역 1920×1040)에서 배율 0.74를 만들어 창 163×156,
//     캐릭터 94px. 1080p@125%면 0.59 → 캐릭터 74px. "있는지도 모를" 크기다.
//   ③FIT_MAX가 1이라 큰 모니터에서도 220을 못 넘었다 — 자동 맞춤이 '축소 전용'이었다.
// 새 값의 실측(캐릭터 높이 = 창 높이 × 0.6, 사용자 100% 기준):
//   1080p@100%  → 배율 1.09 · 창 240×229 · 캐릭터 137px
//   1080p@125%  → 배율 0.86 · 창 190×181 · 캐릭터 109px
//   1440p/4K@150% → 배율 1.35(상한) · 창 297×284 · 캐릭터 170px
// 원본 프레임이 366×279라 캐릭터 170px까지는 여전히 축소 렌더 = 흐려지지 않는다.
const PET_TARGET_H = 0.22; // 펫 높이 ≤ 작업영역 높이의 22%
const PET_TARGET_W = 0.2; // 펫 너비 ≤ 작업영역 너비의 20%
const PET_FIT_MIN = 0.7;
const PET_FIT_MAX = 1.35; // 큰 화면에선 기준 크기(220x210)보다 커져도 된다

let petWindow = null;
let petCelebrating = false;
let petCelebrateTimer = null;
let petFit = 1; // 화면 자동 맞춤 배율 (시작 시 1회 계산, 해상도 바뀌면 재계산)
let petUserScale = 1; // 설정 '펫 크기'(%)에서 온 사용자 배율 — 자동 맞춤 위에 곱해진다
// 🔴 우리가 의도한 창 크기(DIP). 창이 이 값에서 벗어나면 즉시 되돌린다.
// Windows에서 DIP↔물리픽셀 반올림이 드래그마다 누적돼 창이 1px씩 커지는 문제가
// 있었다("펫이 저절로 점점 커져 다른 창을 가린다" — 0807 인니 베타 테스터 제보).
let petTargetW = 0;
let petTargetH = 0;
let petFixingSize = false; // enforcePetSize 재진입(resize 이벤트 루프) 방지
let petMoved = false; // 사용자가 한 번이라도 옮겼는지 — 옮겼으면 크기만 바꾸고 자리는 유지
let petDrag = null; // 드래그 기준점(커서·창 좌표, 둘 다 DIP)
// 🔴 펫 창에서 직접 크기를 바꿨을 때(－/＋ 바), 웹앱이 아직 옛 값을 담아 보내는
// 1초짜리 상태 푸시가 방금 바꾼 크기를 되돌린다. 로컬 변경 직후 잠깐은 웹이 보낸
// size를 무시하고, 웹이 새 값을 되돌려 보내는 순간부터 다시 따른다.
let petSizeLocalAt = 0;
const PET_SIZE_GRACE_MS = 5000;
let petSizeSent = -1; // 펫 렌더러에 마지막으로 알려 준 크기(%) — 중복 전송 방지
let pendingPetSize = 0; // 메인 창이 아직 없을 때 저장 못 한 크기(%) — 로드되면 흘려보낸다
// 🔴 펫 X로 껐을 때(2026-08-18). 크기와 완전히 같은 경쟁 조건이 있다 — 웹앱이 설정을
// 저장하기 전까지 매초 올라오는 상태 푸시가 active:true 라서 1초 만에 펫이 되살아난다.
// 그래서 ①창을 즉시 숨기고 ②잠깐(유예) 동안은 active:true 를 무시하며 ③웹앱에 저장을
// 지시한다. 웹이 저장하면 그다음부터는 active:false 가 오므로 유예는 자동으로 끝난다.
let petSuppressUntil = 0;
const PET_SUPPRESS_MS = 6000;
let pendingPetEnabled = null; // 메인 창이 닫혀 있을 때 저장 못 한 on/off — 로드되면 흘려보낸다
// 마지막으로 받은 (done 아님) 펫 상태. 완료 축하가 끝난 뒤, 세션이 아직 진행 중
// (휴식/미로 등 active)이면 펫을 숨기지 않고 다시 띄우기 위해 보관한다.
let petLastState = { active: false, overtime: false, resting: false, task: '', remaining: 0, labels: null };

// 지금 화면(작업영역)에 맞는 기본 배율. DIP 기준이라 OS 디스플레이 배율(125·150%)이
// 걸린 노트북에선 작업영역이 작게 잡히고, 따라서 펫도 함께 작아진다.
function computePetFit(display) {
  try {
    const { workArea } = display || petDisplay();
    const byH = (workArea.height * PET_TARGET_H) / PET_H;
    const byW = (workArea.width * PET_TARGET_W) / PET_W;
    return Math.max(PET_FIT_MIN, Math.min(PET_FIT_MAX, Math.min(byH, byW)));
  } catch {
    return 1;
  }
}

// 펫이 "지금 올라가 있는" 디스플레이. 창이 없으면 주 디스플레이.
// 모니터마다 해상도·OS 배율이 달라서, 자동 맞춤은 주 화면이 아니라 펫이 실제로
// 놓인 화면 기준이어야 한다(노트북 ↔ 외부 모니터 이동 시 크기가 안 맞던 원인).
function petDisplay() {
  try {
    if (petWindow && !petWindow.isDestroyed()) {
      return screen.getDisplayMatching(petWindow.getBounds());
    }
  } catch {}
  return screen.getPrimaryDisplay();
}

// 창을 작업영역 안으로 밀어넣는다(화면 밖으로 나가거나 작업표시줄에 걸리는 것 방지).
function clampToWorkArea(x, y, w, h, workArea) {
  const maxX = workArea.x + Math.max(0, workArea.width - w);
  const maxY = workArea.y + Math.max(0, workArea.height - h);
  return {
    x: Math.round(Math.min(Math.max(x, workArea.x), maxX)),
    y: Math.round(Math.min(Math.max(y, workArea.y), maxY)),
  };
}

// 🔴 크기 파수꾼. 창 크기가 의도값에서 1px이라도 벗어나면 즉시 되돌린다.
// 반올림 누적으로 창이 조금씩 부풀어 오르는 걸 원천 차단한다.
function enforcePetSize() {
  if (!petWindow || petWindow.isDestroyed() || petFixingSize) return;
  if (petTargetW <= 0 || petTargetH <= 0) return;
  let b;
  try {
    b = petWindow.getBounds();
  } catch {
    return;
  }
  if (b.width === petTargetW && b.height === petTargetH) return;
  petFixingSize = true;
  try {
    const { workArea } = petDisplay();
    const p = clampToWorkArea(b.x, b.y, petTargetW, petTargetH, workArea);
    petWindow.setBounds({ x: p.x, y: p.y, width: petTargetW, height: petTargetH });
  } catch {
  } finally {
    petFixingSize = false;
  }
}

// 현재 배율(자동 맞춤 × 사용자 설정)로 펫 창 크기·위치를 다시 잡는다.
function applyPetBounds() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const scale = petFit * petUserScale;
  const w = Math.max(90, Math.round(PET_W * scale));
  const h = Math.max(90, Math.round(PET_H * scale));
  petTargetW = w;
  petTargetH = h;
  const { workArea } = petDisplay();
  // 사용자가 옮겨둔 자리는 유지한다(예전엔 크기가 바뀔 때마다 우하단으로 튕겨 돌아갔다).
  let baseX = workArea.x + workArea.width - w - PET_MARGIN;
  let baseY = workArea.y + workArea.height - h - PET_MARGIN;
  if (petMoved) {
    try {
      const cur = petWindow.getBounds();
      baseX = cur.x;
      baseY = cur.y;
    } catch {}
  }
  const p = clampToWorkArea(baseX, baseY, w, h, workArea);
  petFixingSize = true;
  try {
    petWindow.setBounds({ x: p.x, y: p.y, width: w, height: h });
  } finally {
    petFixingSize = false;
  }
  // 창만 줄이면 안의 시간 알약·작업명(고정 px)만 상대적으로 커져 캐릭터를 덮는다.
  // 줌 배율을 같이 걸어 펫 UI 전체가 한 덩어리로 축소되게 한다.
  try {
    petWindow.webContents.setZoomFactor(scale);
  } catch {}
  // Windows: 투명·프레임리스 창을 resize하면 레이어 버퍼가 다시 그려지지 않아 창이 투명
  // (=사라진 것처럼) 해지는 알려진 Electron 버그가 있다. 보이는 상태였다면 hide→showInactive로
  // 컴포지터가 표면을 재생성하도록 강제해 펫이 그대로 유지되게 한다.
  if (petWindow.isVisible()) {
    petWindow.hide();
    petWindow.showInactive();
  }
}

// 설정에서 온 크기(%)로 펫 창을 조절 + 우하단 재정렬. 값 변화가 없으면 무시.
// 100% = "이 화면에 맞는 크기"(자동 맞춤 그대로), 60~180%는 그 위의 미세조정.
const PET_SIZE_MIN = 60;
const PET_SIZE_MAX = 180;
const PET_SIZE_STEP = 10;
function clampPetPct(pct) {
  const v = Math.round(Number(pct) || 100);
  return Math.max(PET_SIZE_MIN, Math.min(PET_SIZE_MAX, v));
}
function setPetSize(pct) {
  const user = clampPetPct(pct) / 100;
  if (!petWindow || Math.abs(user - petUserScale) < 0.001) return;
  petUserScale = user;
  applyPetBounds();
}

// 지금 크기(%)를 펫 창에 알린다 — 펫 안 －/＋ 바가 숫자를 그대로 보여 준다.
function sendPetSize() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const pct = Math.round(petUserScale * 100);
  if (pct === petSizeSent) return;
  petSizeSent = pct;
  try {
    petWindow.webContents.send('pet-size', {
      pct,
      min: PET_SIZE_MIN,
      max: PET_SIZE_MAX,
      step: PET_SIZE_STEP,
    });
  } catch {}
}

// 펫 창(－/＋)에서 온 크기 변경. 창을 즉시 바꾸고, 웹앱에도 알려 설정에 저장한다
// (저장하지 않으면 1초 뒤 웹이 보내는 옛 size가 방금 바꾼 크기를 되돌린다).
function setPetSizeFromPet(pct) {
  const v = clampPetPct(pct);
  petSizeLocalAt = Date.now();
  setPetSize(v);
  sendPetSize();
  if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('pet-size-changed', v);
    pendingPetSize = 0;
  } else {
    pendingPetSize = v; // 메인 창이 닫혀 있으면 다음 로드 때 저장한다
  }
}

// 펫 창의 X → 펫 끄기(2026-08-18). 창을 숨기고 웹앱 설정에 저장을 지시한다.
function setPetEnabledFromPet(on) {
  if (!on) {
    petSuppressUntil = Date.now() + PET_SUPPRESS_MS;
    petCelebrating = false;
    if (petCelebrateTimer) {
      clearTimeout(petCelebrateTimer);
      petCelebrateTimer = null;
    }
    hidePet();
    refreshTray();
  } else {
    petSuppressUntil = 0;
  }
  if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('pet-enabled-changed', on);
    pendingPetEnabled = null;
  } else {
    pendingPetEnabled = on; // 메인 창이 닫혀 있으면 다음 로드 때 저장한다
  }
}

function createPet() {
  petFit = computePetFit(screen.getPrimaryDisplay());
  const w = Math.max(90, Math.round(PET_W * petFit));
  const h = Math.max(90, Math.round(PET_H * petFit));
  petTargetW = w;
  petTargetH = h;
  const { workArea } = screen.getPrimaryDisplay();
  const x = workArea.x + workArea.width - w - PET_MARGIN;
  const y = workArea.y + workArea.height - h - PET_MARGIN;

  petWindow = new BrowserWindow({
    width: w,
    height: h,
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

  // 줌 배율은 페이지가 뜬 뒤에 걸어야 유지된다(로드 전 설정은 초기화된다).
  petWindow.webContents.on('did-finish-load', () => {
    try {
      petWindow.webContents.setZoomFactor(petFit * petUserScale);
    } catch {}
    petSizeSent = -1; // 새로 로드된 페이지는 아무것도 모른다 → 현재 크기를 다시 알린다
    sendPetSize();
  });

  petWindow.on('closed', () => {
    petWindow = null;
    petDrag = null;
  });

  // 🔴 크기가 저절로 변하면 되돌린다. Windows에서 프레임리스 창을 반복해서 옮기면
  // DIP↔물리픽셀 반올림이 누적돼 폭·높이가 1px씩 불어난다(펫이 점점 커지던 원인).
  petWindow.on('resize', enforcePetSize);
  petWindow.on('resized', enforcePetSize);

  // 다른 모니터로 옮겨졌으면 그 화면 기준으로 자동 맞춤을 다시 계산한다.
  petWindow.on('moved', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const next = computePetFit();
    if (Math.abs(next - petFit) < 0.001) {
      enforcePetSize();
      return;
    }
    petFit = next;
    applyPetBounds();
  });

  // 해상도·디스플레이 배율이 바뀌면(외부 모니터 연결/분리 등) 자동 맞춤을 다시 계산한다.
  // 화면이 작아졌는데 펫만 크게 남거나 우하단 밖으로 밀려나는 걸 막는다.
  // (screen 모듈은 app ready 이후에만 쓸 수 있으므로 여기서 등록한다.)
  screen.on('display-metrics-changed', () => {
    if (!petWindow) return;
    const next = computePetFit();
    if (Math.abs(next - petFit) < 0.001) {
      applyPetBounds(); // 배율은 그대로여도 작업영역이 바뀌었을 수 있다 → 화면 안으로 재정렬
      return;
    }
    petFit = next;
    applyPetBounds();
  });
  screen.on('display-added', () => applyPetBounds());
  screen.on('display-removed', () => applyPetBounds());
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

  // 🔴 방금 펫 창의 X로 껐다면(2026-08-18), 웹앱이 settings.petEnabled 를 저장해
  //    active:false 를 보내 주기 전까지의 몇 초 동안은 상태 푸시를 통째로 무시한다.
  //    이 유예가 없으면 매초 올라오는 active:true 가 1초 만에 펫을 되살린다.
  //    웹이 저장을 마치면 enabled:false 가 실려 오므로 유예는 그 즉시 끝난다.
  if (Date.now() < petSuppressUntil) {
    if (s && s.enabled === false) petSuppressUntil = 0;
    hidePet();
    return;
  }

  // 설정 '펫 크기'가 바뀌면 창을 조절(값 변화 없으면 no-op).
  // 🔴 방금 펫에서 직접 바꿨다면, 웹이 아직 옛 값을 보내는 몇 초 동안은 무시한다.
  //    (웹이 새 값을 되돌려 보내면 같은 값이라 어차피 no-op → 유예는 자동으로 끝난다.)
  if (s && typeof s.size === 'number') {
    const stale =
      Date.now() - petSizeLocalAt < PET_SIZE_GRACE_MS &&
      clampPetPct(s.size) !== Math.round(petUserScale * 100);
    if (!stale) setPetSize(s.size);
  }
  sendPetSize();

  // Completion celebration → "해냈다" bubble, then fade away.
  if (s && s.done) {
    if (petCelebrateTimer) clearTimeout(petCelebrateTimer);
    petCelebrating = true;
    showPet();
    petWindow.webContents.send('pet-celebrate', {
      task: s.task || '',
      // 축하 문구도 앱 언어를 따라야 한다 — 웹이 번역해 보내준 것을 그대로 넘긴다.
      labels: (s && s.labels) || petLastState.labels || null,
    });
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
    // 펫 창은 i18n 레이어 밖이라 스스로 번역하지 못한다. 웹(PetBridge)이 앱 언어로
    // 번역해 보내주는 배지·말풍선·툴팁 문구를 그대로 실어 보낸다(없으면 펫이 한글 폴백).
    labels: (s && s.labels) || petLastState.labels || null,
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
    // 메인 창이 닫혀 있는 동안 펫에서 바꾼 크기 → 이제 설정에 저장한다.
    if (pendingPetSize) {
      mainWindow.webContents.send('pet-size-changed', pendingPetSize);
      pendingPetSize = 0;
    }
    // 메인 창이 닫혀 있는 동안 펫 X로 껐다면 → 이제 설정에 저장한다(2026-08-18).
    if (pendingPetEnabled !== null) {
      mainWindow.webContents.send('pet-enabled-changed', pendingPetEnabled);
      pendingPetEnabled = null;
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
    // 펫 안 －/＋ 바 → 크기 변경(그리고 웹앱 설정에 저장).
    ipcMain.on('pet-size-set', (_event, pct) => setPetSizeFromPet(pct));
    // 펫 안 X → 펫 끄기(2026-08-18). 되살리기는 웹앱 집중 화면의 '펫 부르기'.
    ipcMain.on('pet-disable', () => setPetEnabledFromPet(false));
    // Drag the pet → move its window.
    // 🔴 이동은 반드시 setPosition 으로만 한다. setBounds 로 매 프레임 width/height 를
    // 다시 써 넣으면 Windows 의 DIP↔물리픽셀 반올림이 누적돼 창이 점점 커진다.
    // 좌표도 렌더러의 screenX(줌 배율이 걸린 CSS 픽셀) 대신 main 에서 커서를 직접
    // 읽어(DIP) 계산한다 — 줌이 0.6이면 델타가 1.6배로 뻥튀기돼 펫이 손보다 빨리 달아났다.
    ipcMain.on('pet-drag-start', () => {
      if (!petWindow || petWindow.isDestroyed()) return;
      try {
        const b = petWindow.getBounds();
        const c = screen.getCursorScreenPoint();
        petDrag = { cx: c.x, cy: c.y, wx: b.x, wy: b.y };
      } catch {
        petDrag = null;
      }
    });
    ipcMain.on('pet-drag-move', () => {
      if (!petWindow || petWindow.isDestroyed() || !petDrag) return;
      try {
        const c = screen.getCursorScreenPoint();
        const b = petWindow.getBounds();
        const w = petTargetW || b.width;
        const h = petTargetH || b.height;
        const { workArea } = petDisplay();
        const p = clampToWorkArea(
          petDrag.wx + (c.x - petDrag.cx),
          petDrag.wy + (c.y - petDrag.cy),
          w,
          h,
          workArea
        );
        petMoved = true;
        petWindow.setPosition(p.x, p.y); // 크기는 절대 건드리지 않는다
      } catch {}
    });
    ipcMain.on('pet-drag-end', () => {
      petDrag = null;
      enforcePetSize();
    });
    // 구버전 pet.html 호환(델타 방식). 여기서도 크기는 손대지 않는다.
    ipcMain.on('pet-move', (_event, d) => {
      if (!petWindow || petWindow.isDestroyed() || !d) return;
      try {
        const b = petWindow.getBounds();
        const w = petTargetW || b.width;
        const h = petTargetH || b.height;
        const { workArea } = petDisplay();
        const p = clampToWorkArea(
          b.x + (Number(d.dx) || 0),
          b.y + (Number(d.dy) || 0),
          w,
          h,
          workArea
        );
        petMoved = true;
        petWindow.setPosition(p.x, p.y);
      } catch {}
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
