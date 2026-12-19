// Everything that needs no real Chrome: exit codes, paths, `sb login`, broken Chrome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { SB, assertError, sandbox, script, waitFor } from './helpers';

const box = sandbox();
after(() => box.cleanup());

// Records its arguments, then stays open until released, like a Chrome window would.
const stub = script(path.join(box.root, 'stub'),
  `printf '%s\\0' "$@" > "$0.tmp"; mv "$0.tmp" "$0.args"; while [ ! -e "$0.release" ]; do sleep 0.05; done`);
const stubEnv = { SB_CHROME: stub, SB_HEADLESS: undefined };

async function login(env = {}) {
  fs.rmSync(`${stub}.args`, { force: true });
  fs.rmSync(`${stub}.release`, { force: true });
  let returned = false;
  const run = box.sb(['login'], { env: { ...stubEnv, ...env } }).finally(() => { returned = true; });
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
  const r = await box.sb(['status']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^not running\b/);
});

test('works when run through a symlink, as npm installs it', async () => {
  const link = path.join(box.root, 'sb');
  fs.symlinkSync(SB, link);
  const r = await box.sb(['status'], { bin: link });
  assert.equal(r.code, 1);
  assert.match(r.out, /^not running\b/);
});

test('stop without a daemon prints "not running" and exits 0', async () => {
  assert.match((await box.ok(['stop'])).out, /^not running\b/);
});

test('no command prints usage on stderr, exit 2', async () => {
  const r = await box.sb([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /usage/i);
  assert.equal(r.out, '');
});

test('an unknown command is a usage error, exit 2', async () => {
  const r = await box.sb(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /^sb: /);
});

test('page commands without a daemon fail with exit 1', async () => {
  const file = path.join(box.work, 'f.txt');
  fs.writeFileSync(file, 'x');
  for (const args of [['open', 'http://127.0.0.1:9/'], ['read'], ['click', '1'], ['type', '1', 'x'], ['upload', '1', file], ['shot']]) {
    assertError(await box.sb(args));
  }
});

test('login: our profile, one tab per site, no debugging or automation flags, waits for Chrome', async () => {
  const args = await login();
  assert.deepEqual(args.filter((a) => a.startsWith('--user-data-dir')), [`--user-data-dir=${box.profile}`]);
  assert.deepEqual(args.filter((a) => !a.startsWith('-')).map((u) => u.replace(/\/$/, '')).sort(), [
    'https://studio.youtube.com', 'https://www.instagram.com', 'https://www.tiktok.com/tiktokstudio',
  ]);
  const forbidden = /remote-debugging|automation|headless|blink-features|user-agent|webdriver|load-extension|no-sandbox|test-type/i;
  assert.deepEqual(args.filter((a) => forbidden.test(a)), []);
  assert.equal(fs.statSync(box.home).mode & 0o777, 0o700);
});

test('data dir defaults to XDG_DATA_HOME, then ~/.local/share', async () => {
  const xdg = path.join(box.root, 'xdg');
  for (const [env, dir] of [
    [{ SB_HOME: undefined, XDG_DATA_HOME: xdg }, path.join(xdg, 'social-browser')],
    [{ SB_HOME: undefined }, path.join(box.fakeHome, '.local/share/social-browser')],
  ]) {
    assert.ok((await login(env)).includes(`--user-data-dir=${dir}/profile`));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
});

test('start fails with exit 1, and leaves nothing running, when Chrome is missing or dies', async () => {
  const dies = script(path.join(box.root, 'dies'), 'exit 3');
  for (const env of [
    { SB_CHROME: path.join(box.root, 'no-such-chrome') },
    { SB_CHROME: dies },
    { SB_CHROME: undefined, PATH: path.join(box.root, 'empty') },
  ]) {
    assertError(await box.sb(['start'], { env }));
    assert.equal((await box.sb(['status'])).code, 1);
  }
});
