# Nodgate

A terminal command, `nodgate`, drives the installed Google Chrome with its own separate
profile. Linux, macOS and Windows. Node >= 22.2, plain JavaScript (ESM), zero npm dependencies.

## Paths

- Data dir: `$NODGATE_HOME`, else Linux `${XDG_DATA_HOME:-~/.local/share}/nodgate`, macOS
  `~/Library/Application Support/Nodgate`, Windows `%LOCALAPPDATA%\Nodgate`. Mode 0700 (Windows has no modes;
  `%LOCALAPPDATA%` is private to the user).
- Chrome profile: `<data dir>/profile`. Never read, copy or touch the user's normal Chrome profile.
- Socket: Linux and macOS `<data dir>/nodgate.sock`, mode 0600, its path at most 107 (macOS 103) bytes. Windows: a
  named pipe `\\.\pipe\nodgate-<sha256 of the key, 32 hex>`; the key is 32 random bytes in `<data dir>/nodgate.key`, new at
  every start, removed at stop. The client sends `{"nonce"}`, the daemon answers `{"proof"}` = HMAC-SHA256(key,
  `daemon:<nonce>`), and only then the client sends its command with `auth` = HMAC-SHA256(key, `client:<nonce>`).
  Either side closes the pipe on a wrong proof.
- Daemon log: `<data dir>/daemon.log`, mode 0600.
- Screenshots: `<data dir>/shots/`, unless a path is given.
- Chrome binary: `$NODGATE_CHROME`, else on Linux the first of `google-chrome`, `google-chrome-stable`,
  `chromium`, `chromium-browser` on PATH; on macOS `Google Chrome.app`, then `Chromium.app`, in `/Applications`, then
  `~/Applications`; on Windows `Google\Chrome\Application\chrome.exe` in `%PROGRAMFILES%`, `%PROGRAMFILES(X86)%`,
  `%LOCALAPPDATA%`.
- Profile lock, held while login or the daemon runs: Linux the abstract socket `\0nodgate-<uid>-<hash of data dir>`,
  macOS the socket file `<data dir>/lock` (put in place with link(); one that nobody answers is taken over), Windows the
  named pipe `\\.\pipe\nodgate-lock-<hash of data dir>`. With the lock held, a Chrome on the profile that has
  `--remote-debugging-pipe` lost its daemon and is ended (Linux and macOS find it by Chrome's `SingletonLock`; on
  Windows nodgate only waits for it to quit); any other Chrome on the profile makes start and login fail.
- Linux only: `--class=nodgate` and the desktop entry, so the window shows as Nodgate.

## Processes

- `nodgate login` opens Chrome with our profile and NO debugging or automation flags, with one tab
  per site, so the user signs in by hand. It returns when that Chrome closes.
- `nodgate start` starts a background daemon. The daemon launches Chrome with
  `--remote-debugging-pipe` (fd 3 in, fd 4 out, NUL-separated JSON) and keeps the pipe.
  Never open a TCP debugging port. `nodgate start` returns once the daemon answers.
- All other commands send one JSON line to the Unix socket and print the reply.
- `nodgate login` and `nodgate start` refuse, with a clear message, while the profile is in use.
- A stale socket or a crashed daemon must not block the next start. If Chrome is closed by the
  user, the daemon exits and removes the socket.
- `NODGATE_HEADLESS=1` adds `--headless=new`, and `NODGATE_TEST_FLAGS` (a JSON array) adds Chrome flags. They exist
  for tests.
- On Windows signals barely exist: `nodgate stop` is the way to stop.
- No disguises: no user-agent changes, no stealth flags, no hiding of automation, no CAPTCHA code.

## Commands

