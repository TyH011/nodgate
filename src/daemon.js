import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { approvalPage } from './approval.js';
import { Cdp } from './cdp.js';
import { SITES, chromeArgs, claimProfile, findChrome, paths, until } from './common.js';
import { install } from './page.js';

const LOAD_MS = 30000;
const APPROVAL_MS = 300000;
const p = paths();
const tabs = new Map(); // targetId -> { id, session, frame, loading, ctx, url, known }
const siteTabs = {}; // site -> targetId
const dialogs = []; // answered since the last report
let current; // targetId
let caller; // socket of the command that is running
let leaving; // session that may leave a page despite a beforeunload dialog
let chrome, chromeExit, cdp, stopping;

const hostOf = (url) => URL.parse(url)?.host;
const squash = (s) => s.replace(/\s+/g, ' ').trim();

function onEvent(method, params, session) {
  if (method === 'Target.attachedToTarget') {
    const id = params.targetInfo.targetId;
    tabs.set(id, { id, session: params.sessionId, frame: id, loading: false, ctx: null, url: '', known: false, lines: [] });
    // new tabs are held until Page events are on, so an instant alert() cannot slip past
    for (const m of ['Page.enable', 'Runtime.runIfWaitingForDebugger']) cdp.send(m, {}, params.sessionId).catch(() => {});
    return;
  }
  const tab = [...tabs.values()].find((t) => t.session === (session ?? params.sessionId));
  if (!tab) return;
  if (method === 'Target.detachedFromTarget') tabs.delete(tab.id);
  else if (method === 'Page.javascriptDialogOpening') {
    const leave = params.type === 'beforeunload' && (stopping || leaving === session);
    if (dialogs.length < 10) {
      dialogs.push(`dialog ${leave ? 'accepted, left the page' : params.type === 'beforeunload' ? 'dismissed, stayed on the page' : 'dismissed'} (${params.type}): ${squash(params.message.slice(0, 500))}`);
    }
    cdp.send('Page.handleJavaScriptDialog', { accept: leave }, session).catch(() => {});
  } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
    tab.frame = params.frame.id;
    tab.url = params.frame.url;
    tab.ctx = null; // element numbers die with the document
    tab.lines = [];
  } else if (method === 'Page.frameStartedLoading' && params.frameId === tab.frame) tab.loading = true;
  else if (method === 'Page.frameStoppedLoading' && params.frameId === tab.frame) tab.loading = false;
}

function currentTab() {
  const tab = tabs.get(current);
  if (!tab) throw new Error('no page is open, run: sb open <site or url>');
  return tab;
}

async function newTab(options) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...options });
  if (!await until(() => tabs.has(targetId), 5000)) throw new Error('Chrome did not open a tab');
  const tab = tabs.get(targetId);
  tab.known = true;
  return tab;
}

const front = (tab) => cdp.send('Page.bringToFront', {}, tab.session);

async function evaluate(tab, expression, returnByValue = true) {
  const r = await cdp.send('Runtime.evaluate',
    { expression, contextId: tab.ctx, returnByValue, awaitPromise: true }, tab.session);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception.description.split('\n')[0].replace(/^Error: /, ''));
  return returnByValue ? r.result.value : r.result.objectId;
}

const contextLost = (e) => /^(Cannot find context with specified id|Execution context was destroyed|Inspected target navigated or closed|No frame for given id found)/.test(e.message);

/** Runs sb.<call>() in the page; retries when a navigation interrupts it. */
async function inPage(tab, call) {
  for (let tries = 3; ;) {
    await until(() => !tab.loading, LOAD_MS);
    try {
      if (!tab.ctx) {
        const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: tab.frame, worldName: 'sb' }, tab.session);
        tab.ctx = executionContextId;
        await evaluate(tab, `void (globalThis.sb || (${install})())`); // Chrome may hand back the same world
      }
      return await evaluate(tab, `sb.${call}()`);
    } catch (e) {
      if (!contextLost(e) || !--tries) throw e;
      tab.ctx = null;
    }
  }
}

