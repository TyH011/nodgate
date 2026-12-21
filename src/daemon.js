import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { approvalPage } from './approval.js';
import { Cdp } from './cdp.js';
import { KEYS, SITES, chromeArgs, checkProfile, claimProfile, clean, findChrome, paths, ownFile, pipeName, proof, sameProof, until } from './common.js';
import { install } from './page.js';

const LOAD_MS = 30000;
const APPROVAL_MS = 300000;
const p = paths();
const tabs = new Map(); // targetId -> { id, session, frame, loading, ctx, url, known, lines, last }
const siteTabs = {}; // site -> targetId
const dialogs = []; // answered since the last report
let current; // targetId
let caller; // socket of the command that is running
let entry; // its line for the log
let leaving; // session that may leave a page despite a beforeunload dialog
let chrome, chromeExit, cdp, stopping;
const key = process.platform === 'win32' && randomBytes(32).toString('hex'); // see pipeName

const hostOf = (url) => URL.parse(url)?.host;
const OWN_SITES = Object.values(SITES).map(hostOf);
const squash = (s) => s.replace(/\s+/g, ' ').trim();

function onEvent(method, params, session) {
  if (method === 'Target.attachedToTarget') {
    const id = params.targetInfo.targetId;
    tabs.set(id, { id, session: params.sessionId, frame: id, loading: false, ctx: null, url: '', known: false, lines: [], last: 0 });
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
      dialogs.push(`dialog ${leave ? 'accepted, left the page' : params.type === 'beforeunload' ? 'dismissed, stayed on the page' : 'dismissed'} (${params.type})${tab.id === current ? '' : ` in another tab, ${hostOf(tab.url) || 'about:blank'}`}: ${squash(params.message.slice(0, 500))}`);
    }
    cdp.send('Page.handleJavaScriptDialog', { accept: leave }, session).catch(() => {});
  } else if (method === 'Inspector.targetCrashed') {
    tab.crashed = true;
    tab.loading = false;
    tab.ctx = null;
    cdp.failSession(tab.session, new Error('the page crashed'));
  } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
    tab.crashed = false;
    tab.failed = !!params.frame.unreachableUrl;
    tab.frame = params.frame.id;
    tab.url = params.frame.url;
    tab.ctx = null; // element numbers die with the document
    tab.lines = [];
  } else if (method === 'Page.frameStartedLoading' && params.frameId === tab.frame) tab.loading = true;
  else if (method === 'Page.frameStoppedLoading' && params.frameId === tab.frame) tab.loading = false;
}

function currentTab() {
  const tab = tabs.get(current);
  if (!tab) throw new Error('no page is open, run: nodgate open <site or url>');
  if (tab.crashed) throw new Error('the page crashed, run: nodgate open <site or url>');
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

/** Runs nodgate.<call>(from) in the page; retries when a navigation interrupts it. */
async function inPage(tab, call, from = 0, loadMs = LOAD_MS) {
  for (let tries = 3; ;) {
    await loaded(tab, loadMs);
    try {
      if (!tab.ctx) {
        const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: tab.frame, worldName: 'nodgate' }, tab.session);
        tab.ctx = executionContextId;
        await evaluate(tab, `void (globalThis.nodgate || (${install})())`); // Chrome may hand back the same world
      }
      return await evaluate(tab, `nodgate.${call}(${from})`);
    } catch (e) {
      if (!contextLost(e) || !--tries) throw e;
      tab.ctx = null;
    }
  }
}

/** Runs nodgate.<call>(...args) on a numbered element, never in a newer document than the one that was read. */
async function onElement(tab, call, [n, ...rest], returnByValue) {
  const stale = new Error(`element ${n} is stale, run: nodgate read`);
  if (!tab.ctx) throw stale;
  try {
    return await evaluate(tab, `nodgate.${call}(${[Number(n), ...rest].map((v) => JSON.stringify(v))})`, returnByValue);
  } catch (e) {
    throw e.message === 'stale' || contextLost(e) ? stale : e;
  }
}

