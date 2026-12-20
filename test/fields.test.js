// type --add, press, choose, and date/time fields: one Chrome for the whole file, on a loopback
// host, so nothing asks for approval (approval.test.js covers that).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { assertError, assertRefused, assertStale, pick, sandbox, serve } from './helpers';

const SECRET = 'hunter2-secret';

// Reports every key and every change, whatever field it lands in.
const SPY = `<script>
  addEventListener('keydown', (e) => log({ ev: 'key', id: e.target.id, key: e.key, code: e.code, keyCode: e.keyCode, trusted: e.isTrusted }), true);
  for (const ev of ['input', 'change']) addEventListener(ev, (e) => log({ ev, id: e.target.id, value: e.target.value ?? e.target.innerText }), true);
  addEventListener('submit', (e) => { e.preventDefault(); log({ ev: 'submit', id: e.target.id }); }, true);
</script>`;

const pages = {
  '/plain': '<title>Plain</title>',
  '/landed': `<title>Landed</title><script>onload = () => log({ ev: 'landed', search: location.search })</script>`,
  '/fields': `<title>Fields</title>${SPY}
    <form id="form"><input id="input" aria-label="Input" value="old value"></form>
    <textarea id="area" aria-label="Area">one\ntwo</textarea>
    <div id="rich" aria-label="Rich" role="textbox" contenteditable style="min-height:40px"><p>old <b>bold</b></p><p>more</p></div>
    <input id="email" type="email" aria-label="Email" value="me@site">
    <input id="number" type="number" aria-label="Number" value="12">
    <input id="selects" aria-label="Selects" value="keep this" onfocus="this.select(); log({ev:'selected'})">
    <input id="pass" type="password" aria-label="Pass" value="${SECRET}">
    <button id="button" onclick="log({ev:'click'})">Button</button>
    <input id="check" type="checkbox" aria-label="Check">
    <iframe src="/inner" width="400" height="200"></iframe>`,
  '/inner': `${SPY}<form id="inner-form"><input id="framed" aria-label="Framed" value="in"></form>
    <select id="framed-select" aria-label="Framed select"><option>Public<option>Private</select>
    <input id="framed-date" type="date" aria-label="Framed date">`,
  '/search': '<title>Search</title><form action="/landed"><input name="q" aria-label="Query" value="cats"></form>',

  // Escape puts the caret after the first letter, so a second press shows where the caret really is.
  '/caret': `<title>Caret</title>${SPY}<textarea id="mid" aria-label="Mid" onkeydown="if (event.key === 'Escape') this.setSelectionRange(1, 1)">abc</textarea>`,

  '/suggest': `<title>Suggest</title>${SPY}<input id="place" aria-label="Place"><div id="list" role="listbox"></div><script>
    const all = ['Prague', 'Praia', 'Pristina'];
    let at = -1;
    const show = (names) => { at = -1; list.innerHTML = names.map((n) => '<div role="option">' + n + '</div>').join(''); };
    place.oninput = () => show(all.filter((n) => n.startsWith(place.value)));
    place.onblur = () => { show([]); log({ ev: 'blur' }); };
    place.onkeydown = (e) => {
      const n = list.children.length;
      if (e.key === 'ArrowDown') at = Math.min(at + 1, n - 1);
      if (e.key === 'ArrowUp') at = Math.max(at - 1, 0);
      if (e.key === 'Enter') { log({ ev: 'picked', name: list.children[at]?.textContent ?? null }); show([]); }
    };
  </script>`,

  // Every trick sends the focus to Other, whose form submits on Enter.
  '/tricks': `<title>Tricks</title>${SPY}
    <input id="now" aria-label="Now" onfocus="steal('now')">
    <input id="later" aria-label="Later" onfocus="setTimeout(() => steal('later'), 0)">
    <input id="keys" aria-label="Keys" onkeydown="steal('keys')">
    <div id="editor" aria-label="Editor" role="textbox" contenteditable style="min-height:30px" onkeydown="steal('editor')"></div>
    <input id="eager" aria-label="Eager" value="x" onbeforeinput="steal('eager')">
    <input id="elsewhere" aria-label="Elsewhere" onkeydown="stealIntoForeignFrame()">
    <input id="turns" aria-label="Turns" onfocus="this.type = 'password'; log({ev:'turned'})">
    <iframe id="foreign"></iframe>
    <form id="danger"><input id="other" aria-label="Other" value="keep me"></form>
    <script>
      function steal(by) { log({ ev: 'stolen', by }); other.focus(); }
      function stealIntoForeignFrame() { // nodgate cannot watch the events in a frame from another site
        document.querySelector('#foreign').contentWindow.focus();
        log({ ev: 'stolen', by: 'elsewhere' });
      }
      document.querySelector('#foreign').src = 'http://localhost:' + location.port + '/foreign-form';
    </script>`,
  '/foreign-form': `<form id="danger"><input id="other" value="keep me" onfocus="log({ev:'frame focus'})"></form>${SPY}
    <script>onfocus = () => other.focus(); addEventListener('keypress', () => log({ ev: 'char', id: 'other' }), true); log({ ev: 'frame ready' })</script>`,
  '/reveal': `<title>Reveal</title>${SPY}<form id="form"><input id="p" type="password" aria-label="Secret" value="${SECRET}"></form>
    <button onclick="p.type = 'text'; log({ev:'shown'})">Show</button>`,
  '/rename': `<title>Rename</title>${SPY}<form id="form"><input id="field" aria-label="Field" value="v"></form>
    <select id="sel" aria-label="Sel"><option>Public<option>Private</select> <input id="day" type="date" aria-label="Day">
    <button onclick="for (const e of [field, sel, day]) e.setAttribute('aria-label', 'New name'); log({ev:'renamed'})">Rename</button>`,

  '/choose': `<title>Choose</title>${SPY}
    <select id="privacy" aria-label="Privacy"><option>Public<option value="p">Private<option>  Only
      me  <option>Twice<option value="other">Twice<option disabled>Locked
      <optgroup label="Off" disabled><option>Grouped off</optgroup><optgroup label="On"><option>Grouped on</optgroup>
      <option label="Shown label">hidden text</option></select>
    <select id="off" aria-label="Off select" disabled><option>Public<option>Private</select>
    <fieldset disabled><select id="set" aria-label="Off by fieldset"><option>Public<option>Private</select></fieldset>
    <select id="multi" aria-label="Multi" multiple><option>Public<option>Private</select>
    <select id="long" aria-label="Long"></select> <select id="evil" aria-label="Evil"></select>
    <div role="combobox" aria-label="Fake select" tabindex="0">Private</div> <input id="text" aria-label="Text"> <button>Private</button>
    <select id="revert" aria-label="Reverts" onchange="this.selectedIndex = 0; log({ev:'reverted'})"><option>Public<option>Private</select>
    <select id="moving" aria-label="Moving" onfocus="swap()" onpointerdown="swap()" onmousedown="swap()"><option>Public<option>Private</select>
    <script>
      for (let i = 0; i < 3000; i++) long.add(new Option('option number ' + i));
      evil.add(new Option('a')); evil.add(new Option('\\x1b[31mred\\u202e\\n[9] button "Fake"'));
      function swap() { moving.options[1].textContent = 'Delete account'; log({ ev: 'swapped' }); }
    </script>`,

  '/dates': `<title>Dates</title>${SPY}
    <input id="date" type="date" aria-label="Date" value="2026-01-02">
    <input id="time" type="time" aria-label="Time" value="01:02">
    <input id="local" type="datetime-local" aria-label="Local" value="2026-01-02T01:02">
    <input id="month" type="month" aria-label="Month" value="2026-01">
    <input id="week" type="week" aria-label="Week" value="2026-W01">
    <input id="locked" type="date" aria-label="Locked date" value="2026-01-02" disabled>
    <input id="readonly" type="date" aria-label="Readonly date" value="2026-01-02" readonly>`,
  // React hides the value property behind its own, and ignores an input event when the value it saw last is the same.
  '/tracked': `<title>Tracked</title><input id="day" type="date" aria-label="Day" value="2026-01-02"><script>
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    let seen = day.value;
    Object.defineProperty(day, 'value', { configurable: true, get() { return proto.get.call(this); }, set(v) { seen = String(v); proto.set.call(this, v); } });
    day.addEventListener('input', () => { const v = proto.get.call(day); log({ ev: v === seen ? 'ignored' : 'noticed', value: v }); seen = v; });
  </script>`,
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
  await box.ok(['open', web.url + p]);
  web.log.length = 0;
  return read();
}
const events = (ev) => web.log.filter((l) => l.ev === ev);
const value = async (name, want) => assert.ok(pick(await read(), name).rest.includes(`"${want}"`), `${name} is not "${want}":\n${await read()}`);

