const { contextBridge, ipcRenderer } = require('electron');

// Bridge for the pet renderer (pet.html). The main process pushes timer
// state here; a double-click asks the main process to open the app.
contextBridge.exposeInMainWorld('petAPI', {
  onState: (cb) => ipcRenderer.on('pet-state', (_e, s) => cb(s)),
  onCelebrate: (cb) => ipcRenderer.on('pet-celebrate', (_e, s) => cb(s)),
  onReset: (cb) => ipcRenderer.on('pet-reset', () => cb()),
  // double-click the pet → bring the Differently app forward
  open: () => ipcRenderer.send('pet-open'),
  // 크기 조절(2026-08-14) — 한 번 클릭하면 뜨는 －/＋ 바. main 이 창 크기를 바꾸고
  // 웹앱 설정('펫 크기')에도 저장하므로 다음 실행에도 남는다.
  onSize: (cb) => ipcRenderer.on('pet-size', (_e, s) => cb(s)),
  setSize: (pct) => ipcRenderer.send('pet-size-set', pct),
  // 펫 끄기(2026-08-18) — 크기 바 옆 X. main 이 창을 숨기고 웹앱 설정
  // settings.petEnabled 를 false 로 저장한다. 되살리는 건 집중 화면의 '펫 부르기'.
  disable: () => ipcRenderer.send('pet-disable'),
  // 드래그 — 좌표는 main 이 커서(DIP)를 직접 읽어 계산한다. 렌더러는 "시작/이동/끝"만
  // 알린다. 예전엔 screenX 델타를 보냈는데, 펫 창엔 줌 배율이 걸려 있어 그 값이
  // 배율만큼 뻥튀기됐고(펫이 손보다 빨리 달아남), 이동 때마다 창 크기를 다시 써서
  // 반올림 오차가 쌓여 창이 점점 커졌다.
  dragStart: () => ipcRenderer.send('pet-drag-start'),
  dragMove: () => ipcRenderer.send('pet-drag-move'),
  dragEnd: () => ipcRenderer.send('pet-drag-end'),
  // 구버전 호환(사용하지 않음)
  move: (dx, dy) => ipcRenderer.send('pet-move', { dx, dy }),
});
