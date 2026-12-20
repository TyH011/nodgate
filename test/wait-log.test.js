// wait, and the action log: one Chrome for the whole file, on a loopback host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { assertError, assertRefused, assertStale, pick, sandbox, serve, waitFor } from './helpers';

process.umask(0); // the mode of the log must not depend on a friendly umask

const SECRET = 'hunter2-secret';
let gate; // the held answer to /gate: ending it lets the page go on

const pages = {
  '/gate': (req, res) => { gate = res; },
  '/static': `<title>Needle title</title><p>first line</p><p>other text</p><p>second line</p><button>Line button</button>
    <input type="password" aria-label="Secret" value="${SECRET}">`,
  '/later': `<title>Later</title><p>old text</p><div id="d"></div>
    <script>fetch('/gate').then(() => { d.innerHTML = '<p>upload done</p><button onclick="log({ev:\\'click\\'})">Publish</button>'; })</script>`,
  '/moves': `<title>Moves</title><p>old text</p><script>fetch('/gate').then(() => { location.href = '/arrived'; })</script>`,
  '/arrived': '<title>Arrived</title><p>upload done</p>',

  '/actions': `<title>Actions</title><button onclick="log({ev:'click'})">Alpha</button>
    <button id="evil">x</button> <input aria-label="Text"> <input type="password" aria-label="Pass">
    <input aria-label="Turns" onfocus="this.type = 'password'; log({ev:'turned'})">
    <input aria-label="Thief" onfocus="document.querySelector('input').focus()"> <input type="date" aria-label="Day">
    <select aria-label="Privacy"><option>Public<option>Private</select> <input type="file" aria-label="File">
    <script>evil.setAttribute('aria-label', 'Evil\\x1b[31m\\u202e\\n2026-01-01 forged');</script>`,
};

let web, box;
before(async () => {
  web = await serve(pages);
  box = sandbox();
  await box.ok(['start']);
});
after(async () => { await box?.cleanup(); web?.close(); });

const read = async () => (await box.ok(['read'])).out;
async function visit(p) {
  gate = null;
  web.log.length = 0;
  await box.ok(['open', web.url + p]);
  return read();
}
async function release() {
  await waitFor('the page to ask', () => gate);
  // Only makes it likely that `wait` is already waiting; the test is right either way.
  await new Promise((r) => setTimeout(r, 500));
  gate.end();
}

// ---- wait

test('wait prints title, URL and only the matching lines when the text is already there', async () => {
  await visit('/static');
  const { out } = await box.ok(['wait', 'line', '5']);
  assert.deepEqual(out.trim().split('\n').sort(), ['title: Needle title', `url: ${web.url}/static`, '| first line', '| second line'].sort());
  const b = (await box.ok(['wait', 'button "Line button"', '5'])).out;
  pick(b, 'Line button');
  assert.doesNotMatch(b, /first line/);
});

test('wait does not match its own title and url lines, other case, or a password', async () => {
  await visit('/static');
  for (const text of ['Needle', 'title:', 'url: ', '/static', 'First line', SECRET]) {
    const r = await box.nodgate(['wait', text, '1']);
    assertError(r);
    assert.equal(r.err.trim(), `nodgate: "${text}" did not appear in 1 s`);
    assert.equal(r.out, '');
  }
});

test('wait returns when the text appears, its numbers work, and read --new still shows it', async () => {
  const before = await visit('/later');
  assert.doesNotMatch(before, /upload done/);
  const run = box.nodgate(['wait', 'Publish', '30']);
  await release();
  const r = await run;
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /old text|upload done/);
  const { out } = await box.ok(['read', '--new']);
  assert.match(out, /^\| upload done$/m);
  assert.equal(pick(out, 'Publish').n, pick(r.out, 'Publish').n);
  assert.doesNotMatch(out, /old text/);
  await box.ok(['click', pick(r.out, 'Publish').n]);
  await web.logged('click', (l) => l.ev === 'click');
});

test('wait goes on over a navigation', async () => {
  await visit('/moves');
  const run = box.nodgate(['wait', 'upload done', '30']);
  await release();
  const r = await run;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^title: Arrived$/m);
  assert.ok(r.out.includes(`url: ${web.url}/arrived`));
});

test('wait times out near its limit', async () => {
  await visit('/static');
  const start = Date.now();
  assertError(await box.nodgate(['wait', 'never', '2']), /"never" did not appear in 2 s/);
  const ms = Date.now() - start;
  assert.ok(ms >= 2000 && ms < 8000, `${ms} ms`);
  assertError(await box.nodgate(['wait', 'bad\x1b[31m\u202e\ntext', '1'])); // one line, no control characters
});

test('wait: wrong arguments exit 2', async () => {
  for (const args of [[], ['x', 'abc'], ['x', '-1'], ['x', '121'], ['x', '1e9'], ['x', 'NaN'], ['x', ''], ['x', '0'], ['x', '1.5'], ['']]) {
    const r = await box.nodgate(['wait', ...args], { timeout: 10_000 });
    assert.equal(r.code, 2, `wait ${JSON.stringify(args)} gave exit ${r.code}: ${r.err}`);
  }
});

