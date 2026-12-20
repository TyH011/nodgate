// The approval window. The test answers it with real mouse events, over a debugging port that only
// this test's Chrome wrapper opens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { assertError, assertRefused, elements, pick, sandbox, serve, waitFor } from './helpers';

const button = (name) => `<button onclick="log({ev:'click', id:'${name}'})">${name}</button>`;
const pages = {
  // like TikTok's caption: no name, and the list closes when the page loses the focus
  '/hashtags': `<title>Hashtags</title><div role="combobox" contenteditable style="width:300px;height:40px"></div><ul id="l" hidden><li>#ai</li></ul>
    <script>
      const c = document.querySelector('[contenteditable]');
      c.oninput = () => { l.hidden = !c.textContent.endsWith('#ai'); };
      addEventListener('blur', () => { l.hidden = true; log({ ev: 'blur' }); });
      c.onkeydown = (e) => { if (e.key !== 'Enter') return; e.preventDefault(); log({ ev: 'enter', picked: !l.hidden }); };
    </script>`,
  '/': `<title>Site</title>${button('Publish')} ${button('Next')} <button onclick="log({ev:'click', id:'icon'})"><svg width="20" height="20"></svg></button>
    <a href="/other">Other page</a> <a href="#" onclick="log({ev:'click', id:'fake link'})">Fake link</a>
    <input aria-label="Title" onclick="log({ev:'click', id:'title'})">`,
  '/other': '<title>Other</title>',
  '/deep': '<title>Deep</title><div style="height:3000px"></div><iframe src="/deep-frame" width="400" height="200"></iframe><div style="height:3000px"></div>',
  '/deep-frame': `<p>text</p>${button('Deep')}`,
  '/swap': `<title>Swap</title><button id="b" onclick="log({ev:'click', id: b.textContent})">Save</button>
    <script>addEventListener('blur', () => { b.textContent = 'Delete'; }); setTimeout(() => { b.textContent = 'Delete'; }, 4000)</script>`,
  '/form': `<title>Form</title><form onsubmit="event.preventDefault(); log({ev:'submit'})"><input id="msg" aria-label="Message" value="hi"></form>
    <form onsubmit="event.preventDefault(); log({ev:'submit other'})"><input aria-label="Comment"></form>
    <select id="sel" aria-label="Privacy" onchange="log({ev:'change', value: this.selectedOptions[0].textContent})"><option>Draft<option>Public<option>Private</select>
    <button aria-label="Message" onclick="log({ev:'click', id:'message button'})">x</button>
    <script>msg.addEventListener('keydown', (e) => log({ ev: 'key', key: e.key }));</script>`,
  '/markup': '<title>Markup</title><button aria-label="<img src=x onerror=answer=\'once\'>" onclick="log({ev:\'click\', id:\'markup\'})">x</button>',
};
let web, box;

before(async () => {
  web = await serve(pages);
  box = sandbox({ 'site.test': new URL(web.url).port }, '--remote-debugging-port=0');
  await box.ok(['start']);
});
after(async () => { await box?.cleanup(); web?.close(); });
beforeEach(() => {
  web.log.length = 0;
  fs.rmSync(path.join(box.home, 'allowed.json'), { force: true }); // no test may live on the "always" of another
});

