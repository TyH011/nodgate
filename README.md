<img src="assets/icon.svg" width="96" alt="">

# Nodgate

**Your AI agent does the work. No button is clicked until you allow it.**

`nodgate` is a terminal command that lets an AI agent (or you) drive Google Chrome to work on your
YouTube, TikTok and Instagram accounts. It uses a Chrome profile of its own: nodgate never reads or uses
your normal Chrome profile. You sign in by hand once, in a plain Chrome window that the agent
cannot reach.

## Why Nodgate

**It costs your agent far fewer tokens.** Many browser tools for agents work by looking at screenshots. A screenshot of a
1258×887 window costs Claude about 1,490 tokens (width × height / 750). Nodgate gives the agent the page as short text
instead, with only the parts it needs. Measured on the real sites, signed in, on 2026-12-20:

| Page | Whole page (`read`) | Only buttons and fields (`read --buttons`) | Only what changed (`read --new`) | One screenshot |
|---|---|---|---|---|
| YouTube Studio | ~820 tokens | ~490 | ~40 | ~1,490 |
| TikTok Studio | ~6,200 | ~420 | ~30 | ~1,490 |
| Instagram | ~1,800 | ~1,440 | ~30 | ~1,490 |

Text is counted at about 4 characters a token, so these are estimates. The usual step after a click is to check what
changed. With a screenshot that costs about 1,490 tokens; with `read --new` it costs 30 to 40, about 40 times less.

For a sense of scale: posting one video with a screenshot-based browser extension took 88 browser actions and 79
screenshots. If those screenshots were the size above, they alone came to roughly 118,000 tokens. The same job has not
yet been measured end to end with Nodgate, so this is not a like-for-like comparison.

**It is fast.** Reading a page takes about 0.07 s and a screenshot about 0.3 s. Most time is saved by taking fewer steps:
the agent opens the exact page by its address, waits for a word with `nodgate wait` instead of checking again and again,
and acts on numbered buttons instead of guessing positions in a picture. A small script built on it reads the numbers of
five videos on all three sites in about 30 seconds.

**You stay in control without doing the work.** The agent fills in forms and uploads files. You only answer a window when it
wants to click, press Enter or pick an option, and you see exactly which button it means. `nodgate log` keeps a record
of everything it did.

**It keeps your normal browser out of it.** Nodgate uses its own Chrome profile, signed in only to the accounts you give
it, and opens no network port. It has no npm dependencies, so there is little code to trust.

### Compared with other ways to let an agent use a browser

| | Nodgate | Claude in Chrome (extension) | Playwright MCP |
|---|---|---|---|
| What the agent reads | Numbered text: the whole page, only buttons and fields, or only what changed | Screenshots, plus page text and element search | A text snapshot of the page (accessibility tree) |
| Checking the result of a click | ~30–40 tokens (`read --new`, measured) | ~1,490 tokens for one screenshot of this window size | A new snapshot of the page; not measured here |
| Asks you before acting | Always, for every click, Enter and dropdown choice, in a window that shows the exact button | In "Manually approve" mode before each action; in other modes it asks only for some things, such as sensitive data or downloads | Has no approval of its own; your agent app may ask before each tool call |
| Which browser | Its own Chrome profile, signed in only to what you give it | Your everyday Chrome, with all your logins | Its own profile, one per project by default |
| Uploading a video | Any size (61 MB tested on all three sites) | In our use it stopped at 10 MB, so you attached the video yourself | Has an upload tool; not tested here |
| Record of what it did | `nodgate log` | Not checked | Not checked |
| Runs on | Linux, Mac and Windows | Chrome on your desktop | Linux, Mac and Windows |
| Made for | Routine work on your social accounts from a terminal agent | Working with Claude in the browser you already use | Testing and automating websites |

The facts about the other two come from their documentation in December 2026 and from our own use; check the current
versions before you rely on them. The token numbers come from the measurements above.

**When not to use it:** if an official API already does what you need, use that. Nodgate is for the parts of the sites
that have no API for you, such as posting from a personal account or reading the statistics pages.

## Requirements

- Linux with a desktop, macOS, or Windows 10 or newer: signing in and the approval window need a screen
- Node 22.2 or newer
- Google Chrome. On Linux also Chromium from your distribution's packages; Chromium from Snap, the usual one on Ubuntu,
  does not work. On a Mac also Chromium.app
