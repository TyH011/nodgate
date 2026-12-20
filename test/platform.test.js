// The per-OS parts, run here by naming the OS: paths, where Chrome is, the Windows pipe, the Mac profile lock.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { chromeCandidates, dataDir, pipeName, proof, sameProof } from '../src/common.js';
import { waitFor } from './helpers';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nodgate-test-'))); // macOS: /var is a link
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('data dir per OS; NODGATE_HOME wins everywhere', () => {
  assert.equal(dataDir('linux', {}, '/home/a'), '/home/a/.local/share/nodgate');
  assert.equal(dataDir('linux', { XDG_DATA_HOME: '/x' }, '/home/a'), '/x/nodgate');
  assert.equal(dataDir('darwin', { XDG_DATA_HOME: '/x' }, '/Users/a'), '/Users/a/Library/Application Support/Nodgate');
  assert.equal(dataDir('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\Nodgate');
  assert.equal(dataDir('win32', {}, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\Nodgate');
  for (const platform of ['linux', 'darwin', 'win32']) assert.equal(dataDir(platform, { NODGATE_HOME: '/n', XDG_DATA_HOME: '/x' }, '/h'), '/n');
});

test('Chrome is looked for where each OS installs it', () => {
  assert.deepEqual(chromeCandidates('linux', { PATH: '/a:/b' }, '/home/a'), [
    '/a/google-chrome', '/b/google-chrome', '/a/google-chrome-stable', '/b/google-chrome-stable',
    '/a/chromium', '/b/chromium', '/a/chromium-browser', '/b/chromium-browser']);
  assert.deepEqual(chromeCandidates('darwin', { PATH: '/a' }, '/Users/a'), [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Users/a/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Users/a/Applications/Chromium.app/Contents/MacOS/Chromium']);
  assert.deepEqual(chromeCandidates('win32', {
    PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local',
  }, 'C:\\Users\\a'), [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe']);
  assert.deepEqual(chromeCandidates('win32', {}, 'C:\\Users\\a'), []);
});

test('Windows pipe: the name gives the key away to nobody, and each side proves something different', () => {
  assert.match(pipeName('k'), /^\\\\\.\\pipe\\nodgate-[0-9a-f]{32}$/);
  assert.notEqual(pipeName('k'), pipeName('l'));
  assert.ok(!pipeName('k').includes('k', 15));
  const n = 'a'.repeat(64);
  assert.ok(sameProof(proof('k', 'daemon', n), proof('k', 'daemon', n)));
  assert.ok(!sameProof(proof('k', 'client', n), proof('k', 'daemon', n)), 'a daemon answer must not pass as a client one');
  assert.ok(!sameProof(proof('l', 'daemon', n), proof('k', 'daemon', n)));
  for (const bad of [undefined, 1, '', 'x'.repeat(64)]) assert.ok(!sameProof(bad, proof('k', 'daemon', n)));
});

// Runs claimProfile as another process, as nodgate would, with the OS of our choosing.
function claim(home, platform) {
  const code = `import { claimProfile } from ${JSON.stringify(new URL('../src/common.js', import.meta.url).href)};
    claimProfile({ home: process.argv[1], profile: process.argv[1] + '/profile' }, process.argv[2])
      .then(() => console.log('held'), (e) => { console.log(e.message); process.exit(1); });
    process.stdin.on('data', () => process.exit()).on('end', () => process.exit());`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, home, platform], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  const said = waitFor('claimProfile to answer', () => out.trim() && out.trim(), 15_000);
  return { child, said, exit: () => { child.stdin.end(); return child.exitCode ?? new Promise((r) => child.on('exit', r)); } };
}

const unix = { skip: process.platform === 'win32' && 'needs Unix sockets, symlinks and ps' };

test('Mac profile lock: one holder, a lock left by a killed nodgate is taken over, a clean exit removes it', unix, async () => {
  const home = path.join(root, 'mac');
  fs.mkdirSync(path.join(home, 'profile'), { recursive: true });
  const lock = path.join(home, 'lock');
  const first = claim(home, 'darwin');
  assert.equal(await first.said, 'held');
  assert.ok(fs.statSync(lock).isSocket());
  const second = claim(home, 'darwin');
  assert.match(await second.said, /the profile is in use: nodgate is already running/);
  first.child.kill('SIGKILL');
  await new Promise((r) => first.child.on('exit', r));
  assert.ok(fs.existsSync(lock), 'a killed holder leaves its file');
  const third = claim(home, 'darwin');
  assert.equal(await third.said, 'held');
  assert.deepEqual(fs.readdirSync(home).sort(), ['lock', 'profile'], 'no temp file is left');
  await third.exit();
  assert.equal(fs.existsSync(lock), false);
});

test('Mac orphan check through ps: a Chrome with our pipe flag is ended, any other Chrome is left alone', unix, async () => {
  const home = path.join(root, 'orphan');
  const profile = path.join(home, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  for (const [flag, kept] of [['--remote-debugging-pipe', false], ['--no-first-run', true]]) {
    const chrome = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profile}`, flag], { stdio: 'ignore' });
    const exited = new Promise((r) => chrome.on('exit', r));
    fs.rmSync(path.join(profile, 'SingletonLock'), { force: true });
    fs.symlinkSync(`somehost-${chrome.pid}`, path.join(profile, 'SingletonLock'));
    const c = claim(home, 'darwin');
    try {
      if (kept) {
        assert.match(await c.said, /in use by an open Chrome window/);
        assert.equal(chrome.exitCode, null, 'a normal Chrome must never be killed');
      } else {
        assert.equal(await c.said, 'held');
        await exited;
      }
    } finally {
      await c.exit();
      chrome.kill('SIGKILL');
    }
  }
});

test('own files are found under every spelling of the path', async () => {
  const { ownFile } = await import('../src/common.js');
  const fsm = await import('node:fs');
  const os = await import('node:os');
  const p = await import('node:path');
  const home = fsm.mkdtempSync(p.join(os.tmpdir(), 'nodgate-own-'));
  try {
    for (const d of ['profile', 'shots']) fsm.mkdirSync(p.join(home, d));
    for (const f of ['log.jsonl', 'profile/Cookies', 'shots/a.png']) fsm.writeFileSync(p.join(home, f), 'x');
    const outside = p.join(os.tmpdir(), `nodgate-not-own-${process.pid}.txt`);
    fsm.writeFileSync(outside, 'x');
    assert.equal(ownFile(p.join(home, 'log.jsonl'), home), true);
    assert.equal(ownFile(p.join(home, 'profile', 'Cookies'), home), true);
    assert.equal(ownFile(p.join(home, 'shots', 'a.png'), home), false);
    assert.equal(ownFile(outside, home), false);
    fsm.rmSync(outside);
    if (process.platform !== 'linux') assert.equal(ownFile(p.join(home, 'LOG.JSONL'), home), true);
    if (process.platform === 'win32') {
      // refused, or an error before the file goes anywhere: both keep it in
      const kept = (f) => { try { return ownFile(f, home); } catch { return true; } };
      assert.equal(kept(`\\\\?\\${p.join(home, 'log.jsonl')}`), true);
      assert.equal(kept(`${p.join(home, 'profile')}.\\Cookies`), true);
    }
  } finally { fsm.rmSync(home, { recursive: true, force: true }); }
});

test('a proof with characters of several bytes is refused, not a crash', () => {
  const key = Buffer.alloc(32, 1);
  const right = proof(key, 'client', 'n');
  assert.equal(sameProof(right, right), true);
  assert.equal(sameProof('é'.repeat(right.length), right), false);
  assert.equal(sameProof(undefined, right), false);
});
