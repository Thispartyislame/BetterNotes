# BetterNotes

A free, private, Evernote-style notes app that runs entirely in your web browser.
There's no account, no server and no subscription, and it works offline.

## Features

- **Notebooks**: create, rename, delete, and move notes between them
- **Tags**: add tags to any note, filter by tag, and rename or merge tags everywhere at once
- **Rich text**: headings, bold/italic/underline/strikethrough, highlight, bulleted and numbered lists,
  **checklists**, quotes, code blocks, tables, links, dividers and a date stamp
- **Images and attachments**: paste, drag-and-drop or pick files. Large photos are scaled down automatically.
- **Fast search** across titles, text and tags. Supports `tag:work` and `"exact phrases"`, with highlighted matches.
- **Pinned notes**, sorting (last edited, created, A–Z), word count, created and edited dates
- **Trash** with restore, delete forever and empty trash
- **Import from Evernote** (`.enex`), including formatting, checklists, images, attachments, tags and dates
- **Export**: a full JSON backup (which can be re-imported), or a single note as HTML or Markdown. Print a note.
- **Works offline** and can be installed as an app (PWA). Light and dark themes. Mobile-friendly layout.
- Autosaves as you type. Multiple open tabs stay in sync.

### Keyboard shortcuts
| Keys | Action |
|---|---|
| `Alt` + `N` | New note |
| `/` | Search |
| `Ctrl/⌘` + `S` | Save now |
| `Ctrl/⌘` + `B` / `I` / `U` | Bold / italic / underline |
| `Tab` / `Shift`+`Tab` in a list | Indent / outdent |
| `Ctrl/⌘` + click a link | Open the link |

## Running it

There's no build step. It's plain HTML, CSS and JavaScript, but it has to be served over HTTP (not opened as a `file://`):

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

### Free hosting on GitHub Pages
1. Push this repository to GitHub.
2. Go to **Settings → Pages**, choose **Deploy from a branch**, then pick your branch and the `/ (root)` folder.
3. Your app will be at `https://<your-user>.github.io/<repo>/`.

Netlify, Cloudflare Pages or any static host works too.

## Moving from Evernote
1. In Evernote, right-click a notebook and choose **Export notebook…**, then save it as **.enex**.
2. In BetterNotes, click **⬆ Import** (or drag the `.enex` file onto the window).
   Each `.enex` file becomes a notebook named after the file.

## Where is my data?
Notes are stored in your browser's IndexedDB on that device only. They aren't uploaded anywhere.
That means:
- Clearing your browser's site data deletes your notes. **Use ⬇ Backup regularly.**
- To move notes to another device or browser, take a backup and import it there. Restoring a backup
  merges by note, and the newer version wins.
- There's no automatic cross-device sync yet (see roadmap).

## Project layout
```
index.html          App shell
styles.css          Styles (light/dark, responsive, print)
js/app.js           UI, editor, notebooks, tags, search, import/export
js/db.js            IndexedDB storage
js/enex.js          Evernote .enex importer
js/sanitize.js      HTML sanitizer for pasted and imported content
sw.js               Service worker (offline support)
```

## Roadmap ideas
- Optional sync (e.g. via a small self-hosted server, WebDAV or a cloud folder)
- Reminders, note-to-note links, note history
- Web clipper browser extension
