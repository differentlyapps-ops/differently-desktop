# Differently — Desktop

Electron shell that wraps the hosted web app (`https://app.differently.work`)
into Windows and macOS installers. Unsigned MVP.

## Run locally

```bash
npm install
npm start
```

Point it at a different URL for testing:

```bash
DIFFERENTLY_URL=http://localhost:3000 npm start   # macOS / Linux
set DIFFERENTLY_URL=http://localhost:3000 && npm start   # Windows
```

## Build installers locally

```bash
npm run dist:win   # Windows .exe  (build on Windows)
npm run dist:mac   # macOS .dmg    (build on macOS)
```

Output lands in `dist/`.

## Automated builds (GitHub Actions)

`/.github/workflows/build.yml` builds Windows **and** macOS installers and
uploads them to a GitHub Release. It runs when you push a version tag:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The installers appear on the repo's Releases page. Stable download links:

- Windows: `https://github.com/<OWNER>/differently-desktop/releases/latest/download/Differently-Setup.exe`
- macOS:   `https://github.com/<OWNER>/differently-desktop/releases/latest/download/Differently.dmg`

## Notes

- **Unsigned build**: Windows SmartScreen / macOS Gatekeeper will warn on first
  launch. Code signing is a later milestone.
- A Chrome user-agent is set so Google sign-in works inside the window.
- External links open in the system browser; the app + auth stay in-window.