/** Runs sb.<call>(...args) on a numbered element, never in a newer document than the one that was read. */
async function onElement(tab, call, [n, ...rest], returnByValue) {
  const stale = new Error(`element ${n} is stale, run: sb read`);
  if (!tab.ctx) throw stale;
  try {
    return await evaluate(tab, `sb.${call}(${[n, ...rest].map(Number)})`, returnByValue);
  } catch (e) {
    throw e.message === 'stale' || contextLost(e) ? stale : e;
  }
}

/** Lifts the page's event guard; null if the page is gone. */
async function release(tab) {
  if (!tab.ctx) return null;
  try {
    return await evaluate(tab, 'sb.release()');
  } catch (e) {
    if (contextLost(e)) return null;
    throw e;
  }
}

/** If the action started a navigation, wait for it. */
async function settle(tab) {
  if (await until(() => tab.loading, 150)) await until(() => !tab.loading, LOAD_MS);
}

async function press(tab, key) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, tab.session);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, commands: [] }, tab.session);
}

/** Asks the person about a click, in a window that no sb command can reach. Throws unless they allow it. */
async function approve(tab, n, box) {
  const label = await onElement(tab, 'approval', [n]);
  const host = URL.parse(tab.url)?.hostname;
  if (!label || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host)) return;
  const key = `${host} ${label}`;
  const allowed = existsSync(p.allowed) ? JSON.parse(readFileSync(p.allowed, 'utf8')) : [];
  if (allowed.includes(key)) return;

  const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, tab.session);
  const ask = await newTab({ newWindow: true, width: 900, height: 900 });
  const end = Date.now() + APPROVAL_MS;
  let answer;
  try {
    await cdp.send('Page.setDocumentContent',
      { frameId: ask.frame, html: approvalPage(host, label, !label.endsWith(' ""'), data, box) }, ask.session);
    await front(ask);
    while (!answer && !caller.destroyed && Date.now() < end) {
      await sleep(200);
      answer = (await cdp.send('Runtime.evaluate', { expression: 'window.answer' }, ask.session)).result.value;
    }
  } catch (e) {
    if (tabs.has(ask.id)) throw e;
    answer = 'no'; // they closed the window
  } finally {
    cdp.send('Target.closeTarget', { targetId: ask.id }).catch(() => {});
  }
  if (caller.destroyed) throw new Error('the caller gave up');
  if (!answer) throw new Error(`element ${n} was not clicked, nobody answered the approval window in ${APPROVAL_MS / 60000} minutes`);
  if (answer === 'no') throw new Error(`element ${n} was not clicked, the user did not allow it; do not try again unless they ask`);
  if (answer === 'always') writeFileSync(p.allowed, JSON.stringify([...allowed, key], null, 2));
  await front(tab);
}

