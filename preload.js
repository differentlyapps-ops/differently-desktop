const { contextBridge, ipcRenderer } = require('electron');

// Bridge exposed to the web app running inside the desktop shell.
// The web app checks `window.differentlyDesktop` to switch its Google
// sign-in to the external-browser + deep-link flow.
contextBridge.exposeInMainWorld('differentlyDesktop', {
  isDesktop: true,

  // open the Google OAuth URL in the user's real browser
  openExternal: (url) => ipcRenderer.send('open-external', url),

  // 표준 네이티브 제목줄을 쓰는 빌드(Focus To-Do 방식). 웹앱은 자체 창버튼/
  // 프레임리스 처리를 하지 않는다(DesktopTitleBar·DesktopChrome 자동 비활성).
  frameless: false,

  // 프레임리스 창 버튼 오버레이 색을 현재 테마(--app-bg)에 맞춰 갱신.
  // (커스텀 창버튼 전환 후엔 미사용이지만 구버전 호환용으로 남겨둠.)
  setTitlebarColor: (color, symbolColor) =>
    ipcRenderer.send('titlebar-color', { color, symbolColor }),

  // ── 커스텀 창버튼(웹앱 DesktopTitleBar가 직접 그림) ──
  minimizeWindow: () => ipcRenderer.send('win:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.send('win:maximize-toggle'),
  closeWindow: () => ipcRenderer.send('win:close'),
  isWindowMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  // 최대화/복원 상태 변경 구독 → 창버튼 아이콘 토글. 해제 함수를 돌려준다.
  onMaximizeChange: (cb) => {
    const listener = (_event, val) => cb(val);
    ipcRenderer.on('win:maximize-changed', listener);
    return () => ipcRenderer.removeListener('win:maximize-changed', listener);
  },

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

  // 펫(버디) 더블클릭 → 웹앱에 '집중 화면 열기' 신호. 구독 해제 함수를 돌려준다.
  onOpenFocus: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('open-focus', listener);
    return () => ipcRenderer.removeListener('open-focus', listener);
  },

  // 펫 창에서 －/＋ 로 크기를 바꿨을 때(2026-08-14). 웹앱이 받아 settings.petSize 에
  // 저장한다 — 저장하지 않으면 1초 뒤 PetBridge 가 보내는 옛 값이 되돌려 버린다.
  // 구독 해제 함수를 돌려준다.
  onPetSize: (cb) => {
    const listener = (_event, pct) => cb(pct);
    ipcRenderer.on('pet-size-changed', listener);
    return () => ipcRenderer.removeListener('pet-size-changed', listener);
  },

  // 펫 창의 X 로 펫을 껐을 때(2026-08-18). 웹앱이 받아 settings.petEnabled = false 로
  // 저장한다 — 저장하지 않으면 매초 올라오는 PetBridge 상태(active:true)가 되살린다.
  // 구독 해제 함수를 돌려준다.
  onPetEnabled: (cb) => {
    const listener = (_event, on) => cb(!!on);
    ipcRenderer.on('pet-enabled-changed', listener);
    return () => ipcRenderer.removeListener('pet-enabled-changed', listener);
  },

  // ── 자동 업데이트 ──
  // 현재 버전 문자열.
  getVersion: () => ipcRenderer.invoke('app:version'),
  // 현재 업데이트 상태 스냅샷 { status, version, progress, newVersion }.
  getUpdateStatus: () => ipcRenderer.invoke('update:get'),
  // 상태 변경 구독(체크→다운로드→완료). 해제 함수를 돌려준다.
  onUpdateStatus: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  },
  // 수동 업데이트 확인.
  checkForUpdates: () => ipcRenderer.send('update:check'),
  // 다운로드된 업데이트를 설치하고 재시작.
  restartToUpdate: () => ipcRenderer.send('update:restart'),
});
