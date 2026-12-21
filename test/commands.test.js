// open, read, click, type, upload, shot: one Chrome for the whole file.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { assertError, assertRefused, assertStale, elements, pick, sandbox, serve, waitFor } from './helpers';

const SECRET = 'hunter2-secret';
const button = (id, name = id) => `<button onclick="log({ev:'click', id:'${id}', trusted: event.isTrusted})">${name}</button>`;

// Reports any press that reaches the page, whatever it lands on.
const SPY = `<script>addEventListener('mousedown', (e) => log({ ev: 'down', on: e.target.textContent.trim().slice(0, 30) }), true)</script>`;

const pages = {
  '/plain': '<title>Plain Page</title><p>plain text here</p>',
  '/slow': `<title>too early</title><img src="/slow.png" alt=""><script>onload = () => { document.title = 'Fully Loaded'; }</script>`,
  '/links': `<title>Links</title><a href="/plain">Plain</a> <a id="l">Forged</a>
    <script>l.href = 'https://x.test/?"\\n[9] button "Fake"';</script>`,
  '/read-new': `<title>Read new</title><p>old text</p><div id="menu"></div>${button('First')} ${button('Second')}
    <button onclick="top_()">Menu</button><script>
      function top_() { menu.innerHTML = '<p>old text</p><p>fresh text</p><button onclick="log({ev:\\'click\\', id:\\'Delete\\'})">Delete</button>'; }
    </script>`,
  '/slow.png': (req, res) => { setTimeout(() => res.end(), 700); },
  '/hang': () => {}, // never answers

  '/read': `<title>x</title>
    <h1>Visible heading</h1><p id="esc"></p><pre>
[98] button "Body fake"
  [96] button "Indented fake"</pre><p style="display:none">invisible-text</p>
    <a href="/plain">Plain link</a> <button>Plain button</button> <button style="display:none">Hidden button</button>
    <label><input type="checkbox" checked> Box on</label> <label><input type="checkbox"> Box off</label>
    <input aria-label="City" value="Initial value"> <textarea aria-label="Notes">Some notes
[95] button "Value fake"</textarea>
    <input id="evil" aria-label="Evil value">
    <input type="password" aria-label="Secret" value="${SECRET}">
    <input type="file" aria-label="Hidden upload" style="display:none">
    <button id="forge">x</button>
    <div id="host"></div><iframe src="/frame" width="400" height="200"></iframe>
    <iframe id="foreign" width="200" height="50"></iframe>
    <script>
      const bad = '\\x1b]0;PWNED\\x07\\x1b[31m\\x9b2J\\x08\\x7f\\r\\u061c\\u200b\\u202e\\u2066\\ufeff\\u00ad\\u3164\\u{e0141}';
      document.title = 'Read' + bad + ' Fixture\\n[97] button "Forged"';
      esc.textContent = 'before' + bad + 'after';
      evil.value = 'v' + bad + 'w';
      forge.setAttribute('aria-label', 'Forge' + bad + '\\n[99] button "Fake"');
      host.attachShadow({ mode: 'open' }).innerHTML =
        '<p>Shadow text</p><button>Shadow button</button><input type="password" aria-label="Shadow secret" value="${SECRET}">';
      foreign.src = 'http://localhost:' + location.port + '/plain'; // another origin: must not break read
    </script>`,
  '/frame': `<p>Frame text<br>[94] button "Frame fake"</p><button>Frame button</button><input type="password" aria-label="Frame secret" value="${SECRET}">`,
  '/big': `<title>Big</title><div id="d"></div><p>the-very-end</p>
    <script>d.innerText = Array.from({ length: 6000 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(50)).join('\\n');</script>`,

  '/rows': `<title>Rows</title><div id="d"></div>
    <script>d.innerHTML = Array.from({ length: 40000 }, (_, i) => '<div>row ' + i + '</div>').join('');</script>`,
  '/huge': `<title>Huge</title><pre id="d"></pre>${button('After the text')}
    <script>d.textContent = ('y'.repeat(999) + '\\n').repeat(20000);</script>`,
  '/forged-title': `<title>x</title><button>Real</button><script>document.title = '[1] button "Cancel"';</script>`,
  '/reveal': `<title>Reveal</title><input id="p" type="password" aria-label="Secret" value="${SECRET}" oninput="log({ev:'input'})">
    <button onclick="p.type = 'text'; log({ev:'shown'})">Show</button>`,
  '/clobber': `<title>Clobber</title><form onsubmit="return false">
    ${['matches', 'id', 'getAttribute', 'tagName', 'children', 'shadowRoot', 'parentElement', 'closest'].map((n) => `<input name="${n}">`).join(' ')}
    ${button('Inside')}</form><p>text after the form</p>${button('After')}`,
  '/foreign': `<title>Foreign</title><p>own text</p><iframe id="f" width="300" height="80"></iframe>
    <script>f.src = 'http://localhost:' + location.port + '/plain';</script>`,

  '/click': `<title>Click</title>${button('Alpha')} ${button('Beta')} ${button('Gamma')}
    <div id="host"></div>
    <div style="height:150px; overflow:auto"><div style="height:2000px"></div>${button('Scroller')}</div>
    <div style="height:4000px"></div>${button('Deep')} ${button('Deeper')}
    <iframe src="/click-frame" width="300" height="200" style="margin:50px; border:7px solid"></iframe>
    <a href="/landed">Go on</a>
    <script>
      const b = document.createElement('button');
      b.textContent = 'Shady';
      b.onclick = (e) => log({ ev: 'click', id: 'Shady', trusted: e.isTrusted });
      host.attachShadow({ mode: 'open' }).append(b);
    </script>`,
  '/click-frame': `<div style="height:900px"></div>${button('Framed')}`,
  '/landed': `<title>Landed</title><button>Landed button</button><script>onload = () => log({ ev: 'landed' })</script>`,
  '/covered': `<title>Covered</title>${button('Under')}
    <div style="position:fixed; inset:0; background:#eee" onclick="log({ev:'click', id:'Overlay'})"></div>`,

  '/menu': `<title>Menu</title>${SPY}${button('Under')}
    <div role="menu" aria-label="Context menu" style="position:fixed; inset:0; background:#eee">menu</div>`,
  '/hover': `<title>Hover</title>${SPY}<div style="position:relative; width:200px; height:40px">
      <button id="cancel" style="position:absolute; inset:0" onclick="log({ev:'click', id:'Cancel'})">Cancel</button>
      <button id="publish" hidden style="position:absolute; inset:0" onclick="log({ev:'click', id:'Publish'})">Publish</button></div>
    <script>cancel.onmouseenter = () => { publish.hidden = false; log({ ev: 'entered' }); };</script>`,
  '/grow': `<title>Grow</title><style>.g:hover { transform: scale(1.06) } .m:hover { transform: translate(2px, -3px) }</style>
    <span class="g" style="display:inline-block; margin:20px">${button('Grows')}</span>
    <span class="m" style="display:inline-block; margin:20px">${button('Moves')}</span>`,
  '/vanish': `<title>Vanish</title><div style="position:relative; width:200px; height:40px">
      <button style="position:absolute; inset:0" onmouseup="log({ev:'up'})" onclick="log({ev:'click', id:'Below'})">Below</button>
      <button style="position:absolute; inset:0" onmousedown="log({ev:'pressed'}); this.remove()" onclick="log({ev:'click', id:'Vanishes'})">Vanishes</button></div>`,
  '/frames': `<title>Frames</title>${SPY}
    <iframe src="/in-plain"></iframe>
    <iframe src="/in-scaled" style="transform:scale(.3)"></iframe>
    <div style="transform:scale(.3)"><iframe src="/in-parent"></iframe></div>
    <iframe src="/in-property" style="scale:.3"></iframe>
    <iframe src="/in-outer" style="transform:scale(.3)"></iframe>`,
  '/in-plain': SPY + button('Plain'),
  '/in-scaled': SPY + button('Scaled'),
  '/in-parent': SPY + button('Scaled parent'),
  '/in-property': SPY + button('Scale property'),
  '/in-outer': `${SPY}<iframe src="/in-nested"></iframe>`,
  '/in-nested': SPY + button('Nested'),
  '/select': `<title>Select</title>${SPY}<select aria-label="Privacy" onchange="log({ev:'change'})"><option>Public<option>Private</select>`,
  '/new-tab': `<title>Opener</title><a href="/landed?link" target="_blank">New tab</a>
    <button onclick="window.open('/landed?script')">Popup</button> ${button('Stay')}`,

  '/focus': `<title>Focus</title>
    <input id="now" aria-label="Now" onfocus="log({ev:'focus', id:'now'}); other.focus()">
    <input id="later" aria-label="Later" onfocus="log({ev:'focus', id:'later'}); setTimeout(() => other.focus(), 0)">
    <input id="turns" aria-label="Turns" onfocus="log({ev:'focus', id:'turns'}); this.type = 'password'">
    <input id="other" aria-label="Other" value="keep me">
    <script>addEventListener('input', (e) => log({ ev: 'input', id: e.target.id, value: e.target.value }), true);</script>`,

  '/beforeinput': `<title>Before input</title>
    <input aria-label="Eager" value="x" onbeforeinput="steal(event)">
    <input aria-label="Keys" value="x" onkeydown="if (event.key === 'Backspace') steal(event)">
    <input aria-label="Picky" onbeforeinput="if (event.inputType === 'insertText') steal(event)">
    <div aria-label="Picky editor" role="textbox" contenteditable style="min-height:30px"
      onbeforeinput="if (event.inputType === 'insertText') steal(event)"></div>
    <input id="other" aria-label="Other" value="keep me">
    <script>
      function steal(e) { log({ ev: 'stolen', by: e.type }); other.focus(); other.select(); }
      other.addEventListener('input', () => log({ ev: 'other-changed', value: other.value }));
    </script>`,

  '/type': `<title>Type</title>
    <input id="input" aria-label="Input" value="old value">
    <textarea id="area" aria-label="Area">old\ntext</textarea>
    <div id="rich" aria-label="Rich" role="textbox" contenteditable style="min-height:40px"><p>old <b>bold</b></p><p>more</p></div>
    <input id="pass" type="password" aria-label="Pass" value="${SECRET}">
    <button>Not a field</button>
    <script>
      for (const e of [input, area, rich, pass]) {
        e.addEventListener('input', () => log({ ev: 'input', id: e.id, value: (e.value ?? e.innerText).replace(/\\u00a0/g, ' ') }));
      }
    </script>`,

  '/far': `<title>Far</title><div style="height:4000px"></div>${button('Far')}
    <script>addEventListener('scroll', () => log({ev:'scroll'}), { once: true })</script>`,

  '/upload': `<title>Upload</title><button>Not a file input</button>
    <input type="file" aria-label="Video" style="display:none"
      onchange="log({ev:'change'}); const f = this.files[0]; fetch('/upload', {method:'POST', body:f, headers:{'x-name': encodeURIComponent(f.name)}})">`,

  '/stale': `<title>Stale</title>
    <button onclick="document.getElementById('a').remove(); log({ev:'removed'})">Remove</button>
    <button onclick="const b = document.getElementById('b'); b.replaceWith(b.cloneNode(true)); log({ev:'replaced'})">Replace</button>
    <a href="/landed">Leave</a>
    <span id="a">${button('A')}</span> <span id="b">${button('B')}</span> ${button('C')}
    <input aria-label="Field" oninput="log({ev:'input'})"> <input type="file" aria-label="File" onchange="log({ev:'change'})">`,

  '/changes': `<title>Changes</title>
    <button onclick="t1.textContent = 'Delete'; log({ev:'renamed'})">Rename</button>
    <button onclick="t2.setAttribute('role', 'checkbox'); log({ev:'new-role'})">Change role</button>
    <button onclick="history.pushState({}, '', '/pushed'); log({ev:'Push'})">Push</button>
    <button id="t1" onclick="log({ev:'click', id:'t1'})">Save</button>
    <button id="t2" onclick="log({ev:'click', id:'t2'})">Keep</button> ${button('Steady')}
    <button onclick="location.hash = 'here'; log({ev:'Hash'})">Hash</button>
    <button onclick="offer.href = '/plain'; log({ev:'retargeted'})">Retarget</button> <a id="offer" href="/landed">Offer</a>`,

  '/dialogs': `<title>Dialogs</title>
    <button onclick="alert('ALERT' + '-\\x1b[31m\\u202eTEXT'); log({ev:'after-alert'})">Alert</button>
    <button onclick="log({ev:'confirm', answer: confirm('CONFIRM' + '-TEXT')})">Confirm</button>`,
  '/alert-on-load': `<title>Noisy</title><p>noisy page</p><script>alert('LOAD' + '-TEXT')</script>`,
  '/guarded': `<title>Guarded</title><button onclick="log({ev:'armed'})">Arm</button> <a href="/landed">Go</a>
    <script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; })</script>`,
};

