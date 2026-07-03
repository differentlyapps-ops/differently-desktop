const { contextBridge, ipcRenderer } = require('electron');

// Bridge exposed to the web app running inside the desktop shell.
// The web app checks `window.differentlyDesktop` to switch its Google
// sign-in to the external-browser + deep-link flow.
contextBridge.exposeInMainWorld('differentlyDesktop', {
  isDesktop: true,

  // open the Google OAuth URL in the user's real browser
  openExternal: (url) => ipcRenderer.send('open-external', url),

  // 이 빌드는 프레임리스(제목줄 없음) — 웹앱이 상단 툴바를 제목줄로 전환한다.
  frameless: true,

  // 프레임리스 창 버튼 오버레이 색을 현재 테마(--app-bg)에 맞춰 갱신.
  setTitlebarColor: (color, symbolColor) =>
    ipcRenderer.send('titlebar-color', { color, symbolColor }),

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