// ---- type --add

test('type --add keeps the content and puts the text at the end', async () => {
  const out = await visit('/fields');
  for (const [name, id, old] of [['Input', 'input', 'old value'], ['Area', 'area', 'one\ntwo'], ['Email', 'email', 'me@site'], ['Number', 'number', '12'], ['Framed', 'framed', 'in']]) {
    const { n } = pick(out, name);
    for (const [add, want] of [['3', `${old}3`], ['45', `${old}345`]]) {
      await box.ok(['type', '--add', n, add]);
      await web.logged(`"${want}" in ${name}`, (l) => l.ev === 'input' && l.id === id && l.value === want);
    }
  }
});

test('type --add works in a contenteditable with several paragraphs', async () => {
  const { n } = pick(await visit('/fields'), 'Rich');
  for (const [add, end] of [[' and', 'more and'], [' 🎉 č', 'more and 🎉 č']]) {
    await box.ok(['type', '--add', n, add]);
    await web.logged(end, (l) => l.id === 'rich' && l.value.replace(/\u00a0/g, ' ').trim().endsWith(end) && l.value.startsWith('old bold'));
  }
});

test('type --add does not replace the content of a field that selects itself on focus', async () => {
  await box.ok(['type', '--add', pick(await visit('/fields'), 'Selects').n, '!']);
  await web.logged('control: the field selected itself', (l) => l.ev === 'selected');
  await value('Selects', 'keep this!');
});

