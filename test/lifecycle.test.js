// Daemon and Chrome processes, files on disk, crashes, and the one-tab-per-site rule.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { assertError, assertStale, browsers, handler, pick, procs, sandbox, serve, tcpListeners, waitFor } from './helpers';

process.umask(0); // the modes below must not depend on a friendly umask

const pages = {
  '/plain': '<title>Plain</title><p>plain page</p>',
  '/set-cookie': (req, res) => {
    res.setHeader('set-cookie', 'keep=me-123; Max-Age=86400; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Cookie set</title>');
  },
  '/who': '<title>Who</title>',
  '/leave': `<title>Leave</title><button onclick="log({ev:'armed'})">Arm</button>
    <script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; })</script>`,
};

// Stand-in for the three social sites. The tab id lives in sessionStorage, so it is per tab.
const sitePage = `<body><button onclick="log({ev:'site-click', host: location.host})">Site button</button><script>
  sessionStorage.tab ||= Math.random().toString(36).slice(2);
  document.title = location.host + ' tab-' + sessionStorage.tab;
</script>`;

let web, sites, box, siteLog, siteHits;
const mode = (f) => fs.statSync(f).mode & 0o777;
const sock = () => path.join(box.home, 'nodgate.sock');
const onlyBrowser = () => {
  const b = browsers(box);
  assert.equal(b.length, 1, `expected one Chrome, found ${b.length}`);
  return b[0];
};
// The daemon is whoever launched Chrome; make sure it is ours before any signal is sent.
const daemonPid = () => {
  const { ppid } = onlyBrowser();
  assert.ok(procs(box.root).some((p) => p.pid === ppid), 'Chrome is not a child of our daemon');
  return ppid;
};
const gone = (pid) => waitFor(`pid ${pid} to exit`, () => !procs(box.root).some((p) => p.pid === pid));

before(async () => {
  web = await serve(pages);
  const ports = {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodgate-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=fixture',
      '-keyout', `${dir}/key`, '-out', `${dir}/cert`], { stdio: 'ignore', timeout: 20_000 });
    siteLog = [];
    siteHits = [];
    const all = { '/': sitePage, '/tiktokstudio': sitePage };
    sites = https.createServer({ key: fs.readFileSync(`${dir}/key`), cert: fs.readFileSync(`${dir}/cert`) }, handler(all, siteLog, siteHits, []));
    await new Promise((r) => sites.listen(0, '127.0.0.1', r));
    for (const h of ['studio.youtube.com', 'www.tiktok.com', 'www.instagram.com']) ports[h] = sites.address().port;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // no openssl: the site test is skipped
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  box = sandbox(ports);
});
after(async () => {
  await box?.cleanup();
  web?.close();
  sites?.closeAllConnections();
  sites?.close();
});

test('start returns once the daemon answers, with private files', async () => {
  await box.ok(['start']);
  const r = await box.ok(['status']);
  assert.match(r.out, /^running\b/);
  if (process.platform === 'win32') return assert.ok(fs.existsSync(path.join(box.home, 'nodgate.key'))); // Windows has no modes
  assert.equal(mode(box.home), 0o700);
  assert.ok(fs.statSync(sock()).isSocket());
  assert.equal(mode(sock()), 0o600);
  assert.equal(mode(path.join(box.home, 'daemon.log')), 0o600);
});

test('Chrome runs on a pipe, with no TCP debugging port and no disguise', () => {
  const chrome = onlyBrowser();
  assert.match(chrome.cmd, /--remote-debugging-pipe/);
  assert.match(chrome.cmd, /--headless=new/);
  assert.doesNotMatch(chrome.cmd, /--remote-debugging-(port|address)|--user-agent|--disable-blink-features/);
  if (process.platform === 'linux') { // the listeners come from /proc
    assert.ok(tcpListeners(process.pid) > 0, 'control: the check must see our own fixture server');
    assert.equal(tcpListeners(chrome.pid), 0);
    assert.equal(tcpListeners(daemonPid()), 0);
  }
  assert.equal(fs.existsSync(path.join(box.profile, 'DevToolsActivePort')), false);
});

test('a second start, or a login, is refused while running and does no harm', async () => {
  const { pid } = onlyBrowser();
  assertError(await box.nodgate(['start']));
  assertError(await box.nodgate(['login']));
  assert.equal(onlyBrowser().pid, pid);
  assert.match((await box.ok(['open', `${web.url}/plain`])).out, /Plain/);
});

test('garbage or a silent client on the socket does not stop the daemon', { skip: process.platform === 'win32' && 'the pipe name comes from the key; platform.test.js covers the pipe' }, async () => {
  const silent = net.connect(sock()).on('error', () => {});
  const noisy = net.connect(sock()).on('error', () => {});
  await new Promise((r) => noisy.once('connect', r));
  await new Promise((r) => noisy.write('not json\n{}\nnull\n[]\n{"cmd":', r));
  noisy.destroy();
  try {
    await box.ok(['status']);
    await box.ok(['read']);
  } finally {
    silent.destroy();
  }
});