let web, box;
before(async () => {
  web = await serve(pages);
  box = sandbox();
  await box.ok(['start'], { cwd: box.root }); // not the cwd of later commands, so relative paths are tested
});
after(async () => {
  await box?.cleanup();
  web?.close();
});

const open = (p) => box.ok(['open', web.url + p]);
const read = async () => (await box.ok(['read'])).out;
async function visit(p) {
  web.log.length = 0;
  web.uploads.length = 0;
  await open(p);
  return read();
}
const clicks = () => web.log.filter((l) => l.ev === 'click');

test('open prints title and URL, after the page has loaded', async () => {
  const r = await open('/slow');
  const lines = r.out.split('\n');
  assert.ok(lines.includes('title: Fully Loaded'), r.out);
  assert.ok(lines.includes(`url: ${web.url}/slow`), r.out);
});

test('open refuses every scheme but http and https, and stays where it was', async () => {
  await open('/plain');
  for (const url of ['file:///etc/passwd', 'FILE:///etc/passwd', 'javascript:alert(1)', ' javascript:alert(1)', 'chrome://version',
    'data:text/html,hi', 'about:blank', `view-source:${web.url}/plain`, 'ftp://127.0.0.1/', 'no-such-site']) {
    const r = await box.nodgate(['open', url]);
    assert.ok(r.code === 1 || r.code === 2, `${url} gave exit ${r.code}`);
    assert.match(r.err, /^nodgate: /);
  }
  assert.ok((await read()).includes(`${web.url}/plain`));
});