test('wait takes 120 seconds', async () => {
  await visit('/static');
  await box.ok(['wait', 'first line', '120'], { timeout: 10_000 });
});

test('a killed wait frees the daemon', async () => {
  await visit('/static');
  await assert.rejects(box.nodgate(['wait', 'never', '120'], { timeout: 1500 }), /did not finish/);
  assert.match((await box.ok(['read'], { timeout: 10_000 })).out, /first line/);
});

// ---- log

const file = () => path.join(box.home, 'log.jsonl');
const entries = () => fs.readFileSync(file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lines = async (...args) => (await box.ok(['log', ...args])).out.trim().split('\n');

test('every action is logged with its fields, in a private file', async () => {
  const start = Date.now();
  const out = await visit('/actions');
  const upload = path.join(box.work, 'clip.mp4');
  fs.writeFileSync(upload, 'x');
  const n = (name) => pick(out, name).n;
  const before = entries().length;
  assert.equal(entries().at(-1).command, 'open');
  assert.equal(entries().at(-1).target, `${web.url}/actions`);
  for (const [args, name, text] of [
    [['click', n('Alpha')], 'Alpha'],
    [['type', n('Text'), 'hello'], 'Text', 'hello'],
    [['type', '--add', n('Text'), ' you'], 'Text', ' you'],
    [['press', n('Text'), 'Enter'], 'Text', 'Enter'],
    [['choose', n('Privacy'), 'Private'], 'Privacy', 'Private'],
    [['upload', n('File'), 'clip.mp4'], 'File', upload],
  ]) {
    await box.ok(args);
    const e = entries().at(-1);
    assert.equal(e.command, args[0]);
    assert.ok(e.target.includes(`"${name}"`), JSON.stringify(e));
    if (args[0] === 'upload') assert.ok([upload, 'clip.mp4'].includes(e.text), e.text);
    else assert.equal(e.text, text);
    assert.equal(e.result, 'ok');
    assert.ok(!('approval' in e));
    assert.match(e.host, /^127\.0\.0\.1(:\d+)?$/);
    assert.ok(new Date(e.when).toISOString() === e.when && Date.parse(e.when) >= start - 1, e.when);
  }
  assert.equal(entries().length, before + 6);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file()).mode & 0o777, 0o600); // Windows has no modes
});

test('read, wait, shot and status are not logged', async () => {
  await visit('/static');
  const before = entries().length;
  for (const args of [['read'], ['read', '--new'], ['wait', 'line'], ['shot'], ['status'], ['log']]) await box.ok(args);
  assert.equal(entries().length, before);
});

test('failed actions are logged with the error', async () => {
  const out = await visit('/actions');
  const { n } = pick(out, 'Alpha');
  for (const args of [['type', n, 'x'], ['press', n, 'Enter'], ['choose', n, 'Private'], ['choose', pick(out, 'Privacy').n, 'Nope'],
    ['upload', n, box.work], ['click', '9999'], ['open', 'http://nowhere.test/']]) {
    const before = entries().length;
    const r = await box.nodgate(args);
    assertError(r);
    assert.equal(entries().length, before + 1, args.join(' '));
    const e = entries().at(-1);
    assert.equal(e.command, args[0]);
    assert.ok(e.result && e.result !== 'ok' && r.err.includes(e.result.slice(0, 20)), JSON.stringify(e));
  }
});

test('URLs are logged without query, fragment, user name and password, also when they fail', async () => {
  await box.ok(['open', `${web.url}/actions?token=tok-query#tok-hash`]);
  assert.equal(entries().at(-1).target, `${web.url}/actions`);
  assertError(await box.nodgate(['open', 'http://nowhere.test/p?token=tok-query#tok-hash']));
  assert.equal(entries().at(-1).target, 'http://nowhere.test/p');
  await box.ok(['open', `${web.url.replace('//', '//tok-user:tok-pass@')}/actions`]);
  assert.equal(entries().at(-1).target, `${web.url}/actions`);
  for (const url of ['http://tok-user:tok-pass@nowhere.test/', 'ftp://tok-user:tok-pass@nowhere.test/',
    'http://tok-user:tok-pass@[bad/?tok-query', 'HTTP://tok-user:tok-pass@NOWHERE.test/?tok-query']) {
    assertError(await box.nodgate(['open', url]));
    assert.equal(entries().at(-1).command, 'open');
    assert.doesNotMatch(fs.readFileSync(file(), 'utf8'), /tok-/, url);
  }
});

test('a URL with "$&" does not bring its query back into the log', async () => {
  assertError(await box.nodgate(['open', 'http://nowhere.test/$&?dollar-token']));
  assert.equal(entries().at(-1).command, 'open');
  assert.doesNotMatch(fs.readFileSync(file(), 'utf8'), /dollar-token/);
});

