# Tab Tidier

A full-featured Firefox tab manager with window grouping, domain view, sessions, search, drag and drop, mute, suspend and more.

## Features

### Window and tab management
- See all windows and tabs at a glance in a clean card layout
- Rename windows to keep them organised
- Merge all windows into one, or move tabs between windows with drag and drop
- Close an entire window or domain group in a single click
- Pin or unpin tabs from the right-click context menu

### Domain grouping
- Switch to domain view to group all tabs by their root domain
- Resize columns by dragging the dividers between them
- Double-click a column divider to auto-fit it to the longest tab title

### Search and filtering
- Instantly search across all tabs by title or URL
- Move all matching search results into a new window

### Sorting and deduplication
- Sort tabs by domain and title across all windows in one click
- Remove duplicate tabs automatically

### Sessions
- Save your current set of windows and tabs as a named session
- Restore any saved session at any time

### Undo
- Undo the last closed tab or window with a single click
- Bulk-closed tabs are restored into a new window

### Stats and tooltips
- Live tab count badge on the toolbar button
- Hover the toolbar button to see a summary of tabs, windows, pinned, and suspended counts
- Hover any tab to see its full title

### Other
- Mute or unmute tabs
- Suspend (discard) tabs to free up memory
- Light and dark theme
- Resizable columns with persistent widths
- Import and export your tab list as JSON or CSV
- Keyboard shortcut to open Tab Tidier (Ctrl+M)

## Installation

Tab Tidier is available on [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/tab-tidier/). You can also install it manually:

1. Download or clone this repository
2. Open Firefox and go to `about:debugging`
3. Click **This Firefox** in the left sidebar
4. Click **Load Temporary Add-on**
5. Navigate to the repository folder and select `manifest.json`

The extension will remain active until Firefox is restarted. For a permanent installation, install via AMO.

## Screenshots

**Window view** — all open windows and tabs in a masonry card layout.
![Window view](screenshots/screenshot1.png)

**Domain view** — tabs grouped by root domain across every open window.
![Domain view](screenshots/screenshot2.png)

## License

MIT