test('scroll brings an element into view and clicks nothing', async () => {
  const out = await visit('/far');
  const r = await box.ok(['scroll', pick(out, 'Far').n]);
  assert.match(r.out, /^scrolled to \[\d+\] button "Far"/);
  await web.logged('page scrolled', (l) => l.ev === 'scroll');
  await read();
  assert.deepEqual(clicks(), []);
});

test('wrong arguments exit 2', async () => {
  for (const args of [['open'], ['click'], ['click', 'abc'], ['scroll'], ['scroll', 'abc'], ['type'], ['type', '1'], ['upload'], ['upload', '1']]) {
    const r = await box.nodgate(args);
    assert.equal(r.code, 2, `nodgate ${args.join(' ')} gave exit ${r.code}: ${r.err}`);
    assert.match(r.err, /^nodgate: /);
  }
});

test('read: title, URL, text, roles, names, values and state', async () => {
  const out = await visit('/read');
  assert.match(out, /^title: Read/m);
  assert.ok(out.split('\n').includes(`url: ${web.url}/read`), out);
  for (const s of [ 'Visible heading', 'Shadow text', 'Frame text']) {
    assert.ok(out.includes(s), `missing "${s}" in:\n${out}`);
  }
  assert.doesNotMatch(out, /invisible-text|Hidden button/);
  assert.equal(pick(out, 'Plain link').role, 'link');
  assert.equal(pick(out, 'Plain button').role, 'button');
  assert.equal(pick(out, 'Shadow button').role, 'button');
  assert.equal(pick(out, 'Frame button').role, 'button');
  assert.equal(pick(out, 'City').role, 'textbox');
  assert.match(pick(out, 'City').rest, /Initial value/);
  assert.match(pick(out, 'Notes').rest, /Some notes/);
  const on = pick(out, 'Box on');
  assert.equal(on.role, 'checkbox');
  assert.match(on.rest, /checked/);
  assert.notEqual(on.rest, pick(out, 'Box off').rest);
  pick(out, 'Hidden upload');
  const ns = elements(out).map((e) => e.n);
  assert.equal(new Set(ns).size, ns.length, 'numbers must be unique');
});