| Command | Behaviour |
|---|---|
| `nodgate login` | see above |
| `nodgate start` / `nodgate stop` | start or stop daemon and Chrome; stopping closes Chrome cleanly so logins are saved |
| `nodgate status` | `running` or `not running`; exit 0 / 1 |
| `nodgate open <site or url>` | `youtube` = https://studio.youtube.com, `tiktok` = https://www.tiktok.com/tiktokstudio, `instagram` = https://www.instagram.com. One tab is kept per site and reused. Also accepts http(s) URLs (reusing the current tab); refuses every other scheme. Makes that tab current, waits for load, prints title and URL. A page that does not load is an error (`cannot open <url>: ...`), also when Chrome reports nothing and only shows its error page |
| `nodgate read` | prints title, URL, visible text, and visible interactive elements, each as `[n] role "name"` plus its value or state. File inputs are listed even when hidden. Covers open shadow roots and same-origin iframes. Never prints the value of a password field |
| `nodgate click <n>` | scrolls into view and clicks with real CDP mouse events |
| `nodgate scroll <n>` | scrolls element n into view like click does, then prints `scrolled to [n] <label>`. Clicks, types and presses nothing, needs no approval and is not logged. A stale or unknown number is an error |
| `nodgate type <n> <text>` | focuses, replaces the existing content, types. Works for input, textarea and contenteditable. Refuses password fields |
| `nodgate type --add <n> <text>` | like `type`, but puts the text at the end and keeps what is there. `--add` counts only as the first argument |
| `nodgate press <n> <key>` | focuses field n (same fields as `type`, same refusals) and presses one key with real CDP key events: `Enter`, `Escape`, `ArrowUp` or `ArrowDown`. Other keys are a usage error. The caret goes to the end first, unless the field already has the focus. Refuses date and time fields, where an arrow would change the value. If a handler moves the focus during the key, the other field must get neither the character nor the form submit |
| `nodgate choose <n> <option>` | picks an option of a `<select>` by its visible text (whitespace collapsed, exact, case-sensitive) and fires `input` and `change`. Errors when n is not a `<select>`, is disabled, is `multiple`, or when no option, a disabled one, or more than one matches; the error for no match lists the options, cut if long. An `<option label>` is matched by its label. If the page does not keep the choice: exit 1 |
| `nodgate wait <text> [seconds]` | waits until a line of `nodgate read` contains the text (case-sensitive), then prints title, URL and only the matching lines. Default 30 s, at most 600. On timeout: `"<text>" did not appear in <s> s`, exit 1. Does not change what `read --new` compares with, and survives a navigation while it waits. Never matches its own title/url lines. Numbers it prints work at once. Empty text, or seconds that are not a whole number from 1 to 600, are usage errors |
| `nodgate log [count]` | prints the last actions, newest last, default 20. Works without the daemon. A count below 1 is a usage error |
| `nodgate upload <n> <file>` | `DOM.setFileInputFiles` on file input n with the absolute path; no size limit. Errors if the file is missing, is not a regular file, or n is not a file input. Refuses nodgate's own files (profile, logs, `allowed.json`), also through a symlink. Asks first on any host but those of the three sites |
| `nodgate shot [path]` | PNG of the visible page; prints the absolute path. Refuses a path that exists |
| `nodgate watch <url>` | runs yt-dlp (never with the user's config or cookies) and ffmpeg, without the daemon. Saves `video.mp4` and sheets of 10 frames in `<data dir>/watched/`; one frame a second, at most 300. Each tool may take at most 5 minutes |

- Element numbers belong to the last `nodgate read` of that tab. Commands fail with
  `element <n> is stale, run: nodgate read` after navigation, after any URL change (pushState included),
  or if the element is gone, was replaced by a copy, or changed role, name or link target.
  Known limit: a list that reuses a row without changing the URL or the label is not detected.
- An unchanged element keeps its number in the next read; numbers are never reused within a document. So
  numbers stay usable after `read --new`, which prints only new lines and counts the ones that are gone.
  `read --buttons` leaves out page text, `read --links` adds the quoted address of each link.
- Never act on a different element. `click` fails if something else covers the target; it checks
  again after moving the mouse and before pressing. It refuses elements in scaled or transformed
  iframes, and `<select>`. `type` checks before every step that the target still has focus and is not a
  password field; otherwise it fails without changing another field.
- Page text is untrusted: strip control, escape, bidi and zero-width characters before printing to the terminal.
- `read` prints `title: ` and `url: ` lines and starts every body line with `| `, so no page content can
  pass for an element line. Names and titles are collapsed to one line. Long output is cut with a
  visible `(cut)` marker; text and element list are cut separately, so a long text never hides the buttons. One broken element must not make the whole `read` fail.
- A field that was ever seen as a password field stays one, even after a "show password" button.
- JavaScript dialogs must not hang the daemon: dismiss and report them. Only `open` and `stop` may
  accept a beforeunload dialog; a click that would leave such a page stays on it.
- Nothing is skipped silently: `click` reports a new tab and its URL (the current tab
  stays current), and `read` reports
  cross-origin frames it does not show.
- `nodgate stop` when not running prints `not running`, exit 0. `nodgate` without arguments prints usage, exit 2.
  `stop` says so if Chrome had to be killed, because logins may not be saved.
- `nodgate type <n> ""` clears the field. Text starting with `-` is typed literally.
- `nodgate open <site>` from another tab returns to the site's tab without reloading it.
- Errors go to stderr as one line, `nodgate: <message>`, exit code 1. Usage errors exit 2.
- Every wait has a timeout; a command never hangs for ever. A page that never finishes loading delays one command, not all.
- If something fails after a click, Enter or choice has reached the page, the error says that it may already have worked.
- `start` and `login` fail without a display (Linux), and when Chrome cannot write its profile (Chromium from Snap).

## Approval

- `click` asks the person first, in a window that no `nodgate` command can reach. It fails closed: everything
  needs approval except text fields (by tag and by role, not read-only) and loopback hosts. Links ask too, because a page can put any
  action behind one; `open` does not.
- A click never goes to a point where a frame of another site would get it, also not one inside a closed shadow root.
- The page does not notice the window: it keeps the focus, so a list of suggestions stays open.
- Answers: no, once, always. Closing the window, 5 minutes of silence, or a caller that is gone mean no.
- "Always" is kept in `<data dir>/allowed.json` by origin, role and name. Elements without a name or with a cut one cannot get it,
  and neither can uploads. A damaged file stops the action.
- After approval every check on the element runs again, so a button that changed meanwhile is stale.

- `press Enter` and `choose` ask too, with labels `press Enter in <role> "<name>"` and
  `choose "<option>" in <role> "<name>"`; "always" is remembered under that whole label. The other keys do
  not ask. All checks run again after approval, and `choose` never picks an option that changed meanwhile.

## Date and time fields

`type` also works on `<input>` of type date, time, datetime-local, month and week, with the value in the
HTML format (`2026-12-31`, `18:30`). It sets the value and fires `input` and `change`. A value the field
does not take is an error that names the format, and leaves the old value. `""` clears. `--add` is refused, and so are disabled and read-only fields.

## Log

`<data dir>/log.jsonl`, mode 0600, one JSON object per line: `when` (ISO), `host`, `command`, `target`
(label, or the URL for `open`), `text` (for type, at most 200 characters, then ` (cut)`; the file path for
upload; the key; the option), `approval` (`once`, `always`, `remembered`, `no`, `no answer`, or absent when
none was needed), `result` (`ok` or the error). Logged: open, click, type, press, choose, upload, also when
they fail. `read`, `wait`, `shot`, `status` are not. URLs are logged without query and fragment, which can hold
tokens, and without user name and password. Text meant for a password field is never logged; when a `type` fails, its
text is not logged at all. Closing the approval window is `no`; silence or a caller that is gone is `no answer`.
Each entry starts on a new line even after a half-written one. If the log cannot be written the action's reply
gets a `warning:` line; the action itself is not undone or repeated.
`nodgate log` prints one line per action and strips untrusted characters like every other output. A damaged line
in the file is skipped and counted, not fatal.

## Not included

Side panel, stats, scheduler. On Mac and Windows: an app bundle or shortcut with the Nodgate icon.
