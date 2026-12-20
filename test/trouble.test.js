// Crashed pages, sites that fail or never finish, damaged files, a tool that dies.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { SH, assertError, assertRefused, pick, procs, sandbox, script, serve, waitFor } from './helpers';

const pages = {
  '/plain': '<title>Plain</title><p>plain page</p>',
  '/crash': `<title>Crash</title><button onclick="send('click')">Publish</button>
    <form onsubmit="event.preventDefault(); send('enter')"><input aria-label="Comment"></form>
    <script>function send(ev) { // the post goes out, then the page hangs
      const r = new XMLHttpRequest(); r.open('POST', '/log', false); r.send(JSON.stringify({ ev })); for (;;); }</script>`,
  '/endless': '<title>Endless</title><p>text</p><img src="/never">',
  '/never': () => {},
  '/field': '<title>Field</title><input aria-label="Name"><textarea aria-label="Text"></textarea>',
  '/file': `<title>File</title><input type="file" aria-label="Video" onchange="log({ev:'file', name: this.files[0].name})">`,
  '/button': `<title>Button</title><button onclick="log({ev:'click'})">Publish</button>`,
};
let web, box, silent;

before(async () => {
  web = await serve(pages);
  silent = net.createServer(() => {}); // takes the connection, never answers
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  box = sandbox({ 'site.test': new URL(web.url).port, 'www.tiktok.com': silent.address().port });
  await box.ok(['start'], { env: { LANG: undefined, LC_ALL: undefined, LC_CTYPE: undefined } });
});
after(async () => { await box?.cleanup(); web?.close(); silent?.close(); });

const visit = async (page) => {
  await box.ok(['open', web.url + page]);
  return (await box.ok(['read'])).out;
};
const killPages = () => {
  for (const p of procs(box.root)) if (p.cmd.includes('--type=renderer')) process.kill(p.pid, 'SIGKILL');
};

test('a click or Enter that got through before the page crashed is not reported as undone', async () => {
  for (const [ev, args] of [
    ['click', (out) => ['click', pick(out, 'Publish').n]],
    ['enter', (out) => ['press', pick(out, 'Comment').n, 'Enter']],
  ]) {
    const run = box.nodgate(args(await visit('/crash')));
    await web.logged(ev, (l) => l.ev === ev);
    killPages();
    assertError(await run, /may already have worked, run: nodgate read before trying again \(the page crashed\)/);
  }
});

test('after a crash the next command says so at once, and open repairs it', async () => {
  await visit('/plain');
  killPages();
  await waitFor('the crash to be noticed', async () => /the page crashed, run: nodgate open/.test((await box.nodgate(['read'], { timeout: 5000 })).err));
  assert.match(await visit('/plain'), /plain page/);
});

test('a page that never finishes loading delays only the first command', async () => {
  assert.match((await box.ok(['open', `${web.url}/endless`])).out, /still loading/);
  assert.match((await box.ok(['read'], { timeout: 5000 })).out, /\| text/);
});

test('a site that never answers does not block the page before it', async () => {
  await visit('/plain');
  const { port } = silent.address();
  assertError(await box.nodgate(['open', `http://127.0.0.1:${port}/`]), /did not answer/);
  assert.match((await box.ok(['read'], { timeout: 5000 })).out, /plain page/);
});

test('open tries a site again when it failed the last time', async () => {
  assertError(await box.nodgate(['open', 'youtube']), /cannot open/);
  await box.nodgate(['open', 'tiktok']); // fails too, but another tab is current now
  assertError(await box.nodgate(['open', 'youtube']), /cannot open/);
});

test('line separators from copied text are typed, not refused', async () => {
  const out = await visit('/field');
  await box.ok(['type', pick(out, 'Text').n, 'one\u2028two\u2029three']);
  assert.match((await box.ok(['read'])).out, /one.*two.*three/);
});

test('a file name with an accent arrives, also without a UTF-8 locale', async () => {
  const file = path.join(box.work, 'môj klip č.mp4');
  fs.writeFileSync(file, 'x');
  await box.ok(['upload', pick(await visit('/file'), 'Video').n, file]);
  assert.equal((await web.logged('the file', (l) => l.ev === 'file')).name, 'môj klip č.mp4');
});

test('a damaged list of allowed buttons stops the click and names the file', async () => {
  await box.ok(['open', 'http://site.test/button']);
  const { n } = pick((await box.ok(['read'])).out, 'Publish');
  const file = path.join(box.home, 'allowed.json');
  for (const bad of ['', '["x",]', '{}']) {
    fs.writeFileSync(file, bad);
    const r = await box.nodgate(['click', n], { timeout: 10_000 });
    assertRefused(r, /is damaged/);
    assert.ok(r.err.includes(file));
  }
  fs.rmSync(file);
  assert.equal(web.log.filter((l) => l.ev === 'click').length, 1); // the one of the crash test
});

test('watch reports a tool that was killed', SH, async () => {
  const bin = path.join(box.root, 'killed');
  fs.mkdirSync(bin);
  script(path.join(bin, 'yt-dlp'), 'kill -9 $$');
  assertError(await box.nodgate(['watch', 'http://127.0.0.1:9/'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }), /yt-dlp failed: SIGKILL/);
});

test('without a display, or with a Chrome that cannot write its profile, the message says so', SH, async () => {
  const other = { NODGATE_HOME: path.join(box.root, 'other') };
  for (const cmd of process.platform === 'linux' ? ['start', 'login'] : []) { // only Linux can lack a display
    assertError(await box.nodgate([cmd], { env: { ...other, NODGATE_HEADLESS: undefined, DISPLAY: undefined, WAYLAND_DISPLAY: undefined } }), /no display found/);
  }
  const snap = script(path.join(box.root, 'snap'), 'exit 0');
  assertError(await box.nodgate(['login'], { env: { ...other, NODGATE_CHROME: snap } }), /cannot write to .*Snap/);
  const crash = script(path.join(box.root, 'crash'), 'kill -TRAP $$');
  assertError(await box.nodgate(['login'], { env: { ...other, NODGATE_CHROME: crash } }), /stopped unexpectedly \(SIGTRAP\)/);
});