test('each site has the right URL and keeps one tab, without reloading, with its own element numbers', async (t) => {
  if (!sites) return t.skip('openssl not found');
  const open = async (site, url) => {
    const { out } = await box.ok(['open', site]);
    assert.ok(out.includes(url), `${site} should open ${url}, got: ${out}`);
    const tab = /tab-(\w+)/.exec(out);
    assert.ok(tab, `no title in: ${out}`);
    return tab[1];
  };
  const yt = await open('youtube', 'https://studio.youtube.com');
  const { n } = pick((await box.ok(['read'])).out, 'Site button');
  await open('tiktok', 'https://www.tiktok.com/tiktokstudio');
  assertStale(await box.nodgate(['click', n]), n); // that number belongs to the YouTube tab
  await open('instagram', 'https://www.instagram.com');
  assert.equal(await open('youtube', 'https://studio.youtube.com'), yt, 'youtube tab was not reused');
  assert.equal(siteHits.filter((h) => h.host === 'studio.youtube.com' && h.path === '/').length, 1, 'youtube was reloaded');
  fs.writeFileSync(path.join(box.home, 'allowed.json'), JSON.stringify(['https://studio.youtube.com button "Site button"']));
  await box.ok(['click', n]); // same page, so the number from its last read still holds
  await waitFor('click on the current tab', () => siteLog.length);
  assert.deepEqual(siteLog, [{ ev: 'site-click', host: 'studio.youtube.com' }]);
});

test('a persistent cookie survives stop and start; stop leaves nothing behind', async () => {
  await box.ok(['open', `${web.url}/set-cookie`]);
  await box.ok(['stop']);
  await waitFor('all processes to exit', () => procs(box.root).length === 0);
  assert.equal(fs.existsSync(sock()), false);
  assert.equal((await box.nodgate(['status'])).code, 1);
  await box.ok(['start']);
  await box.ok(['open', `${web.url}/who`]);
  assert.match(web.hits.findLast((h) => h.path === '/who').cookie, /keep=me-123/);
});

test('SIGKILL of the daemon does not block an immediate start', async () => {
  const daemon = daemonPid();
  const chrome = onlyBrowser().pid;
  process.kill(daemon, 'SIGKILL');
  await gone(daemon);
  const s = await box.nodgate(['status']);
  assert.equal(s.code, 1);
  assert.match(s.out, /^not running\b/);
  await box.ok(['start']);
  assert.match((await box.ok(['open', `${web.url}/plain`])).out, /Plain/);
  assert.notEqual(onlyBrowser().pid, chrome);
});

test('when Chrome is closed, the daemon exits and removes the socket', async () => {
  const daemon = daemonPid();
  process.kill(onlyBrowser().pid, 'SIGTERM');
  await gone(daemon);
  assert.equal(fs.existsSync(sock()), false);
  assert.equal((await box.nodgate(['status'])).code, 1);
});

test('start and login are refused while another Chrome has the profile', { skip: process.platform === 'win32' && 'reads the SingletonLock symlink' }, async () => {
  await waitFor('old Chrome to exit', () => procs(box.root).length === 0);
  const other = spawn(box.chrome, [`--user-data-dir=${box.profile}`, '--headless=new', '--no-first-run', 'about:blank'],
    { env: box.env, stdio: 'ignore' });
  const closed = new Promise((r) => other.on('exit', r));
  try {
    // lstat: the lock is a dangling symlink to host-pid
    await waitFor('profile lock', () => {
      try { return fs.readlinkSync(path.join(box.profile, 'SingletonLock')).endsWith(`-${other.pid}`); } catch { return false; }
    });
    assertError(await box.nodgate(['start']));
    assertError(await box.nodgate(['login']));
    assert.equal(other.exitCode, null, 'the other Chrome must be left alone');
  } finally {
    other.kill('SIGTERM');
    await closed;
  }
});

test('two starts at the same time give one daemon and one Chrome', async () => {
  // the main process: on Windows Chrome's helpers may outlive a killed browser for a while
  await waitFor('old Chrome to exit', () => browsers(box).length === 0);
  const rs = await Promise.all([box.nodgate(['start']), box.nodgate(['start'])]);
  assert.ok(rs.some((r) => r.code === 0), JSON.stringify(rs));
  await box.ok(['status']);
  onlyBrowser();
  assert.match((await box.ok(['open', `${web.url}/plain`])).out, /Plain/);
});

test('stop is not held up by a page that asks before leaving', async () => {
  await box.ok(['open', `${web.url}/leave`]);
  const { n } = pick((await box.ok(['read'])).out, 'Arm');
  await box.ok(['click', n]); // Chrome only asks after a real click on the page
  await web.logged('page armed', (l) => l.ev === 'armed');
  await box.ok(['stop']);
  await waitFor('all processes to exit', () => procs(box.root).length === 0);
});

test('stop says so when Chrome had to be killed', { skip: process.platform === 'win32' && 'needs SIGSTOP' }, async () => {
  await box.ok(['start']);
  process.kill(onlyBrowser().pid, 'SIGSTOP'); // frozen: it cannot close cleanly
  const r = await box.nodgate(['stop']);
  assert.match(r.out + r.err, /kill/i);
  await waitFor('all processes to exit', () => procs(box.root).length === 0);
  assert.equal((await box.nodgate(['status'])).code, 1);
});

test('the normal Chrome profile location was never created', () => {
  for (const d of ['google-chrome', 'chromium']) {
    assert.equal(fs.existsSync(path.join(box.fakeHome, '.config', d, 'Default')), false);
  }
});