/** Runs nodgate.<call> after an action that may have left the page; null if the page is gone. */
async function afterwards(tab, call) {
  if (!tab.ctx) return null;
  try {
    return await evaluate(tab, `nodgate.${call}`);
  } catch (e) {
    if (contextLost(e)) return null;
    throw e;
  }
}

/** Lifts the page's event guard; null if the page is gone. */
const release = (tab) => afterwards(tab, 'release()');

/** Waits for the page to load, once: a page that never finishes must not delay every later command. */
async function loaded(tab, ms = LOAD_MS) {
  const done = await until(() => !tab.loading, ms);
  if (ms) tab.loading = false;
  return done;
}

/** The action reached the page before something failed, so repeating it could post twice. */
const mayHaveWorked = (n, e) => new Error(`element ${n}: this may already have worked, run: nodgate read before trying again (${e.message})`);

/** If the action started a navigation, wait for it. */
async function settle(tab) {
  if (await until(() => tab.loading, 150)) await loaded(tab);
}

/** A key with a text (Enter) sends it only if the page left the key alone and field n still has the focus; returns what afterKey() said. */
async function press(tab, { text, ...key }, n) {
  const send = (type, more) => cdp.send('Input.dispatchKeyEvent', { type, ...key, ...more }, tab.session);
  await send('rawKeyDown');
  const state = text && await afterwards(tab, `afterKey(${Number(n)})`);
  if (state === null || state === 'lost') return state; // not even the keyup may reach the next page or another field
  if (state === 'type') await send('char', { text });
  await send('keyUp', { commands: [] });
  return state;
}

/** Runs each step while the guarded field n has the focus; returns what the guard saw. */
async function inField(tab, n, steps) {
  let guard;
  try {
    for (const step of steps) {
      await onElement(tab, 'typing', [n]);
      await step();
    }
  } finally {
    guard = await release(tab);
  }
  return guard;
}

/** After nodgate set field n: returns `done` only if the page let it keep the value. */
async function kept(tab, n, value, done) {
  await settle(tab);
  const now = await afterwards(tab, `held(${Number(n)})`);
  if (now === null) return `${done}\nwarning: the page has changed since, run: nodgate read to check the value`;
  if (now !== value) throw new Error(`element ${n} did not keep the value, the page changed it: the field now holds ${JSON.stringify(now)}`);
  return done;
}

/** Refuses a point where a frame of another site would get the click. The page script cannot see into closed shadow roots, Chrome can. */
async function noFrameAt(tab, n, x, y) {
  const { cssVisualViewport: v } = await cdp.send('Page.getLayoutMetrics', {}, tab.session);
  const { backendNodeId, frameId } = await cdp.send('DOM.getNodeForLocation', { x: Math.floor(x + v.pageX), y: Math.floor(y + v.pageY) }, tab.session);
  const { node } = await cdp.send('DOM.describeNode', { backendNodeId }, tab.session);
  // a frame of the same site runs in the same process, so Chrome names the node inside it, not the frame
  const { frameTree } = await cdp.send('Page.getFrameTree', {}, tab.session);
  const originOf = (t) => (t.frame.id === frameId ? t.frame.securityOrigin : (t.childFrames || []).map(originOf).find(Boolean));
  if (!/^(I?FRAME|OBJECT|EMBED)$/i.test(node.nodeName) && originOf(frameTree) === frameTree.frame.securityOrigin) return;
  await release(tab);
  throw new Error(`element ${n} was not clicked, a frame of another site covers it`);
}

function allowedBefore() {
  if (!existsSync(p.allowed)) return [];
  try {
    const list = JSON.parse(readFileSync(p.allowed, 'utf8'));
    if (Array.isArray(list)) return list;
  } catch {}
  throw new Error(`the list of allowed buttons is damaged, the user must fix or delete it: ${p.allowed}`);
}

