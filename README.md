# Aprimo Admin Tools

A standalone desktop app (Electron) with tools for Aprimo administrators. Sign in once with your Aprimo credentials and access all tools from a single home screen.

> **This is a sample tool.** Embedding a client secret in a desktop application is acceptable for internal use by a small number of trusted admins, but a server-side token broker is recommended for broader distribution.

## Install

Download the installer for your platform from the [latest release](https://github.com/ViraniAJ/aprimo-admin-tool/releases/latest). The builds are not signed with an Apple or Microsoft developer certificate, so each platform needs one extra step the first time.

### macOS (Apple Silicon)

1. Open the `.dmg` and drag **Aprimo Admin Tools** into **Applications**.
2. **Before opening it**, run this once in Terminal. Without it, macOS reports that the app "is damaged and can't be opened" and offers to move it to the Trash:

   ```
   xattr -cr "/Applications/Aprimo Admin Tools.app"
   ```

3. Open the app from Applications.

The app is not actually damaged. The command removes the "downloaded from the internet" flag that makes macOS reject unsigned apps. If you already saw the message, click **Cancel** (not Move to Trash), run the command, and open the app again.

If macOS still refuses, re-sign the app on your machine, then open it again:

```
codesign --force --deep --sign - "/Applications/Aprimo Admin Tools.app"
```

### Windows

Run the installer. If **Windows protected your PC** appears, choose **More info**, then **Run anyway**. On company-managed PCs, IT policy may block unsigned apps entirely; ask IT to allow it.

### Then

Set up the Aprimo registration as described in [One-time Aprimo setup](#one-time-aprimo-setup), including **Enable Refresh Token**, and sign in.

## Tools

### Classifications Exporter
Export your classification tree to Excel. For every selected node: hierarchy path, ID, system name, localized names for the languages you pick, parent info, and an optional record count. Downloads as `classifications.xlsx`.

### Data Model Explorer
Select any field definition to see a visual graph of everywhere it is used — field groups, content types, classifications, cross-field expression references, and rules.

### Bulk Versioning
Pick classifications from the tree (a parent includes all of its children), then drop updated files or a whole folder. Each local file is matched by name to the record whose master file has the same or a similar name, ignoring revision markers like `_v2` or `final`, sizes like `10x10`, and counters like `(002)`. Matches are colour-coded by confidence and can be filtered; records can also be picked manually. Hovering a row compares the current version in Aprimo with the proposed file. Version one row at a time, or everything in the current filter. Each file is uploaded and added as a new version of the record's master file; nothing is created or deleted.

### Bulk Previews
The same matching flow as Bulk Versioning, but each matched file is added as a **preview** on the record's current master file version; the master file itself is not changed. Useful for dropping a folder of rendered thumbnails or alternate previews onto existing records.

### Additional Files
Two tabs:

- **Find records**: find the records that have, or are missing, an additional file such as a particular crop (by type, label, or text in the label or file name), from every record, a search, classifications, a collection, or a CSV/Excel/pasted list of record ids. Then export them to CSV, or add them to a static collection (an existing one, or one created here). The scan counts first. Up to 500,000 records it reads them all and shows the matches as they arrive. Above that (or with **Run in chunks to a file** ticked) you set the rule on a sample of the first 10,000 records, then **Find in all records, in chunks, to a file** reads every record 500 at a time and writes only the matches to a CSV (`record_id,record_title,master_file,matching_files,additional_files`, unreadable records listed in `<name>-unread.csv`). It can be paused and resumed, even after quitting the app. **Add record IDs from a file to a collection** then adds the ids from that file, or any CSV with a record id column, to a static collection 100 at a time, optionally splitting a new collection every N records ("Name (part 1)", "(part 2)"…), also resumable. Records that can't be read never count as "missing".
- **Clean up**: pick a collection, classifications, or upload record ids, scan every record's master file latest version, and remove additional files such as renditions, crops and trims in bulk, filtered by type, label, format and origin. Files with public links are hidden by default; a confirmation dialog states counts, size and records before anything is removed. Master files and versions are never touched. Exports CSVs of the shown list, the selection and the outcome log.

Find records is shared with the [Aprimo Builder Tools](https://github.com/ViraniAJ/aprimo-builder-tools-chrome-extension) Chrome extension: the sources in `bulk-versioning/src` are the same apart from `lib/browser-files.ts` (here a thin layer over the Save dialog and the main process's file writer), the API token in `additional-file-finder.tsx`, and the Save-dialog wording in `large-find-cards.tsx`. Resume points are kept in the app's IndexedDB (`aprimo-builder-tools-jobs`).

### Metadata Export

Exports record metadata to CSV for every record, a search expression, a collection, or an uploaded list of record ids. Pick the fields (option and classification values come out as names), one language or all, and preview five rows before exporting. Built for hundreds of thousands of records: keyset paging by created date in pages of 1,000, paced and retried requests, the file streamed to disk, a new file every million rows, and a checkpoint after each page so a stopped export resumes where it left off. The paging approach follows Aprimo's [DAM Metadata Extract Utility](https://github.com/Aprimo-Connect/dam-metadata-extract-utility) (BSD-3-Clause).

Bulk Versioning, Bulk Previews, Additional Files and Metadata Export share one React page. Bulk Versioning, Bulk Previews and Clean up are the desktop build of the corresponding pages in [virani-editor-tools](https://github.com/ViraniAJ/aprimo-editor-tools). Its source lives in `bulk-versioning/src` (React + Tailwind, bundled by esbuild into `renderer/bulk-versioning.js` and `.css`) and runs as its own page so its styles never touch the other tools. The matching logic in `bulk-versioning/src/lib` is shared with the web version; keep the two in step when changing it.

## How auth works

Sign-in uses the OAuth 2.0 **Authorization Code + PKCE** flow with a **loopback redirect** (RFC 8252 — the pattern recommended for native apps):

1. Enter your Aprimo **environment**, **client ID**, and **client secret** once.
2. The app opens your **system browser** to Aprimo's sign-in page — SSO, MFA, and password managers all work normally.
3. After sign-in, Aprimo redirects to `http://127.0.0.1:3002/callback`, which a local listener inside the app catches.
4. The app exchanges the code for tokens directly against Aprimo and stores them encrypted using your **OS keychain key** (via Electron `safeStorage`) — never in plaintext, never in the shipped binary.

The app requests `offline_access` and refreshes tokens silently, so the registration **must** have **Enable Refresh Token** turned on (see setup below). Without it, the access token expires after about an hour and the app sends you back to the sign-in screen, which interrupts long jobs such as a Bulk Versioning run.

### One-time Aprimo setup

In Aprimo, go to **Settings → Registrations** and create (or edit) a registration:

- **Grant type:** Authorization Code with PKCE
- **Redirect URI:** `http://127.0.0.1:3002/callback` (this exact string)
- **Enable Refresh Token:** turned on. **Required.** The tools keep you signed in by refreshing your token in the background; without this setting your session ends when the access token expires.

Note the **Client ID** and **Client Secret** — you'll enter them in the app on first launch.

### SSO users

Because sign-in happens in the system browser, SSO and MFA work automatically — Aprimo redirects to your identity provider (Okta, Azure AD, Ping, etc.) and the app only receives the resulting code.

Two things to verify on the Aprimo side:

- The redirect URI (`http://127.0.0.1:3002/callback`) must be registered on the same PKCE registration your SSO users authenticate through.
- The client secret is still required for SSO users. The secret authenticates the *app* to Aprimo at the token-exchange step; SSO authenticates the *person*. They are separate concerns.

### Security note

Your Client ID and Secret are encrypted using your OS keychain key and stored locally on this machine. They are sent only to Aprimo over HTTPS during the OAuth token exchange — never transmitted anywhere else by the application.

To keep deployment simple for this sample tool, the client secret is stored locally on each machine rather than behind a server-side token broker. Because the tool uses PKCE with the signed-in user's credentials, it inherits that user's full Aprimo permissions — there is no way to restrict scope at the registration level. For a production build, consider rethinking the auth model: a dedicated service account with read-only permissions, or a server-side token broker that authenticates with a least-privilege identity.

## Run locally

```bash
npm install
npm start        # bundles the renderer and Bulk Versioning, then launches the app
```

## Build a distributable

```bash
npm run build          # current OS
npm run build:win      # Windows (NSIS installer)
npm run build:mac      # macOS (.dmg)
npm run build:linux    # Linux (AppImage)
```

Output lands in `dist/`. GitHub Actions builds all three platforms automatically — see `.github/workflows/build.yml`. Push a `v*` tag to create a GitHub Release with installers attached.

## Project layout

```
electron/
  auth.js       PKCE flow, loopback listener, token exchange, refresh, keychain storage
  main.js       Window creation and IPC wiring
  preload.js    Secure IPC bridge to the renderer
renderer/
  app.js        Main renderer entry point, classifications exporter logic
  data-model.js Data model explorer logic (Cytoscape graph)
  index.html    UI shell and styles
  bulk-versioning.html  Bulk Versioning page (loads the built .js and .css)
bulk-versioning/
  src/          Bulk Versioning source: page, matching logic, UI components
build/
  icon.png      App icon (source; electron-builder converts per platform)
.github/
  workflows/
    build.yml   CI — builds and releases on all platforms
```