const commands = {
  async open(target) {
    const site = Object.hasOwn(SITES, target);
    const url = site ? SITES[target] : target;
    if (!/^https?:$/.test(URL.parse(url)?.protocol)) {
      throw new Error(`not a site (${Object.keys(SITES).join(', ')}) or an http(s) URL: ${target}`);
    }
    const tab = (site ? tabs.get(siteTabs[target]) : tabs.get(current)) || await newTab();
    if (site) siteTabs[target] = tab.id;
    const { targetInfo } = await cdp.send('Target.getTargetInfo', { targetId: tab.id });
    // Coming back from another tab keeps the page as it was: a reload would kill an upload in progress.
    const switchOnly = site && tab.id !== current && hostOf(targetInfo.url) === hostOf(url);
    current = tab.id;
    await front(tab);
    if (!switchOnly) {
      tab.ctx = null;
      tab.lines = [];
      leaving = tab.session;
      const { errorText } = await cdp.send('Page.navigate', { url }, tab.session).finally(() => { leaving = null; });
      if (errorText) throw new Error(`cannot open ${url}: ${errorText}`);
      for (const s in siteTabs) if (siteTabs[s] === tab.id && hostOf(SITES[s]) !== hostOf(url)) delete siteTabs[s];
    }
    const loaded = await until(() => !tab.loading, LOAD_MS);
    const { title, url: at } = await inPage(tab, switchOnly ? 'info' : 'opened');
    return [`title: ${title}`, `url: ${at}`, ...(loaded ? [] : [`(still loading after ${LOAD_MS / 1000} s)`])].join('\n');
  },

  async read(...flags) {
    const tab = currentTab();
    const { title, url, text, elements, links, notes } = await inPage(tab, 'read');
    const before = new Map(); // line of the last read -> how many times it was there
    for (const line of tab.lines) before.set(line, (before.get(line) || 0) + 1);
    const isNew = (line) => {
      const left = before.get(line) || 0;
      before.set(line, left - 1);
      return left <= 0;
    };
    // The bar keeps page text from passing for one of our element lines.
    const all = [...elements, ...notes, ...text.map((line) => `| ${line}`)];
    tab.lines = all;
    let shown = flags.includes('--new') ? all.filter(isNew) : all;
    if (flags.includes('--buttons')) shown = shown.filter((line) => !line.startsWith('| '));
    if (flags.includes('--links')) shown = shown.map((line) => (Object.hasOwn(links, line) ? `${line} href=${links[line]}` : line));
    if (flags.includes('--new')) {
      const gone = [...before.values()].reduce((sum, n) => sum + Math.max(n, 0), 0);
      shown.push(`(${shown.length ? '' : 'nothing new, '}${gone} lines gone or changed since the last read)`);
    }
    return [`title: ${title}`, `url: ${url}`, ...shown].join('\n');
  },

  async click(n) {
    const tab = currentTab();
    await front(tab);
    const { box } = await onElement(tab, 'point', [n]); // scrolls it into the screenshot, and fails before anyone is asked
    await approve(tab, n, box);
    const { x, y, label } = await onElement(tab, 'point', [n]);
    const mouse = (type, rest) => cdp.send('Input.dispatchMouseEvent', { type, x, y, ...rest }, tab.session);
    await mouse('mouseMoved');
    await onElement(tab, 'aim', [n, x, y]); // hovering may have moved something under the mouse
    let guard;
    try {
      await mouse('mousePressed', { button: 'left', clickCount: 1 });
      await mouse('mouseReleased', { button: 'left', clickCount: 1 });
    } finally {
      guard = await release(tab);
    }
    if (guard && (!guard.seen || /down$/.test(guard.bad))) throw new Error(`element ${n} was not clicked, something covered it at the last moment`);
    if (guard?.bad) throw new Error(`element ${n} got the mouse press but not the full click, the page moved or covered it; the press may already have worked, run: sb read before trying again`);
    await settle(tab);
    return `clicked [${n}] ${label}`;
  },

  async type(n, text) {
    const tab = currentTab();
    await front(tab);
    const label = await onElement(tab, 'focus', [n]);
    const steps = [
      () => press(tab, { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }),
      () => press(tab, { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }),
      () => text && cdp.send('Input.insertText', { text }, tab.session),
    ];
    let guard;
    try {
      for (const step of steps) {
        await onElement(tab, 'typing', [n]);
        await step();
      }
      await onElement(tab, 'typing', [n]);
    } finally {
      guard = await release(tab);
    }
    if (guard?.bad) throw new Error(`element ${n} lost the focus or became a password field, typing stopped`);
    const value = await onElement(tab, 'valueAt', [n]);
    if (value === null) throw new Error(`element ${n} became a password field while typing`);
    const done = `typed into [${n}] ${label}`;
    return squash(value) === squash(text) ? done : `${done}\nwarning: the field now holds ${JSON.stringify(value.length > 6000 ? `${value.slice(0, 6000)} (cut)` : value)}`;
  },

  async upload(n, file) {
    const tab = currentTab();
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) throw new Error(`no such file: ${file}`);
    if (!stat.isFile()) throw new Error(`not a regular file: ${file}`);
    accessSync(file, constants.R_OK);
    const objectId = await onElement(tab, 'fileInput', [n], false);
    await cdp.send('DOM.setFileInputFiles', { objectId, files: [file] }, tab.session);
    await settle(tab);
    return `gave ${file} to [${n}]`;
  },

  async shot(path) {
    const tab = currentTab();
    await front(tab);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, tab.session);
    if (!path) {
      mkdirSync(p.shots, { recursive: true });
      path = join(p.shots, `${new Date().toISOString().replaceAll(':', '-')}.png`);
    }
    writeFileSync(path, Buffer.from(data, 'base64'));
    return path;
  },
};

