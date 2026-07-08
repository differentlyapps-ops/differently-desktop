# Differently — Desktop

Desktop app for [Differently](https://differently.work), a focus & task app for ADHD and differently-wired brains. An Electron shell that wraps the hosted web app (`https://app.differently.work`) into Windows and macOS installers, plus a tiny always-on-top **brain pet** companion window and a tray icon.

**Download:** [Windows .exe](https://github.com/jamesko30601-ui/differently-desktop/releases/latest/download/Differently-Setup.exe) · [macOS .dmg](https://github.com/jamesko30601-ui/differently-desktop/releases/latest/download/Differently.dmg) · or see [differently.work/download](https://differently.work/download.html)

## What the shell adds on top of the web app

- **Auto-update** via electron-updater — the app checks this repo's GitHub Releases (`latest.yml`) and offers "restart to update" in-app (Settings → General). *This repo must stay public for updates to work.*
- **Brain pet**: a small transparent, always-on-top companion window that shows your current focus task/time; double-click to jump back to the app. Toggle & size in app Settings.
- **Tray**: closing the window keeps the pet/tray alive; quit from the tray.
- **Deep-link sign-in**: `differently://` callback so Google sign-in round-trips into the app.
- **Frameless title bar** with theme-colored window controls; external links open in the system browser (http/https only).

Web content itself always comes from `app.differently.work` — most product updates ship by web deploy, no new installer needed. New releases are only required for shell changes (this repo).

## Run locally

```bash
npm install
npm start
```

Point it at a different URL for testing:

```bash
DIFFERENTLY_URL=http://localhost:3000 npm start        # macOS / Linux
set DIFFERENTLY_URL=http://localhost:3000 && npm start  # Windows
```

## Build installers locally

```bash
npm run dist:win   # Windows .exe  (build on Windows)
npm run dist:mac   # macOS .dmg    (build on macOS)
```

Output lands in `dist/`.

## Release (GitHub Actions)

`.github/workflows/build.yml` builds Windows **and** macOS installers and uploads them (with `latest.yml` for auto-update) to a GitHub Release when you push a version tag:

```bash
# 1) bump "version" in package.json, commit
git tag v0.4.5
git push origin v0.4.5
```

Roll back a bad release by deleting it (or marking it draft) — updaters then see the previous latest.

## Notes

- **Unsigned build**: Windows SmartScreen / macOS Gatekeeper warn on first launch. Code signing is a later milestone.
- A Chrome user-agent is set so Google sign-in works inside the window.
- Legal: [Privacy Policy](https://differently.work/privacy.html) · [Terms](https://differently.work/terms.html) · [Refunds](https://differently.work/refunds.html)