const port = () => fs.readFileSync(path.join(box.profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
const windows = async () => (await (await fetch(`http://127.0.0.1:${port()}/json`)).json()).filter((t) => t.title.startsWith('Allow this'));
const asked = () => waitFor('the approval window', async () => (await windows())[0]);
const noWindow = () => waitFor('the approval window to close', async () => !(await windows()).length);

async function inWindow(target, fn) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0;
  const send = (method, params) => new Promise((ok) => {
    const mine = ++id;
    ws.addEventListener('message', (m) => { const r = JSON.parse(m.data); if (r.id === mine) ok(r.result); });
    ws.send(JSON.stringify({ id: mine, method, params }));
  });
  try { return await fn(send); } finally { ws.close(); }
}
const evaluate = (target, expression) => inWindow(target, async (send) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value);

async function answer(target, name) {
  const [x, y] = await evaluate(target, `(() => { const r = [...document.querySelectorAll('button')]
    .find((b) => b.textContent === ${JSON.stringify(name)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await inWindow(target, async (send) => {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  });
}

async function read(page = '/') {
  await box.ok(['open', `http://site.test${page}`]);
  return (await box.ok(['read'])).out;
}
const clicks = () => web.log.filter((l) => l.ev === 'click').map((l) => l.id);

test('a button is not clicked before the user allows it, and "once" means once', async () => {
  const { n } = pick(await read(), 'Publish');
  for (let i = 1; i <= 2; i++) {
    const run = box.nodgate(['click', n]);
    const w = await asked();
    const text = await evaluate(w, 'document.body.innerText');
    assert.match(text, /site\.test/);
    assert.match(text, /button "Publish"/);
    assert.equal(clicks().length, i - 1);
    await answer(w, 'Allow once');
    assert.equal((await run).code, 0);
    await waitFor('the click', () => clicks().length === i);
    await noWindow();
  }
});

test('the box in the window is around the button, also in a frame on a scrolled page', async () => {
  for (const [page, name] of [['/', 'Publish'], ['/deep', 'Deep']]) {
    const run = box.nodgate(['click', pick(await read(page), name).n]);
    const w = await asked();
    const marked = await evaluate(w, `(() => { const i = document.images[0].getBoundingClientRect();
      const b = document.querySelector('#box').getBoundingClientRect();
      return [(b.x - i.x) / i.width, (b.y - i.y) / i.height, b.width / i.width, b.height / i.height]; })()`);
    const tabs = await (await fetch(`http://127.0.0.1:${port()}/json`)).json();
    const real = await evaluate(tabs.find((t) => t.url === `http://site.test${page}`), `(() => {
      const f = document.querySelector('iframe'); const o = f ? f.getBoundingClientRect() : { x: 0, y: 0 };
      const r = [...(f ? f.contentDocument : document).querySelectorAll('button')].find((b) => b.textContent === '${name}').getBoundingClientRect();
      return [(o.x + (f?.clientLeft || 0) + r.x) / innerWidth, (o.y + (f?.clientTop || 0) + r.y) / innerHeight, r.width / innerWidth, r.height / innerHeight]; })()`);
    marked.forEach((v, i) => assert.ok(Math.abs(v - real[i]) < 0.005, `${name}: ${marked} is not ${real}`));
    await answer(w, 'Do not allow');
    assertRefused(await run, /did not allow/);
    await noWindow();
  }
});

test('"do not allow" and closing the window both stop the click', async () => {
  const { n } = pick(await read(), 'Publish');
  for (const no of [(w) => answer(w, 'Do not allow'), (w) => fetch(`http://127.0.0.1:${port()}/json/close/${w.id}`)]) {
    const run = box.nodgate(['click', n]);
    await no(await asked());
    assertRefused(await run, /the user did not allow it/);
    await noWindow();
  }
  assert.deepEqual(clicks(), []);
});

test('"always" is remembered for that button only, also after a restart', async () => {
  let out = await read();
  const run = box.nodgate(['click', pick(out, 'Next').n]);
  await answer(await asked(), 'Always allow on this site');
  assert.equal((await run).code, 0);
  await box.ok(['stop']);
  await box.ok(['start']);
  out = await read();
  await box.ok(['click', pick(out, 'Next').n]);
  await waitFor('both clicks', () => clicks().length === 2);
  const other = box.nodgate(['click', pick(out, 'Publish').n]);
  await answer(await asked(), 'Do not allow');
  assertRefused(await other, /did not allow/);
  assert.deepEqual(clicks(), ['Next', 'Next']);
});

test('text fields and links to another page need no approval, links that only run code do', async () => {
  const out = await read();
  await box.ok(['click', pick(out, 'Title').n]);
  const fake = box.nodgate(['click', pick(out, 'Fake link').n]);
  await answer(await asked(), 'Do not allow');
  assertRefused(await fake, /did not allow/);
  assert.match((await box.ok(['click', pick(out, 'Other page').n])).out, /clicked/);
  assert.match((await box.ok(['read'])).out, /title: Other/);
  assert.deepEqual(clicks(), ['title']);
});

test('a button without a name cannot be allowed for ever', async () => {
  const run = box.nodgate(['click', pick(await read(), '').n]);
  const w = await asked();
  assert.equal(await evaluate(w, `[...document.querySelectorAll('button')].map((b) => b.textContent).join()`), 'Do not allow,Allow once');
  await answer(w, 'Do not allow');
  assertRefused(await run, /did not allow/);
});

test('a button that changed while the user was deciding is not clicked', async () => {
  const run = box.nodgate(['click', pick(await read('/swap'), 'Save').n]);
  const w = await asked();
  await waitFor('the swap', async () => {
    const tabs = await (await fetch(`http://127.0.0.1:${port()}/json`)).json();
    return await evaluate(tabs.find((t) => t.title === 'Swap'), 'b.textContent') === 'Delete';
  });
  await answer(w, 'Allow once');
  const r = await run;
  assert.equal(r.code, 1);
  assert.match(r.err, /is stale/);
  assert.deepEqual(clicks(), []);
});

test('a page cannot put markup into the approval window', async () => {
  const { n } = /\[(?<n>\d+)\] button "<img/.exec(await read('/markup')).groups;
  const run = box.nodgate(['click', n]);
  const w = await asked();
  assert.equal(await evaluate(w, 'document.images.length'), 1); // only the screenshot
  await answer(w, 'Do not allow');
  assertRefused(await run, /did not allow/);
});

test('when the caller is gone the window closes and nothing is clicked', async () => {
  const { n } = pick(await read(), 'Publish');
  const run = box.nodgate(['click', n], { timeout: 4000 });
  run.catch(() => {});
  await asked();
  await assert.rejects(run, /did not finish/);
  await noWindow();
  await box.ok(['read']);
  assert.deepEqual(clicks(), []);
});

// ---- press Enter and choose

const logFile = () => fs.readFileSync(path.join(box.home, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const seen = (ev) => web.log.filter((l) => l.ev === ev);
const inPage = async (title, expression) => {
  const tabs = await (await fetch(`http://127.0.0.1:${port()}/json`)).json();
  return evaluate(tabs.find((t) => t.title === title), expression);
};

test('press Enter and choose ask with their exact label, "no" stops them, "once" means once', async () => {
  const out = await read('/form');
  for (const [args, label, ev] of [
    [['press', pick(out, 'Message', 'textbox').n, 'Enter'], 'press Enter in textbox "Message"', 'submit'],
    [['choose', pick(out, 'Privacy').n, 'Public'], 'choose "Public" in combobox "Privacy"', 'change'],
  ]) {
    for (const [reply, approval] of [['Do not allow', 'no'], ['Allow once', 'once'], ['Do not allow', 'no']]) {
      const before = seen(ev).length;
      const run = box.nodgate(args);
      const w = await asked();
      const text = await evaluate(w, 'document.body.innerText');
      assert.ok(text.includes(label), text);
      assert.match(text, /site\.test/);
      assert.equal(seen(ev).length, before);
      await answer(w, reply);
      const r = await run;
      if (approval === 'no') assertRefused(r, /did not allow/);
      else {
        assert.equal(r.code, 0, r.err);
        await waitFor(ev, () => seen(ev).length === 1);
      }
      await noWindow();
      const e = logFile().at(-1);
      assert.deepEqual([e.command, e.host, e.approval, e.result === 'ok'], [args[0], 'site.test', approval, approval === 'once']);
    }
    assert.equal(seen(ev).length, 1);
  }
  assert.equal(seen('key').length, 1);
});

test('the other keys do not ask', async () => {
  const { n } = pick(await read('/form'), 'Message', 'textbox');
  for (const key of ['Escape', 'ArrowUp', 'ArrowDown']) await box.ok(['press', n, key], { timeout: 10_000 });
  await waitFor('the keys', () => seen('key').length === 3);
  assert.ok(!('approval' in logFile().at(-1)));
});

test('"always" for Enter or an option covers nothing else', async () => {
  const out = await read('/form');
  const message = pick(out, 'Message', 'textbox').n;
  const privacy = pick(out, 'Privacy').n;
  for (const args of [['press', message, 'Enter'], ['choose', privacy, 'Public']]) {
    const run = box.nodgate(args);
    await answer(await asked(), 'Always allow on this site');
    assert.equal((await run).code, 0);
    await noWindow();
    assert.equal(logFile().at(-1).approval, 'always');
    await box.ok(args, { timeout: 10_000 });
    assert.equal(logFile().at(-1).approval, 'remembered');
  }
  const before = web.log.length;
  for (const args of [['choose', privacy, 'Private'], ['press', pick(out, 'Comment').n, 'Enter'], ['click', pick(out, 'Message', 'button').n]]) {
    const run = box.nodgate(args);
    await answer(await asked(), 'Do not allow');
    assertRefused(await run, /did not allow/);
    await noWindow();
  }
  await box.ok(['read']);
  assert.equal(web.log.length, before);
});

test('an option, select or field that changed while the user was deciding is not used', async () => {
  for (const [what, change] of [
    [['choose', 'Privacy', 'Private'], "sel.options[2].textContent = 'Delete all'"],
    [['choose', 'Privacy', 'Private'], "sel.options[2].disabled = true"],
    [['choose', 'Privacy', 'Private'], "sel.options[2].value = 'everyone'"],
    [['choose', 'Privacy', 'Private'], "sel.add(new Option('Delete all'), 2)"],
    [['choose', 'Privacy', 'Private'], "sel.setAttribute('aria-label', 'Account')"],
    [['press', 'Message', 'Enter'], "msg.setAttribute('aria-label', 'Password hint')"],
    [['press', 'Message', 'Enter'], "msg.type = 'password'"],
    [['press', 'Message', 'Enter'], "msg.replaceWith(msg.cloneNode())"],
  ]) {
    const out = await read('/form');
    web.log.length = 0;
    const run = box.nodgate([what[0], elements(out).find((e) => e.name === what[1] && e.role !== 'button').n, what[2]]);
    const w = await asked();
    await inPage('Form', `${change}; 1`);
    await answer(w, 'Allow once');
    const r = await run;
    await noWindow();
    await box.ok(['read']);
    if (change.startsWith('sel.add')) { // the right option only moved: taking it is fine, its neighbour is not
      assert.deepEqual(seen('change').map((l) => l.value), r.code ? [] : ['Private']);
    } else {
      assertError(r);
      assert.deepEqual(web.log, [], change);
    }
  }
});

test('when the caller is gone, Enter is not pressed', async () => {
  const run = box.nodgate(['press', pick(await read('/form'), 'Message', 'textbox').n, 'Enter'], { timeout: 4000 });
  run.catch(() => {});
  await asked();
  await assert.rejects(run, /did not finish/);
  await noWindow();
  await box.ok(['read']);
  assert.deepEqual(web.log, []);
  const e = await waitFor('the log line', () => { const l = logFile().at(-1); return l.command === 'press' && l.result !== 'ok' && l; });
  assert.equal(e.approval, 'no answer');
});

test('closing the window stops Enter and choose, and is logged as "no"', async () => {
  const out = await read('/form');
  for (const args of [['press', pick(out, 'Message', 'textbox').n, 'Enter'], ['choose', pick(out, 'Privacy').n, 'Public']]) {
    const run = box.nodgate(args);
    await fetch(`http://127.0.0.1:${port()}/json/close/${(await asked()).id}`);
    assertRefused(await run, /did not allow/);
    await noWindow();
    const e = logFile().at(-1);
    assert.deepEqual([e.command, e.approval], [args[0], 'no']);
  }
  await box.ok(['read']);
  assert.deepEqual(web.log, []);
});

// A headless page never loses the focus, so only a visible Chrome can fail here: set NODGATE_HEADLESS to '0' in test/helpers.
test('a list of suggestions stays open while the user decides', async () => {
  const { n } = pick(await read('/hashtags'), '');
  await box.ok(['type', '--add', n, '#ai']);
  await box.ok(['wait', '| #ai', '5']);
  const run = box.nodgate(['press', n, 'Enter']);
  await answer(await asked(), 'Allow once');
  assert.equal((await run).code, 0);
  const enter = await web.logged('Enter', (l) => l.ev === 'enter');
  assert.deepEqual([enter.picked, web.log.filter((l) => l.ev === 'blur').length], [true, 0]);
});