/** Closes Chrome the normal way, so it saves cookies. */
function stop() {
  return stopping ??= (async () => {
    let killed = false;
    cdp.send('Browser.close').catch(() => {});
    const timer = setTimeout(() => { killed = true; chrome.kill('SIGKILL'); }, 15000);
    await chromeExit;
    clearTimeout(timer);
    rmSync(p.sock, { force: true });
    return killed ? 'stopped, but Chrome had to be killed: recent logins may not be saved' : 'stopped';
  })();
}

/** What happened on its own since the last report: dialogs and new tabs. */
async function news() {
  const opened = [...tabs.values()].filter((t) => !t.known);
  for (const t of opened) {
    t.known = true;
    await until(() => t.url || !tabs.has(t.id), 3000);
  }
  return [...dialogs.splice(0), ...opened.map((t) => `new tab opened, sb stays on the current one: ${t.url.slice(0, 4000) || 'about:blank'}`)];
}

async function run(cmd, args) {
  try {
    const out = await commands[cmd](...args);
    // shot prints only its path; the news waits for the next command
    return { out: cmd === 'shot' ? out : [out, ...await news()].join('\n') };
  } catch (e) {
    return { error: [e.message, ...await news()].join('; ') };
  }
}

let queue = Promise.resolve(); // one command at a time

function serve(socket) {
  socket.on('error', () => {});
  createInterface({ input: socket }).on('error', () => {}).once('line', async (line) => {
    const reply = (r, done) => socket.write(`${JSON.stringify(r)}\n`, done);
    let cmd, args;
    try { ({ cmd, args = [] } = JSON.parse(line)); } catch { return reply({ error: 'bad request' }); }
    if (cmd === 'status') return reply({ out: 'running' });
    if (cmd === 'stop') {
      const out = await stop();
      return reply({ out: [out, ...dialogs].join('\n') }, () => process.exit());
    }
    if (!Object.hasOwn(commands, cmd)) return reply({ error: `unknown command: ${cmd}` });
    queue = queue.then(async () => {
      // the caller gave up while waiting: do not act behind its back
      caller = socket;
      if (!socket.destroyed) reply(await run(cmd, args));
    });
  });
}

async function main() {
  process.umask(0o077);
  await claimProfile(p);
  chrome = spawn(findChrome(), chromeArgs(p.profile, '--remote-debugging-pipe', 'about:blank'),
    { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] });
  chromeExit = new Promise((done) => { chrome.once('exit', done).once('error', done); });
  cdp = new Cdp(chrome.stdio[3], chrome.stdio[4]);
  cdp.on('event', onEvent);
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => stop().then(() => process.exit()));

  await Promise.race([
    cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] }),
    chromeExit.then((why) => { throw new Error(`Chrome did not start (${why?.message || `exit code ${why}`}), see ${p.log}`); }),
  ]);
  if (!await until(() => tabs.size, 10000)) throw new Error('Chrome opened no tab');
  current = tabs.keys().next().value;
  for (const t of tabs.values()) t.known = true;

  rmSync(p.sock, { force: true }); // we hold the profile, so any socket here is stale
  await once(net.createServer(serve).listen(p.sock), 'listening');
  chmodSync(p.sock, 0o600);
  chromeExit.then(() => {
    if (stopping) return;
    rmSync(p.sock, { force: true }); // the user closed Chrome
    process.exit();
  });
}

main().then(() => process.send?.({}), (e) => {
  chrome?.kill();
  process.send?.({ error: e.message }, () => process.exit(1));
});
