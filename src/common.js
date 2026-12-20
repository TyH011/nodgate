import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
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

export function paths() {
  const dir = resolve(process.env.NODGATE_HOME
    || join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'nodgate'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const home = realpathSync(dir);
  const sock = join(home, 'nodgate.sock');
  if (Buffer.byteLength(sock) > 107) throw new Error(`data dir path is too long for a Unix socket: ${home}`);
  return { home, sock, profile: join(home, 'profile'), log: join(home, 'daemon.log'), shots: join(home, 'shots'),
    allowed: join(home, 'allowed.json'), actions: join(home, 'log.jsonl'), watched: join(home, 'watched') };
}

export function findChrome() {
  if (process.env.NODGATE_CHROME) return process.env.NODGATE_CHROME;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    for (const dir of (process.env.PATH || '').split(delimiter)) {
      const file = join(dir, name);
      try { accessSync(file, constants.X_OK); return file; } catch {}
    }
  }
  throw new Error('Google Chrome not found, install it or set NODGATE_CHROME');
}

export function chromeArgs(profile, ...rest) {
  // --class: the desktop shows the window as Nodgate, not as another Google Chrome
  return [`--user-data-dir=${profile}`, '--class=nodgate', '--no-first-run', '--no-default-browser-check',
    ...(process.env.NODGATE_HEADLESS === '1' ? ['--headless=new'] : []), ...rest];
}

/** Throws if Chrome could not make its profile folder: it runs anyway, but forgets every login. */
export function checkProfile(profile) {
  if (!existsSync(profile)) throw new Error(`Chrome cannot write to ${profile}. Chromium from Snap is not supported: install Google Chrome or set NODGATE_CHROME`);
}

export function needDisplay() {
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.NODGATE_HEADLESS === '1') return;
  throw new Error('no display found: nodgate needs a desktop session, for signing in and for the approval window');
}

// GNOME ignores an entry whose program is not found, and `nodgate` may not be on PATH
const quote = (s) => `"${s.replace(/["`$\\]/g, '\\$&')}"`;

/** Lets the desktop show nodgate's window with its own name and icon. Hidden from the app menu. GNOME Shell may not
 * find a new icon by its theme name, so the entry gives the file. */
export function desktopEntry() {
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
function chromeUsing(profile) {
  try {
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).match(/-(\d+)$/)[1]);
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes(profile) ? { pid, orphan: cmd.includes('--remote-debugging-pipe') } : null;
  } catch { return null; }
}

/** Takes the profile for the life of this process, or throws if something is using it. */
export async function claimProfile({ home, profile }) {
  // An abstract socket is an atomic lock that the kernel frees even after SIGKILL.
  const id = createHash('sha256').update(home).digest('hex').slice(0, 32);
  const lock = net.createServer((s) => s.destroy());
  await new Promise((ok, fail) => {
    lock.once('error', (e) => fail(e.code === 'EADDRINUSE'
      ? new Error('the profile is in use: nodgate is already running, or a nodgate login window is open') : e));
    lock.listen(`\0nodgate-${process.getuid()}-${id}`, ok);
  });
  // We hold the lock, so a Chrome with our pipe flag lost its daemon. It quits by itself; help if it does not.
  for (const signal of [null, 'SIGTERM', 'SIGKILL']) {
    const user = chromeUsing(profile);
    if (!user) return;
    if (!user.orphan) break;
    if (signal) try { process.kill(user.pid, signal); } catch {}
    if (await until(() => !chromeUsing(profile), 5000)) return;
  }
  throw new Error('the profile is in use by an open Chrome window, close it first');
}