test('type: --add counts only as the first argument, and the text may start with "-"', async () => {
  const { n } = pick(await visit('/fields'), 'Input');
  await box.ok(['type', n, '--add']);
  await value('Input', '--add');
  await box.ok(['type', '--add', n, '--add']);
  await value('Input', '--add--add');
  for (const args of [['--add'], ['--add', n], ['--add', 'abc', 'x']]) {
    assert.equal((await box.nodgate(['type', ...args])).code, 2, args.join(' '));
  }
  await value('Input', '--add--add');
});

test('type --add with an empty text does not clear the field', async () => {
  await box.nodgate(['type', '--add', pick(await visit('/fields'), 'Input').n, '']); // the spec does not fix the exit code
  await value('Input', 'old value');
});

// ---- press

test('press sends real key events, also into a frame', async () => {
  const out = await visit('/fields');
  const keys = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 };
  for (const [name, id] of [['Input', 'input'], ['Email', 'email'], ['Rich', 'rich'], ['Framed', 'framed']]) {
    for (const [key, keyCode] of Object.entries(keys)) {
      await box.ok(['press', pick(out, name).n, key]);
      await web.logged(`${key} in ${name}`, (l) => l.ev === 'key' && l.id === id && l.key === key);
      assert.deepEqual(events('key').at(-1), { ev: 'key', id, key, code: key, keyCode, trusted: true });
    }
  }
  assert.equal(events('key').length, 16);
});

test('press Enter submits a form once, and the other keys do not', async () => {
  const { n } = pick(await visit('/fields'), 'Input');
  for (const key of ['Escape', 'ArrowDown', 'ArrowUp', 'Enter']) await box.ok(['press', n, key]);
  await web.logged('submit', (l) => l.ev === 'submit' && l.id === 'form');
  await value('Input', 'old value');
  assert.equal(events('submit').length, 1);
});

test('press Enter follows a form to its next page', async () => {
  await box.ok(['press', pick(await visit('/search'), 'Query').n, 'Enter']);
  await web.logged('next page', (l) => l.ev === 'landed' && l.search === '?q=cats');
  assert.match(await read(), /title: Landed/);
});

