// Everything that needs no real Chrome: exit codes, paths, `nodgate login`, broken Chrome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { SB, SH, assertError, sandbox, script, waitFor } from './helpers';

const box = sandbox();
after(() => box.cleanup());

// Records its arguments, then stays open until released, like a Chrome window would.
const stub = script(path.join(box.root, 'stub'),
  `for a; do case "$a" in --user-data-dir=*) mkdir -p "\${a#*=}";; esac; done; printf '%s\\0' "$@" > "$0.tmp"; mv "$0.tmp" "$0.args"; while [ ! -e "$0.release" ]; do sleep 0.05; done`);
// the stub needs no screen, but login checks for one
const stubEnv = { NODGATE_CHROME: stub, NODGATE_HEADLESS: undefined, DISPLAY: ':0' };

async function login(env = {}) {
  fs.rmSync(`${stub}.args`, { force: true });
  fs.rmSync(`${stub}.release`, { force: true });
  let returned = false;
  const run = box.nodgate(['login'], { env: { ...stubEnv, ...env } }).finally(() => { returned = true; });
  run.catch(() => {});
  await waitFor('login to launch Chrome', () => fs.existsSync(`${stub}.args`) || returned);
  if (returned) assert.fail(`login ended early: ${JSON.stringify(await run)}`);
  const args = fs.readFileSync(`${stub}.args`, 'utf8').split('\0').slice(0, -1);
  // Not proof for all time, but catches a login that does not wait for Chrome at all.
  await new Promise((r) => setTimeout(r, 300));
  const early = returned;
  fs.writeFileSync(`${stub}.release`, '');
  const r = await run;
  assert.equal(early, false, 'login returned while Chrome was still open');
  assert.equal(r.code, 0, r.err);
  return args;
}

test('status without a daemon prints "not running" and exits 1', async () => {
  const r = await box.nodgate(['status']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^not running\b/);
});

test('works when run through a symlink, as npm installs it', { skip: process.platform === 'win32' && 'npm makes a .cmd file there, not a link' }, async () => {
  const link = path.join(box.root, 'nodgate');
  fs.symlinkSync(SB, link);
  const r = await box.nodgate(['status'], { bin: link });
  assert.equal(r.code, 1);
  assert.match(r.out, /^not running\b/);
});

test('stop without a daemon prints "not running" and exits 0', async () => {
  assert.match((await box.ok(['stop'])).out, /^not running\b/);
});

test('no command prints usage on stderr, exit 2', async () => {
  const r = await box.nodgate([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /usage/i);
  assert.equal(r.out, '');
});

test('an unknown command is a usage error, exit 2', async () => {
  const r = await box.nodgate(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /^nodgate: /);
});

test('page commands without a daemon fail with exit 1', async () => {
  const file = path.join(box.work, 'f.txt');
  fs.writeFileSync(file, 'x');
  for (const args of [['open', 'http://127.0.0.1:9/'], ['read'], ['click', '1'], ['type', '1', 'x'], ['upload', '1', file], ['shot']]) {
    assertError(await box.nodgate(args));
  }
});

test('login: our profile, one tab per site, no debugging or automation flags, waits for Chrome', SH, async () => {
  const args = await login();
  assert.deepEqual(args.filter((a) => a.startsWith('--user-data-dir')), [`--user-data-dir=${box.profile}`]);
  assert.deepEqual(args.filter((a) => !a.startsWith('-')).map((u) => u.replace(/\/$/, '')).sort(), [
    'https://studio.youtube.com', 'https://www.instagram.com', 'https://www.tiktok.com/tiktokstudio',
  ]);
  const forbidden = /remote-debugging|automation|headless|blink-features|user-agent|webdriver|load-extension|no-sandbox|test-type/i;
  assert.deepEqual(args.filter((a) => forbidden.test(a)), []);
  assert.equal(fs.statSync(box.home).mode & 0o777, 0o700);
  assert.equal(args.includes('--class=nodgate'), process.platform === 'linux');
  if (process.platform !== 'linux') return; // the desktop entry is for Linux desktops
  // the desktop finds the window's name and icon through these two files
  const share = path.join(box.fakeHome, '.local/share');
  assert.match(fs.readFileSync(path.join(share, 'applications/nodgate.desktop'), 'utf8'), /^Name=Nodgate$[^]*^Icon=\/.+\/icons\/hicolor\/scalable\/apps\/nodgate\.svg$[^]*^StartupWMClass=nodgate$/m);
  assert.ok(fs.statSync(path.join(share, 'icons/hicolor/scalable/apps/nodgate.svg')).size > 0);
  assert.match(fs.readFileSync(path.join(share, 'applications/nodgate.desktop'), 'utf8'), /^Exec="\/[^"]+" "\/[^"]+\/bin\/nodgate\.js" start$/m);
});

test('data dir defaults to XDG_DATA_HOME, then ~/.local/share', { skip: process.platform !== 'linux' && 'Linux paths; platform.test.js checks the others' }, async () => {
  const xdg = path.join(box.root, 'xdg');
  for (const [env, dir] of [
    [{ NODGATE_HOME: undefined, XDG_DATA_HOME: xdg }, path.join(xdg, 'nodgate')],
    [{ NODGATE_HOME: undefined }, path.join(box.fakeHome, '.local/share/nodgate')],
  ]) {
    assert.ok((await login(env)).includes(`--user-data-dir=${dir}/profile`));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
});

test('start fails with exit 1, and leaves nothing running, when Chrome is missing or dies', async () => {
  for (const env of [
    { NODGATE_CHROME: path.join(box.root, 'no-such-chrome') },
    // Windows runs no sh script; elsewhere than Linux Chrome is found without PATH
    ...process.platform === 'win32' ? [] : [{ NODGATE_CHROME: script(path.join(box.root, 'dies'), 'exit 3') }],
    ...process.platform === 'linux' ? [{ NODGATE_CHROME: undefined, PATH: path.join(box.root, 'empty') }] : [],
  ]) {
    assertError(await box.nodgate(['start'], { env }));
    assert.equal((await box.nodgate(['status'])).code, 1);
  }
});
