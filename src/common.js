import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const SITES = {
  youtube: 'https://studio.youtube.com',
  tiktok: 'https://www.tiktok.com/tiktokstudio',
  instagram: 'https://www.instagram.com',
};

export function paths() {
  const dir = resolve(process.env.SB_HOME
    || join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'social-browser'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const home = realpathSync(dir);
  const sock = join(home, 'sb.sock');
  if (Buffer.byteLength(sock) > 107) throw new Error(`data dir path is too long for a Unix socket: ${home}`);
  return { home, sock, profile: join(home, 'profile'), log: join(home, 'daemon.log'), shots: join(home, 'shots'),
    allowed: join(home, 'allowed.json'), watched: join(home, 'watched') };
}

export function findChrome() {
  if (process.env.SB_CHROME) return process.env.SB_CHROME;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    for (const dir of (process.env.PATH || '').split(delimiter)) {
      const file = join(dir, name);
      try { accessSync(file, constants.X_OK); return file; } catch {}
    }
  }
  throw new Error('Google Chrome not found, install it or set SB_CHROME');
}

export function chromeArgs(profile, ...rest) {
  return [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    ...(process.env.SB_HEADLESS === '1' ? ['--headless=new'] : []), ...rest];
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
      ? new Error('the profile is in use: sb is already running, or an sb login window is open') : e));
    lock.listen(`\0social-browser-${process.getuid()}-${id}`, ok);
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