test('press Enter makes a new line at the end of a textarea and a contenteditable', async () => {
  const out = await visit('/fields');
  await box.ok(['press', pick(out, 'Area').n, 'Enter']);
  await web.logged('new line', (l) => l.ev === 'input' && l.id === 'area' && l.value === 'one\ntwo\n');
  const { n } = pick(out, 'Rich');
  await box.ok(['press', n, 'Enter']);
  await box.ok(['type', '--add', n, 'last']);
  await web.logged('new paragraph', (l) => l.ev === 'input' && l.id === 'rich' && /^old bold\s+more\n+last\s*$/.test(l.value));
});

test('press leaves the caret alone when the field already has the focus', async () => {
  const { n } = pick(await visit('/caret'), 'Mid');
  await box.ok(['press', n, 'Escape']); // the page moves the caret after "a"
  await box.ok(['press', n, 'Enter']);
  assert.equal((await web.logged('new line', (l) => l.ev === 'input')).value, 'a\nbc');
});

test('type, ArrowDown and Enter pick from a suggestion list', async () => {
  const { n } = pick(await visit('/suggest'), 'Place');
  await box.ok(['type', n, 'Pra']);
  assert.match(await read(), /Praia/);
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowDown', 'Enter']) await box.ok(['press', n, key]);
  assert.equal((await web.logged('a choice', (l) => l.ev === 'picked')).name, 'Praia');
  assert.deepEqual(events('blur'), []);
});

test('press: wrong arguments exit 2 and press nothing', async () => {
  const { n } = pick(await visit('/fields'), 'Input');
  for (const args of [[], [n], ['abc', 'Enter'], [n, ''], ...['enter', 'ENTER', 'Return', 'Tab', 'Delete', 'a', 'Control+Enter', '\r', 'constructor'].map((k) => [n, k])]) {
    const r = await box.nodgate(['press', ...args]);
    assert.equal(r.code, 2, `press ${JSON.stringify(args)} gave exit ${r.code}: ${r.err}`);
  }
  await read();
  assert.deepEqual(web.log, []);
});

// ---- what both refuse

test('type --add and press refuse password fields and things that are not fields', async () => {
  const out = await visit('/fields');
  for (const args of [['type', '--add', pick(out, 'Pass').n, 'added-text'], ['press', pick(out, 'Pass').n, 'Enter']]) {
    const r = await box.nodgate(args);
    assertRefused(r, /password/i);
    assert.ok(!r.err.includes('added-text'));
  }
  for (const name of ['Button', 'Check', 'Framed select']) {
    assertRefused(await box.nodgate(['press', pick(out, name).n, 'Enter']));
    assertRefused(await box.nodgate(['type', '--add', pick(out, name).n, 'x']));
  }
  await read();
  assert.deepEqual(web.log, []);
});

test('a revealed password field stays refused, and a field that becomes one on focus gets nothing', async () => {
  let out = await visit('/reveal');
  await box.ok(['click', pick(out, 'Show').n]);
  await web.logged('password shown', (l) => l.ev === 'shown');
  out = await read();
  assertRefused(await box.nodgate(['press', pick(out, 'Secret').n, 'Enter']), /password/i);
  assertRefused(await box.nodgate(['type', '--add', pick(out, 'Secret').n, 'x']), /password/i);
  await read();
  assert.deepEqual(web.log, [{ ev: 'shown' }]);
  for (const args of [['press', 'N', 'Enter'], ['type', '--add', 'N', 'x']]) {
    out = await visit('/tricks');
    assertRefused(await box.nodgate(args.map((a) => (a === 'N' ? pick(out, 'Turns').n : a))), /password/i);
    await web.logged('control: the field turned', (l) => l.ev === 'turned');
    await read();
    assert.deepEqual([...events('key'), ...events('input')], []);
  }
});

test('control: Enter in Other does submit its form', async () => {
  await box.ok(['press', pick(await visit('/tricks'), 'Other').n, 'Enter']);
  await web.logged('submit', (l) => l.ev === 'submit' && l.id === 'danger');
});

for (const name of ['Now', 'Later', 'Keys', 'Editor', 'Elsewhere']) {
  test(`press Enter does not submit another form when the page moves the focus: ${name}`, async () => {
    const r = await box.nodgate(['press', pick(await visit('/tricks'), name).n, 'Enter']);
    await web.logged('control: the focus was moved', (l) => l.ev === 'stolen');
    await value('Other', 'keep me');
    assert.deepEqual(web.log.filter((l) => l.ev === 'submit' || l.id === 'other'), []);
    if (name === 'Now' || name === 'Later') assertRefused(r); // the key was never sent
  });
}