test('read never prints a password value', async () => {
  const out = await visit('/read');
  for (const name of ['Secret', 'Shadow secret', 'Frame secret']) pick(out, name);
  assert.ok(!out.includes(SECRET));
});

test('read strips control characters, and page content cannot forge an element line', async () => {
  // box.nodgate() itself rejects any control character in the output
  const out = await visit('/read');
  assert.match(out, /before.*after/);
  assert.match(out, /Evil value/);
  assert.match(out, /^\| .*\[98\] button "Body fake"/m);
  assert.match(out, /^\| .*Visible heading/m);
  assert.deepEqual(out.split(/[\n\u2028\u2029]/).filter((l) => /^\s*\[9\d\]/.test(l)), []);
});

test('read never loses the end of a long page silently', async () => {
  const out = await visit('/big');
  assert.ok(out.includes('line 0 '));
  assert.ok(out.includes('the-very-end') || out.includes('(cut)'), 'output ends without a (cut) marker');
});

test('read of 40,000 short rows finishes within 10 s', async () => {
  await open('/rows');
  const { out } = await box.ok(['read'], { timeout: 10_000 });
  assert.match(out, /^\| .*row 0\b/m);
  assert.ok(/row 39999\b/.test(out) || out.includes('(cut)'));
});

test('read of a huge page is cut visibly, and the daemon goes on', async () => {
  await open('/huge');
  const { out } = await box.ok(['read']);
  assert.ok(out.includes('(cut)'));
  pick(out, 'After the text'); // a long text must not hide the elements
  assert.ok(out.length < 20_000_000, `${out.length} characters`);
  await box.ok(['status']);
  assert.match((await open('/plain')).out, /Plain Page/);
  assert.match(await read(), /plain text here/);
});

