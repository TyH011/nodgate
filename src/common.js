import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join, posix, resolve, win32, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const SITES = {
  youtube: 'https://studio.youtube.com',
  tiktok: 'https://www.tiktok.com/tiktokstudio',
  instagram: 'https://www.instagram.com',
};

/** The keys of nodgate press, as CDP wants them. */
export const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
};

// Page text is untrusted: drop control, text-direction and invisible characters before the terminal sees them.
export const clean = (s) => s.replace(/\t/g, ' ')
  .replace(/(?!\n)\p{Cc}|[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u2069\u3164\ufe00-\ufe0e\ufeff\uffa0\u{e0000}-\u{e01ef}]/gu, '')
  // the zero-width joiner stays only inside emoji like the family one
  .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d|\u200d(?!\p{Extended_Pictographic})/gu, '');

/** The data dir for an OS, before it is made absolute. */
export function dataDir(platform, env, home) {
  if (env.NODGATE_HOME) return env.NODGATE_HOME;
  if (platform === 'darwin') return posix.join(home, 'Library/Application Support/Nodgate');
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Nodgate');
  return posix.join(env.XDG_DATA_HOME || posix.join(home, '.local/share'), 'nodgate');
}

export function paths() {
  const dir = resolve(dataDir(process.platform, process.env, homedir()));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // on Windows this only clears the read-only bit; %LOCALAPPDATA% is private to the user
  const home = realpathSync(dir);
  // Windows has no chmod: a folder outside the user's own is often writable by other users.
  // .native: long names on both sides, a temp path may read C:\\Users\\RUNNER~1
  if (process.platform === 'win32' && !`${realpathSync.native(dir).toLowerCase()}\\`.startsWith(`${realpathSync.native(homedir()).toLowerCase()}\\`)) {
    throw new Error(`on Windows the data folder must be inside your user folder (${homedir()}): ${dir}`);
  }
  // on Windows the daemon listens on a named pipe, and this file holds the pipe's key
  const sock = join(home, process.platform === 'win32' ? 'nodgate.key' : 'nodgate.sock');
  const max = process.platform === 'darwin' ? 103 : 107; // sun_path without its NUL
  if (process.platform !== 'win32' && Buffer.byteLength(sock) > max) throw new Error(`data dir path is too long for a Unix socket: ${home}`);
  return { home, sock, profile: join(home, 'profile'), log: join(home, 'daemon.log'), shots: join(home, 'shots'),
    allowed: join(home, 'allowed.json'), actions: join(home, 'log.jsonl'), watched: join(home, 'watched') };
}

/** Windows: the daemon's pipe is named after a random key in the data dir, so nobody can create it first. */
export const pipeName = (key) => `\\\\.\\pipe\\nodgate-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
/** Windows: shows the other end of the pipe that this end holds the key. */
export const proof = (key, who, nonce) => createHmac('sha256', key).update(`${who}:${nonce}`).digest('hex');
export const sameProof = (a, b) => {
  if (typeof a !== 'string') return false;
  const [x, y] = [Buffer.from(a), Buffer.from(b)]; // compare bytes: one character can be several
  return x.length === y.length && timingSafeEqual(x, y);
};

/** True if file is one of nodgate's own files (not shots or watched), under any spelling the system accepts. */
export function ownFile(file, home, platform = process.platform) {
  // .native gives the name as stored: long names, true case, no \\?\ prefix, no trailing dots
  const realOf = platform === 'linux' ? realpathSync : realpathSync.native;
  const fold = (f) => (platform === 'linux' ? f : f.toLowerCase());
  const real = fold(realOf(file));
  if (platform === 'win32' && !/^[a-z]:\\/.test(real)) return true; // not a plain local path: refuse rather than guess
  const base = fold(realOf(home)) + sep;
  return real.startsWith(base) && !['shots', 'watched'].some((d) => real.startsWith(base + d + sep));
}

/** The files that may be Chrome, in order. */
export function chromeCandidates(platform, env, home) {
  if (platform === 'darwin') {
    return ['/Applications', posix.join(home, 'Applications')].flatMap((apps) => [
      posix.join(apps, 'Google Chrome.app/Contents/MacOS/Google Chrome'), posix.join(apps, 'Chromium.app/Contents/MacOS/Chromium')]);
  }
  if (platform === 'win32') {
    return [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)
      .map((dir) => win32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
    .flatMap((name) => (env.PATH || '').split(posix.delimiter).map((dir) => posix.join(dir, name)));
}

export function findChrome() {
  if (process.env.NODGATE_CHROME) return process.env.NODGATE_CHROME;
  for (const file of chromeCandidates(process.platform, process.env, homedir())) {
    try { accessSync(file, constants.X_OK); return file; } catch {}
  }
  throw new Error('Google Chrome not found, install it or set NODGATE_CHROME');
}

export function chromeArgs(profile, ...rest) {
  // --class: the Linux desktop shows the window as Nodgate, not as another Google Chrome
  return [`--user-data-dir=${profile}`, ...(process.platform === 'linux' ? ['--class=nodgate'] : []), '--no-first-run', '--no-default-browser-check',
    ...(process.env.NODGATE_HEADLESS === '1' ? ['--headless=new'] : []),
    ...(process.env.NODGATE_HEADLESS === '1' ? JSON.parse(process.env.NODGATE_TEST_FLAGS || '[]') : []), ...rest]; // for tests on Windows, which cannot wrap Chrome in a script
}

/** Throws if Chrome could not make its profile folder: it runs anyway, but forgets every login. */
export function checkProfile(profile) {
  if (!existsSync(profile)) throw new Error(`Chrome cannot write to ${profile}. Chromium from Snap is not supported: install Google Chrome or set NODGATE_CHROME`);
}

export function needDisplay() {
  if (process.platform !== 'linux') return; // a Mac or Windows desktop session always has a screen
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.NODGATE_HEADLESS === '1') return;
  throw new Error('no display found: nodgate needs a desktop session, for signing in and for the approval window');
}

// GNOME ignores an entry whose program is not found, and `nodgate` may not be on PATH
const quote = (s) => `"${s.replace(/["`$\\]/g, '\\$&')}"`;