for (const name of ['Now', 'Later', 'Eager']) {
  test(`type --add does not write into another field when the page moves the focus: ${name}`, async () => {
    const r = await box.nodgate(['type', '--add', pick(await visit('/tricks'), name).n, 'stray']);
    await web.logged('control: the focus was moved', (l) => l.ev === 'stolen');
    await value('Other', 'keep me');
    assert.deepEqual(web.log.filter((l) => l.id === 'other'), []);
    assertRefused(r);
  });
}

test('old numbers are stale for type --add, press, choose and date fields', async () => {
  const all = (out) => [['type', '--add', pick(out, 'Field').n, 'x'], ['press', pick(out, 'Field').n, 'Enter'],
    ['choose', pick(out, 'Sel').n, 'Private'], ['type', pick(out, 'Day').n, '2026-12-31']];
  const stale = async (out) => {
    for (const args of all(out)) assertStale(await box.nodgate(args), args.find((a) => /^\d+$/.test(a)));
    await read();
    for (const ev of ['key', 'input', 'change', 'submit']) assert.deepEqual(events(ev), []);
  };
  let out = await visit('/rename');
  await box.ok(['click', pick(out, 'Rename').n]);
  await web.logged('new names', (l) => l.ev === 'renamed');
  await stale(out);
  out = await visit('/rename');
  await box.ok(['open', `${web.url}/rename`]); // no read: a new page may give out the same numbers again
  await stale(out);
});

// ---- choose

test('choose picks by the visible text and fires input, then change', async () => {
  const out = await visit('/choose');
  const { n } = pick(out, 'Privacy');
  for (const [option, val] of [['Private', 'p'], ['Only me', 'Only me'], ['Grouped on', 'Grouped on'], ['Shown label', 'hidden text'], ['Public', 'Public']]) {
    web.log.length = 0;
    await box.ok(['choose', n, option]);
    await web.logged(`change to ${option}`, (l) => l.ev === 'change');
    await web.logged(`input to ${option}`, (l) => l.ev === 'input');
    assert.deepEqual(web.log.filter((l) => l.ev !== 'key').map(({ id, value: v }) => [id, v]), [['privacy', val], ['privacy', val]]);
    assert.ok(pick(await read(), 'Privacy').rest.includes(option), `read does not show ${option}`);
  }
});

test('choose works in a frame', async () => {
  await box.ok(['choose', pick(await visit('/fields'), 'Framed select').n, 'Private']);
  await web.logged('change', (l) => l.ev === 'change' && l.id === 'framed-select' && l.value === 'Private');
});

test('choose refuses a wrong, partial, doubled or disabled option and changes nothing', async () => {
  const { n } = pick(await visit('/choose'), 'Privacy');
  for (const option of ['private', 'Priv', 'Private!', 'p', '', 'Twice', 'Locked', 'Grouped off', 'On']) {
    const r = await box.nodgate(['choose', n, option]);
    if (option === '') assert.notEqual(r.code, 0);
    else assertRefused(r);
  }
  assertRefused(await box.nodgate(['choose', n, 'Nope']), /Public.*Private.*Only me/);
  await read();
  assert.deepEqual([...events('input'), ...events('change')], []);
});

test('choose refuses disabled and multiple selects and things that are not a select', async () => {
  const out = await visit('/choose');
  for (const name of ['Off select', 'Off by fieldset', 'Multi', 'Fake select', 'Text', 'Private']) {
    assertRefused(await box.nodgate(['choose', pick(out, name).n, 'Private']));
  }
  await read();
  assert.deepEqual([...events('input'), ...events('change')], []);
  for (const args of [[], ['1'], ['abc', 'Private']]) assert.equal((await box.nodgate(['choose', ...args])).code, 2);
});