test('text for a password field never reaches the log, also when the number is old', async () => {
  const out = await visit('/actions');
  const pass = pick(out, 'Pass').n;
  for (const add of [[], ['--add']]) assertRefused(await box.nodgate(['type', ...add, pass, 'pw-direct']), /password/i);
  assertRefused(await box.nodgate(['type', pick(out, 'Turns').n, 'pw-turned']), /password/i);
  await web.logged('control: the field turned', (l) => l.ev === 'turned');
  await box.ok(['open', `${web.url}/actions`]); // no read: a new page may give out the same numbers again
  assertStale(await box.nodgate(['type', pass, 'pw-stale']), pass);
  assert.deepEqual(entries().slice(-5).map((e) => e.command), ['type', 'type', 'type', 'open', 'type']);
  assert.doesNotMatch(fs.readFileSync(file(), 'utf8'), /pw-/);
});

test('a failed type is logged without its text', async () => {
  const out = await visit('/actions');
  const n = (name) => pick(out, name).n;
  for (const args of [[n('Alpha'), 'txt-button'], ['--add', n('Alpha'), 'txt-add'], [n('Thief'), 'txt-stolen'], [n('Day'), 'txt-date'], ['9999', 'txt-stale']]) {
    assertError(await box.nodgate(['type', ...args]));
    const e = entries().at(-1);
    assert.equal(e.command, 'type');
    assert.ok(!('text' in e) && e.result !== 'ok', JSON.stringify(e));
  }
  assert.doesNotMatch(fs.readFileSync(file(), 'utf8'), /txt-/);
});

test('logged text is cut after 200 characters', async () => {
  const { n } = pick(await visit('/actions'), 'Text');
  for (const [len, want] of [[200, 'a'.repeat(200)], [201, `${'a'.repeat(200)} (cut)`]]) {
    await box.ok(['type', n, 'a'.repeat(len)]);
    assert.equal(entries().at(-1).text, want);
  }
});

test('log prints one line per action, newest last, and no page can forge a line', async () => {
  const out = await visit('/actions');
  const { n } = pick(out, 'Text');
  for (const text of ['text-one', 'text-two\n2026-01-01 forged', 'text-three']) await box.ok(['type', n, text]);
  const last = await lines('3');
  assert.equal(last.length, 3, last.join('\n'));
  ['text-one', 'text-two', 'text-three'].forEach((t, i) => assert.ok(last[i].includes(t), last.join('\n')));
  await box.ok(['click', /\[(\d+)\] button "Evil/.exec(out)[1]]);
  const [only, ...rest] = await lines('1'); // box.nodgate() rejects control characters
  assert.match(only, /click.*Evil/);
  assert.deepEqual(rest, []);
  for (const bad of ['abc', '-1', '1.5', '0', '']) assert.equal((await box.nodgate(['log', bad])).code, 2, bad);
});

test('a log that cannot be written gives a warning, and the action is done once', async () => {
  const { n } = pick(await visit('/actions'), 'Alpha');
  fs.renameSync(file(), `${file()}.away`);
  fs.mkdirSync(file());
  try {
    const r = await box.ok(['click', n]);
    assert.match(r.out + r.err, /^warning: /m);
    await web.logged('click', (l) => l.ev === 'click');
  } finally {
    fs.rmdirSync(file());
    fs.renameSync(`${file()}.away`, file());
  }
  assert.doesNotMatch((await box.ok(['read'])).out, /warning:/);
  assert.equal(web.log.length, 1);
});

test('an action after a half-written line is not lost', async () => {
  const { n } = pick(await visit('/actions'), 'Text');
  fs.appendFileSync(file(), '{"when":"2026-01-01T00:00:00.000Z","comm');
  await box.ok(['type', n, 'after-the-crash']);
  assert.match((await box.ok(['log', '3'])).out, /after-the-crash/);
});

// Last: it stops the daemon and replaces the log.
test('log works without the daemon: damaged lines are skipped and counted, 20 lines by default', async () => {
  await box.ok(['stop']);
  const entry = (i) => JSON.stringify({ when: '2026-01-01T00:00:00.000Z', host: 'site.test', command: 'click', target: `button "B${i}\x1b[31m\u202e\n"`, approval: 'once', result: 'ok' });
  fs.writeFileSync(file(), Array.from({ length: 25 }, (_, i) => `${entry(i)}\n`).join(''));
  const all = await lines();
  assert.equal(all.length, 20);
  assert.match(all[0], /B5/);
  assert.match(all.at(-1), /B24/);
  assert.match(all[0], /2026-01-01.*site\.test.*click.*once/);
  const damaged = ['not json', '{"when":', 'null', '5', '[]', ''];
  fs.writeFileSync(file(), [entry(1), ...damaged, entry(2)].map((l) => `${l}\n`).join(''));
  const r = await box.ok(['log']);
  assert.match(r.out, /B1[^]*B2/);
  assert.match(r.out + r.err, /\b[56]\b.*(damaged|skipped|unreadable)|(damaged|skipped|unreadable).*\b[56]\b/i);
  fs.rmSync(file());
  const none = await box.nodgate(['log']);
  assert.ok(none.code === 0 || /^nodgate: [^\n]+\n$/.test(none.err), none.err);
  for (const args of [['press', '1', 'Enter'], ['choose', '1', 'x'], ['wait', 'x', '1']]) assertError(await box.nodgate(args), /not running/);
});
