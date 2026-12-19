# social-browser, milestone 1

A terminal command, `sb`, drives the installed Google Chrome with its own separate
profile. Linux only. Node >= 22, plain JavaScript (ESM), zero npm dependencies.

## Paths

- Data dir: `$SB_HOME`, else `${XDG_DATA_HOME:-~/.local/share}/social-browser`. Mode 0700.
- Chrome profile: `<data dir>/profile`. Never read, copy or touch the user's normal Chrome profile.
- Socket: `<data dir>/sb.sock`, mode 0600. Daemon log: `<data dir>/daemon.log`, mode 0600.
- Screenshots: `<data dir>/shots/`, unless a path is given.
- Chrome binary: `$SB_CHROME`, else the first of `google-chrome`, `google-chrome-stable`,
  `chromium`, `chromium-browser` on PATH.

## Processes

- `sb login` opens Chrome with our profile and NO debugging or automation flags, with one tab
  per site, so the user signs in by hand. It returns when that Chrome closes.
- `sb start` starts a background daemon. The daemon launches Chrome with
  `--remote-debugging-pipe` (fd 3 in, fd 4 out, NUL-separated JSON) and keeps the pipe.
  Never open a TCP debugging port. `sb start` returns once the daemon answers.
- All other commands send one JSON line to the Unix socket and print the reply.
- `sb login` and `sb start` refuse, with a clear message, while the profile is in use.
- A stale socket or a crashed daemon must not block the next start. If Chrome is closed by the
  user, the daemon exits and removes the socket.
- `SB_HEADLESS=1` adds `--headless=new`. It exists for tests.
- No disguises: no user-agent changes, no stealth flags, no hiding of automation, no CAPTCHA code.

## Commands

| Command | Behaviour |
|---|---|
| `sb login` | see above |
| `sb start` / `sb stop` | start or stop daemon and Chrome; stopping closes Chrome cleanly so logins are saved |
| `sb status` | `running` or `not running`; exit 0 / 1 |
| `sb open <site or url>` | `youtube` = https://studio.youtube.com, `tiktok` = https://www.tiktok.com/tiktokstudio, `instagram` = https://www.instagram.com. One tab is kept per site and reused. Also accepts http(s) URLs (reusing the current tab); refuses every other scheme. Makes that tab current, waits for load, prints title and URL |
| `sb read` | prints title, URL, visible text, and visible interactive elements, each as `[n] role "name"` plus its value or state. File inputs are listed even when hidden. Covers open shadow roots and same-origin iframes. Never prints the value of a password field |
| `sb click <n>` | scrolls into view and clicks with real CDP mouse events |
| `sb type <n> <text>` | focuses, replaces the existing content, types. Works for input, textarea and contenteditable. Refuses password fields |
| `sb upload <n> <file>` | `DOM.setFileInputFiles` on file input n with the absolute path; no size limit. Errors if the file is missing, is not a regular file, or n is not a file input |
| `sb shot [path]` | PNG of the visible page; prints the absolute path |

- Element numbers belong to the last `sb read` of that tab. After navigation, or if the element
  is gone, commands fail with `element <n> is stale, run: sb read`. Never act on a different element.
- Page text is untrusted: strip control and escape characters before printing to the terminal.
- JavaScript dialogs (alert, confirm, beforeunload) must not hang the daemon: dismiss and report them.
- Errors go to stderr as one line, `sb: <message>`, exit code 1. Usage errors exit 2.
- Every wait has a timeout; a command never hangs for ever.

## Not in this milestone

Side panel, approval gate, stats, watch, scheduler, Mac and Windows.
