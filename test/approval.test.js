// The approval window. The test answers it with real mouse events, over a debugging port that only
// this test's Chrome wrapper opens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { assertRefused, pick, sandbox, serve, waitFor } from './helpers';

const button = (name) => `<button onclick="log({ev:'click', id:'${name}'})">${name}</button>`;
const pages = {
  '/': `<title>Site</title>${button('Publish')} ${button('Next')} <button onclick="log({ev:'click', id:'icon'})"><svg width="20" height="20"></svg></button>
    <a href="/other">Other page</a> <a href="#" onclick="log({ev:'click', id:'fake link'})">Fake link</a>
    <input aria-label="Title" onclick="log({ev:'click', id:'title'})">`,
  '/other': '<title>Other</title>',
  '/deep': '<title>Deep</title><div style="height:3000px"></div><iframe src="/deep-frame" width="400" height="200"></iframe><div style="height:3000px"></div>',
  '/deep-frame': `<p>text</p>${button('Deep')}`,
  '/swap': `<title>Swap</title><button id="b" onclick="log({ev:'click', id: b.textContent})">Save</button>
    <script>addEventListener('blur', () => { b.textContent = 'Delete'; }); setTimeout(() => { b.textContent = 'Delete'; }, 4000)</script>`,
  '/markup': '<title>Markup</title><button aria-label="<img src=x onerror=answer=\'once\'>" onclick="log({ev:\'click\', id:\'markup\'})">x</button>',
};
let web, box;

before(async () => {
  web = await serve(pages);
  box = sandbox({ 'site.test': new URL(web.url).port }, '--remote-debugging-port=0');
  await box.ok(['start']);
});
after(async () => { await box?.cleanup(); web?.close(); });
beforeEach(() => { web.log.length = 0; });

const port = () => fs.readFileSync(path.join(box.profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
const windows = async () => (await (await fetch(`http://127.0.0.1:${port()}/json`)).json()).filter((t) => t.title === 'Allow this click?');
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
    const run = box.sb(['click', n]);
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
    const run = box.sb(['click', pick(await read(page), name).n]);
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
    const run = box.sb(['click', n]);
    await no(await asked());
    assertRefused(await run, /the user did not allow it/);
    await noWindow();
  }
  assert.deepEqual(clicks(), []);
});

test('"always" is remembered for that button only, also after a restart', async () => {
  let out = await read();
  const run = box.sb(['click', pick(out, 'Next').n]);
  await answer(await asked(), 'Always allow on this site');
  assert.equal((await run).code, 0);
  await box.ok(['stop']);
  await box.ok(['start']);
  out = await read();
  await box.ok(['click', pick(out, 'Next').n]);
  await waitFor('both clicks', () => clicks().length === 2);
  const other = box.sb(['click', pick(out, 'Publish').n]);
  await answer(await asked(), 'Do not allow');
  assertRefused(await other, /did not allow/);
  assert.deepEqual(clicks(), ['Next', 'Next']);
});

test('text fields and links to another page need no approval, links that only run code do', async () => {
  const out = await read();
  await box.ok(['click', pick(out, 'Title').n]);
  const fake = box.sb(['click', pick(out, 'Fake link').n]);
  await answer(await asked(), 'Do not allow');
  assertRefused(await fake, /did not allow/);
  assert.match((await box.ok(['click', pick(out, 'Other page').n])).out, /clicked/);
  assert.match((await box.ok(['read'])).out, /title: Other/);
  assert.deepEqual(clicks(), ['title']);
});

test('a button without a name cannot be allowed for ever', async () => {
  const run = box.sb(['click', pick(await read(), '').n]);
  const w = await asked();
  assert.equal(await evaluate(w, `[...document.querySelectorAll('button')].map((b) => b.textContent).join()`), 'Do not allow,Allow once');
  await answer(w, 'Do not allow');
  assertRefused(await run, /did not allow/);
});

test('a button that changed while the user was deciding is not clicked', async () => {
  const run = box.sb(['click', pick(await read('/swap'), 'Save').n]);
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
  const run = box.sb(['click', n]);
  const w = await asked();
  assert.equal(await evaluate(w, 'document.images.length'), 1); // only the screenshot
  await answer(w, 'Do not allow');
  assertRefused(await run, /did not allow/);
});

test('when the caller is gone the window closes and nothing is clicked', async () => {
  const { n } = pick(await read(), 'Publish');
  const run = box.sb(['click', n], { timeout: 4000 });
  run.catch(() => {});
  await asked();
  await assert.rejects(run, /did not finish/);
  await noWindow();
  await box.ok(['read']);
  assert.deepEqual(clicks(), []);
});