/** Lets the desktop show nodgate's window with its own name and icon. Hidden from the app menu. GNOME Shell may not
 * find a new icon by its theme name, so the entry gives the file. */
export function desktopEntry() {
  if (process.platform !== 'linux') return;
  const share = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
  const icons = join(share, 'icons/hicolor/scalable/apps');
  mkdirSync(icons, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../assets/icon.svg', import.meta.url)), join(icons, 'nodgate.svg'));
  mkdirSync(join(share, 'applications'), { recursive: true });
  writeFileSync(join(share, 'applications/nodgate.desktop'), `[Desktop Entry]
Type=Application
Name=Nodgate
Comment=The browser your AI agent drives, with your approval
Icon=${join(icons, 'nodgate.svg')}
Exec=${[process.execPath, fileURLToPath(new URL('../bin/nodgate.js', import.meta.url))].map(quote).join(' ')} start
StartupWMClass=nodgate
NoDisplay=true
`);
}

/** Polls until fn() is truthy; returns false if that takes longer than ms. */
export async function until(fn, ms) {
  for (const end = Date.now() + ms; !fn();) {
    if (Date.now() > end) return false;
    await sleep(20);
  }
  return true;
}

// Chrome's own lock is a symlink "<host>-<pid>" that survives a crash, so check the process too.
// On Windows it is a file that Chrome holds open and that goes away with it; it names no process.
function chromeUsing(profile, platform) {
  if (platform === 'win32') {
    try { rmSync(join(profile, 'lockfile')); } catch (e) { if (e.code !== 'ENOENT') return { orphan: false }; }
    return null;
  }
  try {
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).match(/-(\d+)$/)[1]);
    const cmd = platform === 'linux' ? readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      : execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return cmd.includes(profile) ? { pid, orphan: cmd.includes('--remote-debugging-pipe') } : null;
  } catch { return null; }
}

const inUse = () => new Error('the profile is in use: nodgate is already running, or a nodgate login window is open');
const listen = (server, where) => new Promise((ok, fail) => {
  server.once('error', (e) => fail(e.code === 'EADDRINUSE' ? inUse() : e));
  server.listen(where, ok);
});
const answers = (file) => new Promise((ok) => {
  const s = net.connect(file).on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
});

// Without abstract sockets a socket file is the lock. link() puts it in place only where there is none.
async function lockFile(server, file) {
  const tmp = `${file}-${randomBytes(3).toString('hex')}`;
  await listen(server, tmp);
  const { ino } = statSync(tmp);
  try {
    try { linkSync(tmp, file); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (await answers(file)) throw inUse();
      renameSync(tmp, file); // nobody answers: a nodgate that was killed left it
      // shortcut: two starts that both find it stale within these 300 ms could both win; flock() would not, but Node has none
      await sleep(300);
      if (statSync(file).ino !== ino) throw inUse();
    }
  } finally { rmSync(tmp, { force: true }); }
  process.on('exit', () => { try { if (statSync(file).ino === ino) unlinkSync(file); } catch {} });
}

/** Takes the profile for the life of this process, or throws if something is using it. */
export async function claimProfile({ home, profile }, platform = process.platform) {
  const id = createHash('sha256').update(home).digest('hex').slice(0, 32);
  const lock = net.createServer((s) => s.destroy());
  // An abstract socket and a named pipe are atomic locks that the kernel frees even after a kill.
  if (platform === 'linux') await listen(lock, `\0nodgate-${process.getuid()}-${id}`);
  else if (platform === 'win32') await listen(lock, `\\\\.\\pipe\\nodgate-lock-${id}`);
  else await lockFile(lock, join(home, 'lock'));
  // A Chrome with our pipe flag that lost its daemon quits by itself, once it sees the pipe close.
  if (platform === 'win32') {
    if (await until(() => !chromeUsing(profile, platform), 10000)) return;
    throw new Error('the profile is in use by an open Chrome window, close it first');
  }
  // We hold the lock, so a Chrome with our pipe flag lost its daemon. Help if it does not quit.
  for (const signal of [null, 'SIGTERM', 'SIGKILL']) {
    const user = chromeUsing(profile, platform);
    if (!user) return;
    if (!user.orphan) break;
    if (signal) try { process.kill(user.pid, signal); } catch {}
    if (await until(() => !chromeUsing(profile, platform), 5000)) return;
  }
  throw new Error('the profile is in use by an open Chrome window, close it first');
}
