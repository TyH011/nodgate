# social-browser

`sb` is a terminal command that lets an AI agent (or you) drive Google Chrome to work on your
YouTube, TikTok and Instagram accounts. It uses a Chrome profile of its own: sb never reads or uses
your normal Chrome profile. You sign in by hand once, in a plain Chrome window that the agent
cannot reach.

## Requirements

Linux, Node 22.2 or newer, and Google Chrome (or Chromium). No npm dependencies. `sb watch` also needs
a current `yt-dlp`, and `ffmpeg`.

## Install

```sh
npm link      # in this folder
sb login      # sign in to each site, then close the window
sb start
```

## Commands

| Command | What it does |
|---|---|
| `sb login` | opens plain Chrome with the sb profile so you can sign in; returns when you close it |
| `sb start`, `sb stop`, `sb status` | start or stop the background browser; `status` exits 0 if running, 1 if not |
| `sb open <site or url>` | `youtube`, `tiktok`, `instagram` or an http(s) URL |
| `sb read` | elements as `[n] role "name"` and their state, then page text (lines starting with `\|`) |
| `sb read --new` | only the lines that are new since the last read of that tab, for example after a click |
| `sb read --buttons` | without the page text; works together with `--new` |
| `sb read --links` | also prints the address of each link |
| `sb click <n>` | clicks element n, after you allow it (see below) |
| `sb type <n> <text>` | replaces the text of field n; `""` clears it |
| `sb upload <n> <file>` | gives a file to file input n |
| `sb shot [path]` | saves a PNG of the visible page and prints its path |
| `sb watch <url>` | downloads a public video and makes sheets of its frames, so an agent can look at it |

Numbers come from the last `sb read` of that tab. An element keeps its number while it stays the same. If the URL or the element has changed, the
command fails with `element <n> is stale, run: sb read`.

Each site keeps one tab. `sb open youtube` from another tab goes back to it without reloading, so an
upload in progress survives. Run it again while on that tab to go to the site's start page.

Pop-up dialogs are dismissed and reported. Only `sb open` and `sb stop` answer "Leave this page?" with
yes, so unsaved work on a page is lost when you open something else or stop. If you close or reload
such a tab by hand, sb answers "stay" for you; use `sb open` or `sb stop` instead.

Data is kept in `~/.local/share/social-browser` (or `$XDG_DATA_HOME/social-browser`, or `$SB_HOME`).
`SB_CHROME` picks another Chrome binary.

## Approval

Before sb clicks a button, a window shows you the site and the page with the button marked in red, and you choose: do not
allow, allow once, or always allow that button on that site. Closing the window means no. After 5 minutes
without an answer the click fails, so give your agent's `sb click` a time limit of at least 6 minutes.

Text fields, links to another page, and pages on your own computer (`localhost`) need no approval.
Typing and uploading do not ask either, and a site may save those as a draft by itself.

Do not choose "always" for a button that publishes, sends or deletes. sb knows a button only by its site,
type and name, so every "Save" on a site counts as the same one. To take an answer back, edit or delete
`allowed.json` in the data folder.

## Limits

- Dropdowns (`<select>`) and date fields cannot be set.
- A tab opened by a click is reported with its URL, but sb stays on the current tab. Use `sb open <url>`.
- Frames from other sites are reported but not shown, and elements in scaled or rotated frames cannot
  be clicked.
- If a list reuses a row for other content and neither the URL nor the element's role, name or link
  changes, sb cannot tell: the number still works and points at the new content.
- Very long pages are cut, marked `(cut)`.
- Upload straight to the file input that `sb read` lists. Clicking a "Select files" button may open the
  system file picker, which sb cannot use.

## Risks

- The approval window stops an agent that uses sb. It cannot stop a program that goes around sb, for
  example by editing `allowed.json`. A link that deletes something as soon as it is opened is not caught.
- Sites may restrict or ban automated accounts. sb does not hide that it is automation.
- Any program running as your user can use the socket, and so your signed-in accounts.
- `sb read` hides password fields and remembers them after a "show password" button. A password that was
  already revealed before the first `sb read` of a page, or a password field that the page swaps for a new
  text field, can still be shown to the agent.
- Page text is untrusted. A page can contain text written to mislead your agent.