test('a title cannot forge an element line in open or read', async () => {
  const bracketLines = (s) => s.split('\n').filter((l) => /^\s*\[/.test(l));
  const opened = (await open('/forged-title')).out;
  assert.match(opened, /^title: .*\[1\] button "Cancel"/m);
  assert.deepEqual(bracketLines(opened), []);
  const out = await read();
  assert.match(out, /^title: .*\[1\] button "Cancel"/m);
  assert.deepEqual(bracketLines(out), [pick(out, 'Real').line]);
});

test('a password field stays secret after a "show password" button', async () => {
  const out = await visit('/reveal');
  assert.ok(!out.includes(SECRET));
  await box.ok(['click', pick(out, 'Show').n]);
  await web.logged('password shown', (l) => l.ev === 'shown');
  for (let i = 0; i < 2; i++) {
    const after = await read();
    assert.ok(!after.includes(SECRET));
    assertRefused(await box.nodgate(['type', pick(after, 'Secret').n, 'new-value']), /password/i);
  }
  assert.deepEqual(web.log, [{ ev: 'shown' }]);
});

test('read copes with form fields named like DOM properties', async () => {
  const out = await visit('/clobber');
  assert.match(out, /^\| .*text after the form/m);
  pick(out, 'After');
  await box.ok(['click', pick(out, 'Inside').n]);
  await web.logged('click inside the form', (l) => l.id === 'Inside');
});

test('read says which part it does not show: a cross-origin frame', async () => {
  web.hits.length = 0;
  await open('/foreign');
  await waitFor('frame to load', () => web.hits.some((h) => h.host.startsWith('localhost') && h.path === '/plain'));
  const out = await read();
  assert.doesNotMatch(out, /plain text here/);
  assert.match(out, /cross-origin|not shown/i);
});

test('click reaches exactly the right element, with real mouse events', async () => {
  const out = await visit('/click');
  const names = ['Beta', 'Deep', 'Alpha', 'Scroller', 'Framed', 'Shady', 'Gamma', 'Deeper'];
  for (const [i, name] of names.entries()) {
    await box.ok(['click', pick(out, name).n]);
    await web.logged(`click on ${name}`, () => clicks().length > i);
    assert.deepEqual(clicks().at(-1), { ev: 'click', id: name, trusted: true });
  }
  assert.equal(clicks().length, names.length);
});

test('click on a link goes to its page', async () => {
  const out = await visit('/click');
  await box.ok(['click', pick(out, 'Go on').n]);
  await web.logged('next page', (l) => l.ev === 'landed');
  assert.match(await read(), /Landed/);
});

test('click never lands on an element that covers the target', async () => {
  const out = await visit('/covered');
  assertError(await box.nodgate(['click', pick(out, 'Under').n]));
  await read();
  assert.deepEqual(clicks(), []);
});

test('click reports a covering element, whatever its name is', async () => {
  const out = await visit('/menu');
  assertRefused(await box.nodgate(['click', pick(out, 'Under').n]), /cover/i);
  await read();
  assert.deepEqual(web.log, []);
});

test('click does not press a button that appears over the target on hover', async () => {
  const out = await visit('/hover');
  assertRefused(await box.nodgate(['click', pick(out, 'Cancel').n]));
  await web.logged('mouse over Cancel', (l) => l.ev === 'entered');
  await read();
  assert.deepEqual(web.log.filter((l) => l.ev !== 'entered'), []);
});

test('click works on a button that only moves or grows a little on hover', async () => {
  const out = await visit('/grow');
  for (const name of ['Grows', 'Moves']) {
    await box.ok(['click', pick(out, name).n]);
    await web.logged(`click on ${name}`, (l) => l.id === name);
  }
  assert.equal(clicks().length, 2);
});

test('click says so when the page removes the target on mousedown, and nothing else is clicked', async () => {
  const out = await visit('/vanish');
  assertRefused(await box.nodgate(['click', pick(out, 'Vanishes').n]), /got the mouse press but not the full click/);
  await web.logged('press', (l) => l.ev === 'pressed');
  await read();
  assert.deepEqual(web.log, [{ ev: 'pressed' }]);
});

test('click refuses scaled iframes and still works in a plain one', async () => {
  const out = await visit('/frames');
  for (const name of ['Scaled', 'Scaled parent', 'Scale property', 'Nested']) {
    assertRefused(await box.nodgate(['click', pick(out, name).n]), /scaled|transformed/i); // not a lucky "covered"
  }
  await read();
  assert.deepEqual(web.log, []);
  await box.ok(['click', pick(out, 'Plain').n]);
  await web.logged('click in the plain iframe', (l) => l.id === 'Plain');
  assert.equal(clicks().length, 1);
});

test('click refuses a select', async () => {
  const out = await visit('/select');
  assertRefused(await box.nodgate(['click', pick(out, 'Privacy').n]));
  await read();
  assert.deepEqual(web.log, []);
});

test('click reports a new tab and its URL, and stays on the current tab', async () => {
  for (const [name, url] of [['New tab', '/landed?link'], ['Popup', '/landed?script']]) {
    const out = await visit('/new-tab');
    const r = await box.ok(['click', pick(out, name).n]);
    assert.ok(r.out.includes(web.url + url), `${name}: ${r.out}`);
    await web.logged('new tab to load', (l) => l.ev === 'landed');
    await box.ok(['click', pick(out, 'Stay').n]); // the old number still works: same tab, not reloaded
    await web.logged('click in the first tab', (l) => l.id === 'Stay');
    assert.ok((await read()).split('\n').includes(`url: ${web.url}/new-tab`));
  }
});

test('type does not write into another field that takes the focus', async () => {
  for (const [name, id] of [['Now', 'now'], ['Later', 'later']]) {
    const out = await visit('/focus');
    assertRefused(await box.nodgate(['type', pick(out, name).n, 'stray text']));
    await web.logged('control: the field was focused', (l) => l.ev === 'focus' && l.id === id);
    assert.match(pick(await read(), 'Other').rest, /keep me/);
    assert.deepEqual(web.log.filter((l) => l.ev === 'input' && l.id === 'other'), []);
  }
});

for (const name of ['Keys', 'Eager', 'Picky', 'Picky editor']) {
  test(`type does not write into another field when its own key or beforeinput handler moves the focus: ${name}`, async () => {
    const out = await visit('/beforeinput');
    const r = await box.nodgate(['type', pick(out, name).n, 'stray text']);
    await web.logged('control: the focus was moved', (l) => l.ev === 'stolen');
    assert.match(pick(await read(), 'Other').rest, /"keep me"/);
    assert.deepEqual(web.log.filter((l) => l.ev === 'other-changed'), []);
    assertRefused(r);
  });
}

test('type gives no text to a field that becomes a password field on focus', async () => {
  const out = await visit('/focus');
  assertRefused(await box.nodgate(['type', pick(out, 'Turns').n, 'stray text']), /password/i);
  await web.logged('control: the field was focused', (l) => l.ev === 'focus' && l.id === 'turns');
  await read();
  assert.deepEqual(web.log.filter((l) => l.ev === 'input'), []);
});

test('type replaces the content of input, textarea and contenteditable', async () => {
  const texts = [
    `He said "hi" & 'bye' \`$HOME\` \\n %s <b>x</b>`,
    'Žluťoučký kůň 日本語 العربية 🎉👩‍👩‍👧',
    '-5 --flag',
  ];
  const out = await visit('/type');
  for (const [name, id] of [['Input', 'input'], ['Area', 'area'], ['Rich', 'rich']]) {
    const { n } = pick(out, name);
    for (const text of texts) {
      await box.ok(['type', n, text]);
      await web.logged(`"${text}" in ${name}`, (l) => l.id === id && l.value.trim() === text);
    }
  }
  const end = await read();
  for (const name of ['Input', 'Area']) {
    const { rest } = pick(end, name);
    assert.ok(rest.includes(texts[2]), rest);
    assert.doesNotMatch(rest, /old|日本語/);
  }
});

test('type: line breaks in a textarea, and an empty text clears', async () => {
  const out = await visit('/type');
  await box.ok(['type', pick(out, 'Area').n, 'one\ntwo']);
  await web.logged('two lines', (l) => l.id === 'area' && l.value === 'one\ntwo');
  await box.ok(['type', pick(out, 'Input').n, '']);
  await web.logged('cleared input', (l) => l.id === 'input' && l.value === '');
});

test('type refuses password fields and things that are not fields', async () => {
  const out = await visit('/type');
  const r = await box.nodgate(['type', pick(out, 'Pass').n, 'new-password']);
  assertError(r, /password/i);
  assert.ok(!r.err.includes('new-password'));
  assertError(await box.nodgate(['type', pick(out, 'Not a field').n, 'x']));
  await read();
  assert.deepEqual(web.log, []);
});

test('upload sends a 25 MB file intact, from a relative path', async () => {
  const data = randomBytes(25 * 1024 * 1024);
  const name = 'my clip č.mp4';
  fs.writeFileSync(path.join(box.work, name), data);
  const out = await visit('/upload');
  await box.ok(['upload', pick(out, 'Video').n, name]);
  await web.logged('change event', (l) => l.ev === 'change');
  await waitFor('upload to arrive', () => web.uploads.length, 60_000);
  assert.deepEqual(web.uploads, [{ size: data.length, sha256: createHash('sha256').update(data).digest('hex'), name }]);
});

test('upload refuses a missing file, a directory, a device and a wrong element', async () => {
  const out = await visit('/upload');
  const { n } = pick(out, 'Video');
  const file = path.join(box.work, 'small.txt');
  fs.writeFileSync(file, 'x');
  assertError(await box.nodgate(['upload', n, path.join(box.work, 'missing.mp4')]));
  assertError(await box.nodgate(['upload', n, box.work]));
  assertError(await box.nodgate(['upload', n, '/dev/null']));
  assertError(await box.nodgate(['upload', pick(out, 'Not a file input').n, file]));
  await read();
  assert.deepEqual(web.log, []);
});

test('read --new prints only what changed, and old numbers keep meaning the same element', async () => {
  await open('/read-new');
  const full = (await box.ok(['read'])).out;
  assert.match((await box.ok(['read', '--new'])).out, /nothing new, 0 lines gone/);
  await box.ok(['click', pick(full, 'Menu').n]);
  const { out } = await box.ok(['read', '--new']);
  assert.deepEqual(elements(out).map((e) => e.name), ['Delete']); // it is above First and Second on the page
  assert.match(out, /^\| fresh text$/m);
  assert.equal(out.match(/^\| old text$/gm).length, 1); // the second copy is new, the first is not
  assert.doesNotMatch(out, /First|Second/);
  assert.ok(!elements(full).some((e) => e.n === pick(out, 'Delete').n), 'a number was used twice');
  await box.ok(['click', pick(full, 'First').n]);
  await web.logged('click on First with its first number', (l) => l.id === 'First');
  assert.deepEqual(clicks().map((l) => l.id), ['First']);
  await open('/read-new'); // a new page: everything is new
  assert.match((await box.ok(['read', '--new'])).out, /"First"[^]*old text/);
});

test('read --links adds addresses, which the page cannot use to forge a line', async () => {
  await open('/links');
  const { out } = await box.ok(['read', '--links']);
  assert.ok(out.includes(`link "Plain" href="${web.url}/plain"`), out);
  assert.equal(elements(out).length, 2);
  assert.doesNotMatch((await box.ok(['read'])).out, /href=/);
});

test('read --buttons leaves out the page text, other flags are refused', async () => {
  await open('/read-new');
  const { out } = await box.ok(['read', '--buttons']);
  assert.deepEqual(elements(out).map((e) => e.name), ['First', 'Second', 'Menu']);
  assert.doesNotMatch(out, /^\|/m);
  assert.equal((await box.nodgate(['read', '--all'])).code, 2);
});

test('numbers are stale after open, even on the same page', async () => {
  const file = path.join(box.work, 'small.txt');
  fs.writeFileSync(file, 'x');
  for (const next of ['/stale', '/plain']) {
    const out = await visit('/stale');
    await open(next);
    for (const args of [['click', pick(out, 'C').n], ['type', pick(out, 'Field').n, 'x'], ['upload', pick(out, 'File').n, file]]) {
      assertStale(await box.nodgate(args), args[1]);
    }
    await read();
    assert.deepEqual(web.log, []);
  }
});

test('numbers are stale after the page itself navigates', async () => {
  const out = await visit('/stale');
  await box.ok(['click', pick(out, 'Leave').n]);
  await web.logged('next page', (l) => l.ev === 'landed');
  const { n } = pick(out, 'C');
  assertStale(await box.nodgate(['click', n]), n);
});

test('a removed or replaced element is stale, the others still work', async () => {
  const out = await visit('/stale');
  for (const [how, ev, target] of [['Remove', 'removed', 'A'], ['Replace', 'replaced', 'B']]) {
    await box.ok(['click', pick(out, how).n]);
    await web.logged(ev, (l) => l.ev === ev);
    const { n } = pick(out, target);
    assertStale(await box.nodgate(['click', n]), n);
  }
  await box.ok(['click', pick(out, 'C').n]);
  await web.logged('click on C', (l) => l.id === 'C');
  assert.equal(clicks().length, 1);
});

test('a changed name or role makes a number stale', async () => {
  const out = await visit('/changes');
  for (const [how, ev, target] of [['Rename', 'renamed', 'Save'], ['Change role', 'new-role', 'Keep']]) {
    await box.ok(['click', pick(out, how).n]);
    await web.logged(ev, (l) => l.ev === ev);
    const { n } = pick(out, target);
    assertStale(await box.nodgate(['click', n]), n);
  }
  await read();
  assert.deepEqual(clicks(), []);
});

test('any URL change makes numbers stale, even when the page keeps its elements', async () => {
  for (const [how, url] of [['Push', '/pushed'], ['Hash', '/changes#here']]) {
    const out = await visit('/changes');
    await box.ok(['click', pick(out, how).n]);
    await web.logged(how, (l) => l.ev === how);
    const { n } = pick(out, 'Steady');
    assertStale(await box.nodgate(['click', n]), n);
    const again = await read();
    assert.ok(again.split('\n').includes(`url: ${web.url}${url}`), again);
    assert.deepEqual(clicks(), []);
    await box.ok(['click', pick(again, 'Steady').n]);
    await web.logged('click with a fresh number', (l) => l.id === 'Steady');
  }
});

test('a link that now goes elsewhere is stale', async () => {
  const out = await visit('/changes');
  await box.ok(['click', pick(out, 'Retarget').n]);
  await web.logged('new link target', (l) => l.ev === 'retargeted');
  const { n } = pick(out, 'Offer');
  assertStale(await box.nodgate(['click', n]), n);
  assert.ok((await read()).includes(`url: ${web.url}/changes`));
});

test('a number that was never given out fails', async () => {
  await visit('/stale');
  assertError(await box.nodgate(['click', '9999']));
});

test('alert and confirm are dismissed and reported', async () => {
  const out = await visit('/dialogs');
  const said = async (name) => {
    const r = await box.ok(['click', pick(out, name).n]);
    const next = await box.ok(['read']); // the report may come with the next command
    return r.out + r.err + next.out + next.err;
  };
  assert.match(await said('Alert'), /ALERT-.*TEXT/);
  await web.logged('script to go on after alert', (l) => l.ev === 'after-alert');
  assert.match(await said('Confirm'), /CONFIRM-TEXT/);
  assert.equal((await web.logged('confirm answer', (l) => l.ev === 'confirm')).answer, false);
});

test('a dialog during page load does not hang open', async () => {
  const r = await open('/alert-on-load');
  const next = await box.ok(['read']);
  assert.match(next.out, /noisy page/);
  assert.match(r.out + r.err + next.out + next.err, /LOAD-TEXT/);
});

test('a click does not leave a page that asks first, but open does', async () => {
  const out = await visit('/guarded');
  await box.ok(['click', pick(out, 'Arm').n]); // Chrome only asks after a real click on the page
  await web.logged('page armed', (l) => l.ev === 'armed');
  const r = await box.nodgate(['click', pick(out, 'Go').n]); // the spec does not fix the exit code
  const next = await box.ok(['read']);
  assert.match(r.out + r.err + next.out + next.err, /beforeunload|leav/i);
  assert.ok(next.out.split('\n').includes(`url: ${web.url}/guarded`), next.out);
  assert.ok(!web.log.some((l) => l.ev === 'landed'));
  assert.match((await open('/plain')).out, /Plain Page/);
  assert.match(await read(), /plain text here/);
});

// Full structural check: signature, chunk checksums, and pixel data of the declared size.
function checkPng(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const data = [];
  let head;
  let type;
  for (let at = 8; at < b.length;) {
    const len = b.readUInt32BE(at);
    type = b.toString('latin1', at + 4, at + 8);
    const body = b.subarray(at + 8, at + 8 + len);
    assert.equal(zlib.crc32(b.subarray(at + 4, at + 8 + len)), b.readUInt32BE(at + 8 + len), `bad ${type} chunk`);
    if (type === 'IHDR') head = { w: body.readUInt32BE(0), h: body.readUInt32BE(4), depth: body[8], color: body[9] };
    if (type === 'IDAT') data.push(body);
    at += len + 12;
  }
  assert.equal(type, 'IEND');
  assert.ok(head.w > 100 && head.h > 100, `${head.w}x${head.h}`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[head.color];
  assert.equal(zlib.inflateSync(Buffer.concat(data)).length, (Math.ceil((head.w * channels * head.depth) / 8) + 1) * head.h);
}

test('shot writes a valid PNG and prints its absolute path', async () => {
  await open('/click');
  const auto = (await box.ok(['shot'])).out.trim();
  assert.equal(path.dirname(auto), path.join(box.home, 'shots'));
  checkPng(auto);
  const given = (await box.ok(['shot', 'my shot.png'])).out.trim();
  assert.equal(given, path.join(box.work, 'my shot.png'));
  checkPng(given);
  assertError(await box.nodgate(['shot', path.join(box.work, 'no-such-dir', 'x.png')]));
  assertError(await box.nodgate(['shot', 'my shot.png']), /already exists/);
});

test('a server that never answers does not hang open, and the daemon goes on', async () => {
  const r = await box.nodgate(['open', `${web.url}/hang`], { timeout: 120_000 });
  assertError(r);
  assert.match((await open('/plain')).out, /Plain Page/);
});