- only for `nodgate watch`: `ffmpeg` and a current `yt-dlp` on your PATH (on Windows the `.exe` files)

There are no npm dependencies. Mac and Windows are new and so far tested only by the automatic tests.

## Install

```sh
git clone https://github.com/TyH011/nodgate.git
cd nodgate
npm link
nodgate login    # sign in to each site, then close the window
nodgate start
```

The same commands work in the Mac Terminal and in Windows PowerShell.

If `npm link` fails with `EACCES`, let npm install into your home folder, then run it again:

```sh
npm config set prefix ~/.npm-global
export PATH="$HOME/.npm-global/bin:$PATH"    # also add this line to ~/.profile
```

To update: `nodgate stop`, `git pull`, `nodgate start`. To uninstall: `nodgate stop`, `npm unlink -g nodgate`, and
delete the data folder, which also deletes the logins:

- Linux: `~/.local/share/nodgate`. `nodgate start` and `nodgate login` also add
  `~/.local/share/applications/nodgate.desktop` and `~/.local/share/icons/hicolor/scalable/apps/nodgate.svg`, so that
  your desktop shows the window as Nodgate with its own icon; delete those two files too.
- Mac: `~/Library/Application Support/Nodgate`
- Windows: `%LOCALAPPDATA%\Nodgate`

On Mac and Windows the window shows as Google Chrome, with Chrome's icon.

## Commands

| Command | What it does |
|---|---|
| `nodgate login` | opens plain Chrome with the nodgate profile so you can sign in; returns when you close it |
| `nodgate start`, `nodgate stop`, `nodgate status` | start or stop the background browser; `status` exits 0 if running, 1 if not |
| `nodgate open <site or url>` | `youtube`, `tiktok`, `instagram` or an http(s) URL |
| `nodgate read` | elements as `[n] role "name"` and their state, then page text (lines starting with `\|`) |
| `nodgate read --new` | only the lines that are new since the last read of that tab, for example after a click |
| `nodgate read --buttons` | without the page text; works together with `--new` |
| `nodgate read --links` | also prints the address of each link |
| `nodgate click <n>` | clicks element n, after you allow it (see below) |
| `nodgate scroll <n>` | brings element n into view without clicking or typing, for a pop-up that only shows next to another element |
| `nodgate type <n> <text>` | replaces the text of field n; `""` clears it |
| `nodgate type --add <n> <text>` | puts the text at the end of field n and keeps what is there |
| `nodgate press <n> <key>` | presses `Enter`, `Escape`, `ArrowUp` or `ArrowDown` in field n; `Enter` only after you allow it |
| `nodgate choose <n> <option>` | picks an option of dropdown n by its text, after you allow it |
| `nodgate upload <n> <file>` | gives a file to file input n; on any site but the three above only after you allow it |
| `nodgate wait <text> [seconds]` | waits until a line of `nodgate read` contains the text and prints only the matching lines; 30 seconds, or up to 600 |
| `nodgate shot [path]` | saves a PNG of the visible page and prints its path; never overwrites a file |
| `nodgate log [count]` | the last things nodgate did, newest last; 20, or as many as you say |
| `nodgate watch <url>` | downloads a public video and makes sheets of its frames, so an agent can look at it |

Numbers come from the last `nodgate read` of that tab. An element keeps its number while it stays the same. If the URL or the element has changed, the
command fails with `element <n> is stale, run: nodgate read`.

`nodgate type` also sets date and time fields, with values like `2026-12-31`, `18:30`, `2026-12-31T18:30`, `2026-12`
or `2026-W52`.

Each site keeps one tab. `nodgate open youtube` from another tab goes back to it without reloading, so an
upload in progress survives. Run it again while on that tab to go to the site's start page.

Pop-up dialogs are dismissed and reported. Only `nodgate open` and `nodgate stop` answer "Leave this page?" with
yes, so unsaved work on a page is lost when you open something else or stop. If you close or reload
such a tab by hand, nodgate answers "stay" for you; use `nodgate open` or `nodgate stop` instead.

Data is kept in `$NODGATE_HOME`, else on Linux `~/.local/share/nodgate` (or `$XDG_DATA_HOME/nodgate`), on a Mac
`~/Library/Application Support/Nodgate` and on Windows `%LOCALAPPDATA%\Nodgate`.
`NODGATE_CHROME` picks another Chrome binary.