/** Asks the person about an action, in a window that no nodgate command can reach. Throws `undone` and the reason unless they allow it. */
async function approve(tab, n, verb, label, undone) {
  const { hostname, origin } = URL.parse(tab.url) || {};
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)) return;
  const key = `${origin} ${label}`;
  // no name, or only the start of one, could be another button next time; a file can have other content
  const canRemember = entry.command !== 'upload' && !/ ""$|\(cut\)"/.test(label);
  const allowed = allowedBefore();
  if (allowed.includes(key)) {
    entry.approval = 'remembered';
    return;
  }

  const box = await onElement(tab, 'mark', [n]); // scrolls it into the screenshot
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, tab.session);
  // without this the page loses the focus to the window, and a list of suggestions would close
  const keepFocus = (enabled) => cdp.send('Emulation.setFocusEmulationEnabled', { enabled }, tab.session);
  await keepFocus(true);
  const ask = await newTab({ newWindow: true, width: 900, height: 900 });
  const end = Date.now() + APPROVAL_MS;
  let answer;
  try {
    await cdp.send('Page.setDocumentContent',
      { frameId: ask.frame, html: approvalPage(origin, verb, label, canRemember, data, box) }, ask.session);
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
    await front(tab).then(() => keepFocus(false)).catch(() => {}); // the tab may be gone; the next step says so
  }
  entry.approval = (!caller.destroyed && answer) || 'no answer';
  if (caller.destroyed) throw new Error('the caller gave up');
  if (!answer) throw new Error(`${undone}, nobody answered the approval window in ${APPROVAL_MS / 60000} minutes`);
  if (answer === 'no') throw new Error(`${undone}, the user did not allow it; do not try again unless they ask`);
  if (answer === 'always') {
    writeFileSync(`${p.allowed}.new`, JSON.stringify([...allowed, key], null, 2));
    renameSync(`${p.allowed}.new`, p.allowed); // never half-written
  }
}

// The bar keeps page text from passing for one of our element lines.
const linesOf = ({ elements, notes, text }) => [...elements, ...notes, ...text.map((line) => `| ${line}`)];

