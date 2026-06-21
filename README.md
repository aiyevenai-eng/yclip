# AI Clipboard

macOS desktop clipboard assistant built with Electron. It keeps clipboard history locally and turns selected snippets into AI-friendly Markdown or JSON.

## Run

```bash
npm install
npm start
```

## Build A Mac App

```bash
npm run pack
```

The generated app is:

```text
release/mac-arm64/AI Clipboard.app
```

## Shortcuts

- `Option + Space`: show or hide the app
- `Command + Shift + V`: show or hide the app

## Features

- Local clipboard history for text, code, links, paths, HTML, and images
- Search and type filters
- Favorite, pin, delete, and clear unpinned records
- Pause or resume clipboard capture
- Copy selected records as Markdown or JSON for AI context
- Menu bar tray entry for quick access

All clipboard data is stored locally under Electron's app data directory. Nothing is uploaded.
