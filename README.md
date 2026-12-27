# Evernote → OneNote

[![CI](https://github.com/mooja77/evernote-to-onenote/actions/workflows/ci.yml/badge.svg)](https://github.com/mooja77/evernote-to-onenote/actions/workflows/ci.yml)

Migrate Evernote `.enex` exports into Microsoft OneNote. The desktop app supports
personal and work/school Microsoft accounts; the CLI currently supports personal
accounts only.

## Start here

[**Download Evernote to OneNote for Windows**](https://github.com/mooja77/evernote-to-onenote/releases/latest/download/EvernoteToOneNote-Setup.exe)

Open **EvernoteToOneNote-Setup.exe** from Downloads. On desktop 1.4.7 and later,
setup installs for your Windows account and opens the app automatically. If Windows
shows a warning, check that you downloaded it from the official release below. On a
managed computer, ask your IT team if Windows blocks setup.

[Release details](https://github.com/mooja77/evernote-to-onenote/releases/latest) ·
[Portable ZIP for Windows](https://github.com/mooja77/evernote-to-onenote/releases/latest/download/EvernoteToOneNote-Portable.zip)

The app copies notes from Evernote to OneNote. Open Evernote on Windows or Mac,
export one notebook as an **ENEX** file, and save it somewhere you can find it.
[Evernote export steps](https://help.evernote.com/hc/en-us/articles/209005557-Export-Notes-and-Notebooks-as-ENEX-or-HTML)

In Evernote to OneNote:

1. Choose the Evernote file you saved.
2. Sign in to the Microsoft account where you want the notes to appear.
3. Choose the OneNote section.
4. Start the import.
5. Open OneNote and check the result.

Progress is saved after every successful note. If the import is interrupted, choose
the same export and section again. Renaming the file is fine. If a note matches
another export or older import history, check the page in OneNote before choosing
whether to copy the note. **Copy this note** copies the selected note on its own.
**Retry unfinished notes** checks the whole export again. Practice first with the
[synthetic safe example](examples/safe-example.enex).

- [Searchable help and recovery guide](docs/HELP.md)
- [Captioned short walkthrough with matching written steps](docs/WALKTHROUGH.md)
- [Windows troubleshooting](docs/WINDOWS-TROUBLESHOOTING.md)

## Update or remove the Windows app

To update, finish or stop your import, close the app, then download and run the
latest setup from this page. Use the same Windows account so the app can pick up
the import history it saved there. You can leave the older copy installed.
If you remove it later, move any saved ENEX exports out of its installation folder before uninstalling it.

To remove the app, open **Start → Settings → Apps → Installed apps**, find
**Evernote to OneNote (Windows Setup)**, and choose **Uninstall**. Setup keeps the app's local
import history and sign-in for a future reinstall. To clear the saved sign-in,
sign out in the app before uninstalling. Your Evernote exports and OneNote pages
stay where they are.

---

## Monorepo Layout

```
evernote-to-onenote/
├── packages/
│   ├── engine/    evernote-onenote-engine  — shared import core (ENEX parsing, Graph client, progress ledger, event loop)
│   └── cli/       evernote-to-onenote      — npm CLI with terminal UI, device-code auth, and --output-html
└── apps/
    └── desktop/   evernote-to-onenote-desktop  — Electron desktop app with browser-PKCE auth
```

---

## CLI Users

The Windows EXE opens the desktop app. For terminal commands or automated imports,
install the separate npm command below:

```sh
npm install -g evernote-to-onenote
evernote-to-onenote setup
```

See **[packages/cli/README.md](packages/cli/README.md)** for full usage — flags, auth setup, `--batch`, `--resume`, `--year-sections`, `--output-html`, and more.

## Privacy and support

Exports are read locally. A live import sends converted note content and attachments
only to Microsoft Graph for your OneNote. There is no hosted processing, analytics,
account system, lifecycle email, or customer outreach.

GitHub issues are public. Never attach real exports, notes, private logs, auth caches,
or tokens. Use the safe example or another synthetic reproduction.

- [Ask for help](https://github.com/mooja77/evernote-to-onenote/issues/new?template=bug_report.md)
- [Request a feature](https://github.com/mooja77/evernote-to-onenote/issues/new?template=feature_request.md)

---

## Desktop App

`apps/desktop` is an Electron application for users who prefer a GUI over the command line. It uses browser-based PKCE auth rather than device-code and imports into a fixed OneNote section.

Build a distributable:

```sh
npm run dist -w evernote-to-onenote-desktop
```

---

## Develop

Install all workspace dependencies from the repo root:

```sh
npm install
```

Run all tests:

```sh
npm test
```

Run tests for a single package:

```sh
npm test -w evernote-onenote-engine   # engine only
npm test -w evernote-to-onenote       # CLI only
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the monorepo architecture, import-core event contract, and auth boundary documentation.