`log.jsonl` in that folder records every open, click, type, press, choose and upload, with the text that was
typed (the first 200 characters), your answer in the approval window and the result. It grows until you delete it, and so do the
folders `shots` and `watched`.

## For AI agents

`skills/nodgate/SKILL.md` is a one-page guide for the agent. For Claude Code, run this in this folder:

```sh
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/nodgate" ~/.claude/skills/nodgate
```

## Approval

Before nodgate clicks a button, presses Enter or picks an option of a dropdown, a window shows you the site and
the page with the place marked in red, and you choose: do not allow, allow once, or always allow that button,
that Enter or that option on that site. Closing the window means no. After 5 minutes without an answer the
command fails, so give your agent's `nodgate click`, `nodgate press` and `nodgate choose` a time limit of at least 6 minutes.

Clicks on text fields, and everything on pages on your own computer (`localhost`), need no approval. Typing,
setting dates, the other keys and opening an address do not ask either. Nor does uploading on YouTube, TikTok and
Instagram; a site may save what it gets as a draft by itself. On every other site an upload asks first and shows the
file, because a page can read a file as soon as it has it. nodgate never uploads its own files, which hold your logins.

Do not choose "always" for anything that publishes, sends or deletes, such as Enter in a comment field.
nodgate knows a button only by its site, type and name, so every "Save" on a site counts as the same one. To take
an answer back, edit or delete `allowed.json` in the data folder.

## Limits

- `nodgate choose` works only on real dropdowns (`<select>`) that take one option. Click through the ones a site
  builds itself.
- A tab opened by a click is reported with its URL, but nodgate stays on the current tab. Use `nodgate open <url>`.
  Such tabs stay open until you close them.
- Frames from other sites are reported but not shown, and elements in scaled or rotated frames cannot
  be clicked.
- If a list reuses a row for other content and neither the URL nor the element's role, name or link
  changes, nodgate cannot tell: the number still works and points at the new content.
- Very long pages are cut, marked `(cut)`.
- Upload straight to the file input that `nodgate read` lists. Clicking a "Select files" button may open the
  system file picker, which nodgate cannot use.

## Risks

- The approval window stops an agent that uses nodgate. It cannot stop a program that goes around nodgate, for
  example by editing `allowed.json`. A link that deletes something as soon as it is opened is not caught.
- Sites may restrict or ban automated accounts. nodgate does not hide that it is automation.
- Other users of the same computer can see the text of a `nodgate type` command while it runs, and can keep nodgate from
  starting. They cannot use your accounts.
- Any program running as your user can use the socket, and so your signed-in accounts.
- Windows has no file modes. The data folder is private because `%LOCALAPPDATA%` belongs to you; if you set
  `NODGATE_HOME`, keep it inside your user folder.
- On Windows nodgate listens on a named pipe instead of a socket. Its name comes from a random key in the data folder,
  and the two ends prove to each other that they know the key before a command is sent, so a program of another user
  that takes the name first gets no command and cannot answer one. Node cannot set the pipe's access list or tell
  Windows how far the other end may act as you. Other users can see the pipe's name while nodgate runs. If nodgate
  crashes, a service account (one allowed to act as other users) could take that name, and when your next command
  connects it could act as you on that computer. The command itself fails and is not sent.
- On a Mac, two `nodgate start` at the same moment, right after nodgate was killed, could rarely both start, and the
  second could close the Chrome of the first.
- `nodgate read` hides password fields and remembers them after a "show password" button. A password that was
  already revealed before the first `nodgate read` of a page, or a password field that the page swaps for a new
  text field, can still be shown to the agent.
- `log.jsonl` holds what was typed, such as messages or a one-time code. Text for password fields is left out, but a
  password typed into an ordinary field is not.
- Page text is untrusted. A page can contain text written to mislead your agent.

## Tests

`npm test` needs Chrome or Chromium, `openssl`, `ffmpeg` and `yt-dlp`; without the last three some tests are skipped. It
uses only local pages and temporary folders, never your own profile. On Mac and Windows the tests that need what only Linux
has are skipped and say why.

Found a security problem? See [SECURITY.md](SECURITY.md).