/** A URL for the log, without the parts that can hold tokens or passwords. */
function bare(url) {
  const u = URL.parse(url);
  if (!u) return url.replace(/[?#].*/s, '').replace(/\/\/.*@/s, '//');
  for (const part of ['username', 'password', 'search', 'hash']) u[part] = '';
  return u.href;
}

const commands = {
  async open(target) {
    const site = Object.hasOwn(SITES, target);
    const url = site ? SITES[target] : target;
    entry.target = bare(url);
    entry.host = URL.parse(url)?.hostname;
    if (!/^https?:$/.test(URL.parse(url)?.protocol)) {
      throw new Error(`not a site (${Object.keys(SITES).join(', ')}) or an http(s) URL: ${target}`);
    }
    const tab = (site ? tabs.get(siteTabs[target]) : tabs.get(current)) || await newTab();
    if (site) siteTabs[target] = tab.id;
    const { targetInfo } = await cdp.send('Target.getTargetInfo', { targetId: tab.id });
    // Coming back from another tab keeps the page as it was: a reload would kill an upload in progress.
    const switchOnly = site && !tab.crashed && !tab.failed && !tab.url.startsWith('chrome-error:') && tab.id !== current && hostOf(targetInfo.url) === hostOf(url);
    current = tab.id;
    await front(tab);
    if (!switchOnly) {
      tab.ctx = null;
      tab.lines = [];
      leaving = tab.session;
      const { errorText } = await cdp.send('Page.navigate', { url }, tab.session).catch((e) => {
        cdp.send('Page.stopLoading', {}, tab.session).catch(() => {}); // or the next command waits for it too
        throw e;
      }).finally(() => { leaving = null; });
      if (errorText) throw new Error(`cannot open ${url}: ${errorText}`);
      for (const s in siteTabs) if (siteTabs[s] === tab.id && hostOf(SITES[s]) !== hostOf(url)) delete siteTabs[s];
    }
    const done = await loaded(tab);
    const { title, url: at } = await inPage(tab, switchOnly ? 'info' : 'opened');
    // Chrome may report no error and keep its error page, and its event does not always say the page failed
    if (at.startsWith('chrome-error:')) throw new Error(`cannot open ${url}: Chrome shows its error page`);
    return [`title: ${title}`, `url: ${at}`, ...(done ? [] : [`(still loading after ${LOAD_MS / 1000} s)`])].join('\n');
  },

  async read(...flags) {
    const tab = currentTab();
    const page = await inPage(tab, 'read');
    const { title, url, links } = page;
    const before = new Map(); // line of the last read -> how many times it was there
    for (const line of tab.lines) before.set(line, (before.get(line) || 0) + 1);
    const isNew = (line) => {
      const left = before.get(line) || 0;
      before.set(line, left - 1);
      return left <= 0;
    };
    const all = linesOf(page);
    tab.lines = all;
    tab.last = page.last;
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
    await onElement(tab, 'point', [n]); // fails before anyone is asked
    const ask = await onElement(tab, 'approval', [n]);
    if (ask) await approve(tab, n, 'click', ask, `element ${n} was not clicked`);
    const { x, y, label } = await onElement(tab, 'point', [n]);
    const mouse = (type, rest) => cdp.send('Input.dispatchMouseEvent', { type, x, y, ...rest }, tab.session);
    await mouse('mouseMoved');
    await onElement(tab, 'aim', [n, x, y]); // hovering may have moved something under the mouse
    await noFrameAt(tab, n, x, y);
    let guard;
    try {
      try {
        await mouse('mousePressed', { button: 'left', clickCount: 1 });
        await mouse('mouseReleased', { button: 'left', clickCount: 1 });
      } finally {
        guard = await release(tab);
      }
    } catch (e) {
      throw mayHaveWorked(n, e);
    }
    if (guard && (!guard.seen.length || /down$/.test(guard.bad))) throw new Error(`element ${n} was not clicked, something covered it at the last moment and may have got the click; look at the page before trying again`);
    if (guard?.bad) throw new Error(`element ${n} got the mouse press but not the full click, the page moved or covered it; the press may already have worked, run: nodgate read before trying again`);
    await settle(tab);
    return `clicked [${n}] ${label}`;
  },

  async type(n, text, add) {
    const tab = currentTab();
    await front(tab);
    const date = await onElement(tab, 'typeDate', [n, text, !!add]);
    if (date) {
      const done = await kept(tab, n, date.value, `typed into [${n}] ${date.label}`);
      entry.text = text;
      return done;
    }
    const { label } = await onElement(tab, 'focus', [n]);
    let before = '';
    const prepare = add ? [
      async () => { before = await onElement(tab, 'valueAt', [n]); },
      () => onElement(tab, 'toEnd', [n]),
    ] : [
      () => press(tab, { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }),
      () => press(tab, { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }),
    ];
    const guard = await inField(tab, n, [
      ...prepare,
      () => text && cdp.send('Input.insertText', { text }, tab.session),
      () => {}, // for the check before it
    ]);
    if (guard?.bad) throw new Error(`element ${n} lost the focus or became a password field, typing stopped`);
    const value = await onElement(tab, 'valueAt', [n]);
    if (value === null) throw new Error(`element ${n} became a password field while typing`);
    entry.text = text; // not earlier: only now is it sure that this is no password field
    const done = `typed into [${n}] ${label}`;
    return squash(value) === squash(before + text) ? done : `${done}\nwarning: the field now holds ${JSON.stringify(value.length > 6000 ? `${value.slice(0, 6000)} (cut)` : value)}`;
  },

  async press(n, key) {
    entry.text = key;
    const tab = currentTab();
    await front(tab);
    const ask = `press ${key} in ${await onElement(tab, 'fieldLabel', [n])}`; // fails before anyone is asked
    if (key === 'Enter') await approve(tab, n, 'do', ask, `Enter was not pressed in element ${n}`);
    const { label, had } = await onElement(tab, 'focus', [n]);
    let state;
    let sent = false;
    const guard = await inField(tab, n, [
      ...(had ? [] : [() => onElement(tab, 'toEnd', [n])]),
      async () => { sent = true; state = await press(tab, KEYS[key], n); },
    ]).catch((e) => { throw sent ? mayHaveWorked(n, e) : e; });
    if (guard && !guard.seen.includes(key)) throw new Error(`${key} was not pressed, element ${n} lost the focus or became a password field`);
    // a page may take the focus away once it has handled the key, so a lost keyup is fine
    if (state === 'lost' || (guard?.bad && guard.bad !== 'keyup')) {
      throw new Error(`element ${n} got ${key} but then lost the focus or became a password field; the key may already have worked, run: nodgate read before trying again`);
    }
    await settle(tab);
    return `pressed ${key} in [${n}] ${label}`;
  },

  async choose(n, option) {
    const tab = currentTab();
    await front(tab);
    const text = squash(option);
    entry.text = text;
    const { label, value } = await onElement(tab, 'option', [n, text]);
    await approve(tab, n, 'do', `choose ${JSON.stringify(text)} in ${label}`, `nothing was chosen in element ${n}`);
    await onElement(tab, 'choose', [n, text, value]).catch((e) => { throw /^(Chrome did not answer|the page crashed)/.test(e.message) ? mayHaveWorked(n, e) : e; });
    return kept(tab, n, text, `chose ${JSON.stringify(text)} in [${n}] ${label}`);
  },

  async scroll(n) {
    const label = await onElement(currentTab(), 'reveal', [n]);
    return `scrolled to [${n}] ${label}`;
  },

  async wait(text, seconds = 30) {
    const tab = currentTab();
    const end = Date.now() + seconds * 1000;
    const enough = Promise.race([sleep(seconds * 1000), new Promise((done) => { caller.once('close', done); })]);
    for (;;) {
      // Numbers go on from the last ones shown, so after a navigation an old number is stale, not another element.
      const page = await Promise.race([enough, inPage(tab, 'read', tab.last, 0).catch((e) => { if (!contextLost(e)) throw e; })]);
      if (caller.destroyed) throw new Error('the caller gave up');
      if (page) {
        tab.last = page.last;
        const found = linesOf(page).filter((line) => clean(line).includes(text));
        if (found.length) return [`title: ${page.title}`, `url: ${page.url}`, ...found].join('\n');
      }
      if (Date.now() >= end) throw new Error(`${JSON.stringify(text)} did not appear in ${seconds} s`);
      await sleep(Math.min(300, end - Date.now()));
    }
  },

  async upload(n, file) {
    entry.text = file;
    const tab = currentTab();
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) throw new Error(`no such file: ${file}`);
    if (!stat.isFile()) throw new Error(`not a regular file: ${file}`);
    accessSync(file, constants.R_OK);
    // Mac and Windows file names usually ignore case, so another spelling must not get past this
    const real = realpathSync(file);
    if (ownFile(file, p.home)) {
      throw new Error('nodgate does not give away its own files, they hold your logins');
    }
    await onElement(tab, 'fileInput', [n], false); // fails before anyone is asked
    if (!OWN_SITES.includes(hostOf(tab.url))) {
      await approve(tab, n, 'do', `give the file ${real} to ${entry.target}`, `element ${n} did not get the file`);
    }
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
    try {
      writeFileSync(path, Buffer.from(data, 'base64'), { flag: 'wx' });
    } catch (e) {
      throw e.code === 'EEXIST' ? new Error(`the file already exists: ${path}`) : e;
    }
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
  return [...dialogs.splice(0), ...opened.map((t) => `new tab opened, nodgate stays on the current one: ${t.url.slice(0, 4000) || 'about:blank'}`)];
}

/** Adds the running action to the log; returns a warning if that fails. */
function record(result) {
  const text = entry.command === 'type' && entry.text?.length > 200 ? `${entry.text.slice(0, 200)} (cut)` : entry.text;
  let fd;
  try {
    fd = openSync(p.actions, 'a+', 0o600);
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    const halfWritten = size && last[0] !== 10; // a crash or a full disk
    writeFileSync(fd, `${halfWritten ? '\n' : ''}${JSON.stringify({ ...entry, text, result })}\n`);
    return [];
  } catch (e) {
    return [`warning: this action is not in the log: ${e.message}`];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function run(cmd, args) {
  const tab = tabs.get(current);
  const logged = /^(open|click|type|press|choose|upload)$/.test(cmd);
  // the commands fill in text and approval; naming them here keeps the order
  entry = { when: new Date().toISOString(), host: URL.parse(tab?.url)?.hostname, command: cmd, target: `element ${args[0]}`, text: undefined, approval: undefined };
  if (logged && cmd !== 'open' && tab) {
    entry.target = await onElement(tab, 'labelAt', [args[0]]).catch(() => entry.target); // the command itself reports what is wrong
  }
  try {
    const out = await commands[cmd](...args);
    const warning = logged ? record('ok') : [];
    // shot prints only its path; the news waits for the next command
    return { out: cmd === 'shot' ? out : [out, ...await news(), ...warning].join('\n') };
  } catch (e) {
    const warning = logged ? record(cmd === 'open' ? e.message.replaceAll(args[0], () => entry.target) : e.message) : [];
    return { error: [e.message, ...await news(), ...warning].join('; ') };
  }
}

let queue = Promise.resolve(); // one command at a time

function serve(socket) {
  socket.on('error', () => {});
  const reply = (r, done) => socket.write(`${JSON.stringify(r)}\n`, done);
  const lines = createInterface({ input: socket }).on('error', () => {});
  let nonce;
  // Windows: each side shows it holds the key before any command goes over the pipe
  if (key) {
    lines.once('line', (line) => {
      try { ({ nonce } = JSON.parse(line)); } catch {}
      if (typeof nonce !== 'string' || nonce.length !== 64) return socket.destroy();
      reply({ proof: proof(key, 'daemon', nonce) });
      lines.once('line', command);
    });
  } else lines.once('line', command);
  async function command(line) {
    let cmd, args, auth;
    try { ({ cmd, args = [], auth } = JSON.parse(line)); } catch { return reply({ error: 'bad request' }); }
    if (key && !sameProof(auth, proof(key, 'client', nonce))) return socket.destroy();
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
  }
}

async function main() {
  process.umask(0o077);
  await claimProfile(p);
  chrome = spawn(findChrome(), chromeArgs(p.profile, '--remote-debugging-pipe', 'about:blank'),
    // without a UTF-8 locale Chrome silently attaches nothing when a file name has an accent
    { env: { LC_CTYPE: 'C.UTF-8', ...process.env }, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] });
  chromeExit = new Promise((done) => { chrome.once('exit', done).once('error', done); });
  cdp = new Cdp(chrome.stdio[3], chrome.stdio[4]);
  cdp.on('event', onEvent);
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => stop().then(() => process.exit()));

  await Promise.race([
    cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] })
      .catch((e) => { throw e.message === 'Chrome closed' ? new Error(`Chrome closed right after it started, see ${p.log}`) : e; }),
    chromeExit.then((why) => { throw new Error(`Chrome did not start (${why?.message || `exit code ${why}`}), see ${p.log}`); }),
  ]);
  if (!await until(() => tabs.size, 10000)) throw new Error('Chrome opened no tab');
  current = tabs.keys().next().value;
  for (const t of tabs.values()) t.known = true;
  checkProfile(p.profile);

  rmSync(p.sock, { force: true }); // we hold the profile, so any socket here is stale
  await once(net.createServer(serve).listen(key ? pipeName(key) : p.sock), 'listening');
  if (key) writeFileSync(p.sock, key, { mode: 0o600 });
  else chmodSync(p.sock, 0o600);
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