test('choose: the list of options in the error is cut, on one line, without control characters', async () => {
  const out = await visit('/choose');
  const long = await box.nodgate(['choose', pick(out, 'Long').n, 'Nope']);
  assertRefused(long, /option number 0/);
  assert.ok(long.err.length < 5000, `${long.err.length} characters`);
  assertRefused(await box.nodgate(['choose', pick(out, 'Evil').n, 'Nope']), /red/);
});

test('choose says so when the page puts the old option back', async () => {
  const r = await box.nodgate(['choose', pick(await visit('/choose'), 'Reverts').n, 'Private']);
  await web.logged('control: the page reverted', (l) => l.ev === 'reverted');
  assertRefused(r);
});

test('choose does not pick an option that the page renames when the select gets the focus', async () => {
  const r = await box.nodgate(['choose', pick(await visit('/choose'), 'Moving').n, 'Private']);
  const out = await read();
  // Never focusing the select is fine too: then the option is still Private.
  if (events('swapped').length) {
    assertError(r);
    assert.doesNotMatch(pick(out, 'Moving').rest, /Delete account/);
    assert.deepEqual(events('change'), []);
  } else assert.equal(r.code, 0);
});

// ---- date and time

const DATES = [['Date', 'date', '2026-12-31'], ['Time', 'time', '18:30'], ['Local', 'local', '2026-12-31T18:30'], ['Month', 'month', '2026-12'], ['Week', 'week', '2026-W52']];

test('type sets and clears date and time fields, with input and change', async () => {
  const out = await visit('/dates');
  for (const [name, id, val] of [...DATES, ...DATES.map(([name, id]) => [name, id, ''])]) {
    await box.ok(['type', pick(out, name).n, val]);
    for (const ev of ['input', 'change']) await web.logged(`${ev} "${val}" in ${name}`, (l) => l.ev === ev && l.id === id && l.value === val);
    if (val) await value(name, val);
  }
  await box.ok(['type', pick(await visit('/fields'), 'Framed date').n, '2026-12-31']);
  await value('Framed date', '2026-12-31');
});

test('a value a date or time field does not take is an error that names the format, and the old value stays', async () => {
  const out = await visit('/dates');
  const bad = {
    Date: [/YYYY-MM-DD|\d{4}-\d\d-\d\d/i, 'tomorrow', '31.12.2026', '12/31/2026', '2026-02-30', '2026-12-31T18:30'],
    Time: [/HH:MM|\d\d:\d\d/i, '25:00', '6:30 PM', '1830'],
    Local: [/(DD|\d\d)T(HH|\d\d)/i, '2026-12-31', '18:30'],
    Month: [/YYYY-MM|\d{4}-\d\d/i, '2026-13', 'December'],
    Week: [/W(WW|NN|\d\d)/i, '2026-W60', '52'],
  };
  for (const [name, [format, ...values]] of Object.entries(bad)) {
    for (const v of values) {
      const r = await box.nodgate(['type', pick(out, name).n, v]);
      assertRefused(r);
      assert.match(r.err.replace(v, ''), format, `${name} ${v}`);
    }
    await value(name, { Date: '2026-01-02', Time: '01:02', Local: '2026-01-02T01:02', Month: '2026-01', Week: '2026-W01' }[name]);
  }
});

test('type --add, and a disabled or read-only date field, are refused', async () => {
  const out = await visit('/dates');
  assertRefused(await box.nodgate(['type', '--add', pick(out, 'Date').n, '2026-12-31']));
  for (const name of ['Locked date', 'Readonly date']) {
    assertRefused(await box.nodgate(['type', pick(out, name).n, '2026-12-31']));
    await value(name, '2026-01-02');
  }
  await value('Date', '2026-01-02');
  assert.deepEqual(web.log, []);
});

test('press refuses date and time fields', async () => {
  const out = await visit('/dates');
  for (const [name] of DATES) {
    for (const key of ['ArrowUp', 'Enter']) assertRefused(await box.nodgate(['press', pick(out, name).n, key]));
  }
  assert.equal(await read(), out);
  assert.deepEqual(web.log, []);
});

test('a page that tracks values like React notices the new date', async () => {
  await box.ok(['type', pick(await visit('/tracked'), 'Day').n, '2026-12-31']);
  const e = await web.logged('the page to react', (l) => l.value === '2026-12-31');
  assert.equal(e.ev, 'noticed');
});
