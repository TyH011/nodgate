#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEYS, SITES, chromeArgs, checkProfile, claimProfile, clean, desktopEntry, findChrome, needDisplay, paths, pipeName, proof, sameProof } from '../src/common.js';

const USAGE = `usage:
  nodgate login               sign in by hand, then close the window
  nodgate start | stop | status
  nodgate open <site or url>  sites: ${Object.keys(SITES).join(', ')}
  nodgate read [--new] [--buttons] [--links]
                              numbered elements and page text; only what changed since
                              the last read; without the page text; with the address
                              of each link
  nodgate click <n>
  nodgate type [--add] <n> <text>
                              replaces what is in the field; --add puts the text after it
  nodgate scroll <n>          brings element n into view; clicks and types nothing
  nodgate press <n> <key>     keys: ${Object.keys(KEYS).join(', ')}
  nodgate choose <n> <option> picks an option of a dropdown by its text
  nodgate upload <n> <file>
  nodgate wait <text> [seconds]
                              waits until the page shows the text; 30 s, or up to 600
  nodgate shot [path]
  nodgate log [count]         the last actions; 20, or as many as you say
  nodgate watch <url>         download a video and make sheets of its frames`;

// command -> [fewest, most] arguments
const ARGS = { login: [0, 0], start: [0, 0], stop: [0, 0], status: [0, 0], open: [1, 1], read: [0, 3],
  click: [1, 1], scroll: [1, 1], type: [2, 2], press: [2, 2], choose: [2, 2], upload: [2, 2],
  wait: [1, 2], shot: [0, 1], log: [0, 1], watch: [1, 1] };

function fail(message, code = 1) {
  console.error(`nodgate: ${clean(message.replace(/\s*\n\s*/g, ' '))}`);
  process.exitCode = code;
}

class NotRunning extends Error {}

/** Sends one command to the daemon and returns its output. */
function request(cmd, args, ms) {
  return new Promise((ok, no) => {
    const notRunning = new NotRunning('not running, run: nodgate start');
    const { sock } = paths();
    // Windows: a named pipe, and only a daemon that knows the key gets the command (see README, Risks)
    let key, nonce, waiting = false;
    if (process.platform === 'win32') {
      try { key = readFileSync(sock, 'utf8'); } catch (e) { return no(e.code === 'ENOENT' ? notRunning : e); }
      nonce = randomBytes(32).toString('hex');
      waiting = true;
    }
    const socket = net.connect(key ? pipeName(key) : sock);
    let data = '';
    const send = () => socket.write(`${JSON.stringify({ cmd, args, ...key && { auth: proof(key, 'client', nonce) } })
      // the daemon's line reader would split here
      .replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)}\n`);
    socket.setEncoding('utf8');
    socket.setTimeout(ms, () => socket.destroy(new Error(`no answer in ${ms / 1000} s`)));
    socket.on('error', (e) => no(/ENOENT|ECONNREFUSED/.test(e.code) ? notRunning : e));
    socket.on('connect', () => (key ? socket.write(`${JSON.stringify({ nonce })}\n`) : send()));
    socket.on('data', (d) => {
      data += d;
      if (waiting && data.endsWith('\n')) {
        let answer;
        try { answer = JSON.parse(data).proof; } catch {}
        if (!sameProof(answer, proof(key, 'daemon', nonce))) return socket.destroy(new Error(`the pipe of nodgate is held by another program; if nodgate is not running, delete ${sock}`));
        waiting = false;
        data = '';
        return send();
      }
      // "stop" ends when the daemon is gone, so the profile is free again
      if (cmd !== 'stop' && data.endsWith('\n')) socket.end();
    });
    socket.on('close', () => {
      if (!data.endsWith('\n')) return no(new Error('Chrome or the daemon closed before answering'));
      const { out, error } = JSON.parse(data);
      if (error) no(new Error(error)); else ok(out);
    });
  });
}

async function login() {
  needDisplay();
  desktopEntry();
  const p = paths();
  await claimProfile(p);
  console.log('Sign in to each site, then close the Chrome window.');
  const chrome = spawn(findChrome(), chromeArgs(p.profile, ...Object.values(SITES)), { stdio: 'ignore' });
  const why = await new Promise((ok, no) => { chrome.on('error', no).on('exit', (code, signal) => ok(signal || code)); });
  if (why) throw new Error(`Chrome stopped unexpectedly (${why}), your logins may not be saved`);
  checkProfile(p.profile);
  return 'Chrome closed. Next: nodgate start';
}

async function start() {
  needDisplay();
  if (process.env.NODGATE_HEADLESS !== '1') desktopEntry();
  const { log } = paths();
  const fd = openSync(log, 'a', 0o600);
  const daemon = spawn(process.execPath, [fileURLToPath(new URL('../src/daemon.js', import.meta.url))],
    { detached: true, windowsHide: true, stdio: ['ignore', fd, fd, 'ipc'] });
  const { error } = await new Promise((ok) => {
    daemon.once('message', ok);
    daemon.once('exit', () => ok({ error: `the daemon stopped, see ${log}` }));
    setTimeout(() => { daemon.kill('SIGKILL'); ok({ error: `the daemon did not start in 60 s, see ${log}` }); }, 60000);
  });
  if (error) throw new Error(error);
  return 'started';
}

const TOOL_MS = 300000;

/** Runs a program and returns its output; its error text goes into the error. */
function tool(name, args, cwd) {
  return new Promise((ok, no) => {
    // cwd: on Windows a program is looked up in the current folder before PATH; dir holds only our own files
    const child = spawn(name, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: TOOL_MS, killSignal: 'SIGINT' });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => no(e.code === 'ENOENT' ? new Error(`${name} not found, install it first`) : e));
    child.on('close', (code, signal) => (child.killed
      ? no(new Error(`${name} took longer than ${TOOL_MS / 60000} minutes, check your internet connection`)) : code !== 0 ? no(new Error(`${name} failed: ${signal || ''}${err.trim().split('\n').slice(-3).join(' ')}`)) : ok(out)));
  });
}

async function watch(url) {
  if (!/^https?:$/.test(URL.parse(url)?.protocol)) throw new Error(`not an http(s) URL: ${url}`);
  const dir = join(paths().watched, new Date().toISOString().replaceAll(':', '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const video = join(dir, 'video.mp4');
  // --ignore-config: the user's own settings could read cookies from their normal browser
  await tool('yt-dlp', ['--ignore-config', '--no-playlist', '--socket-timeout', '15', '--max-filesize', '2G', '-f', 'bv*[height<=1920]+ba/b',
    '--merge-output-format', 'mp4', '--remux-video', 'mp4', '-o', join(dir, 'video.%(ext)s'), '--', url], dir);
  const seconds = Number(await tool('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video], dir));
  const every = Math.max(1, Math.ceil(seconds / 300)); // at most 300 frames
  await tool('ffmpeg', ['-v', 'error', '-i', video, '-vf', `fps=1/${every},scale=320:-2,tile=5x2`, '-frames:v', '30', join(dir, 'frames-%02d.jpg')], dir);
  return `video: ${video}\nlength: ${Math.round(seconds)} s\nframes: ${join(dir, 'frames-*.jpg')} (one every ${every} s, left to right, top to bottom)`;
}

/** The last actions, one line each. */
function log(count = 20) {
  const file = paths().actions;
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const actions = lines.flatMap((line) => {
    try {
      const { when, host, command, target, text, approval, result } = JSON.parse(line);
      return [[when.replace(/\.\d+Z$/, 'Z'), host, command, target, text !== undefined && JSON.stringify(text),
        approval && `(approval: ${approval})`, `-> ${result}`].filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ')];
    } catch { return []; }
  });
  const damaged = lines.length - actions.length;
  return [...actions.slice(-count), ...(damaged ? [`(damaged lines skipped: ${damaged})`] : [])].join('\n') || 'nothing logged yet';
}

async function main([cmd, ...args]) {
  if (/^(help|--help|-h)$/.test(cmd)) return console.log(USAGE);
  if (!cmd) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!Object.hasOwn(ARGS, cmd)) return fail(`unknown command ${cmd}, run: nodgate help`, 2);
  const add = cmd === 'type' && args[0] === '--add';
  if (add) args.shift();
  const [least, most] = ARGS[cmd];
  if (args.length < least || args.length > most) return fail(`wrong number of arguments for ${cmd}, run: nodgate help`, 2);
  if (/^(click|scroll|type|press|choose|upload)$/.test(cmd) && !/^[1-9]\d{0,8}$/.test(args[0])) return fail(`not an element number: ${args[0]}`, 2);
  if (cmd === 'read' && !args.every((a) => /^--(new|buttons|links)$/.test(a))) return fail('read takes only --new, --buttons and --links', 2);
  if (cmd === 'press' && !Object.hasOwn(KEYS, args[1])) return fail(`not a key nodgate can press (${Object.keys(KEYS).join(', ')}): ${args[1]}`, 2);
  if (cmd === 'wait' && !args[0]) return fail('wait needs a text to look for', 2);
  if (cmd === 'wait' && args.length > 1 && !(/^[1-9]\d{0,2}$/.test(args[1]) && args[1] <= 600)) return fail(`not a number of seconds from 1 to 600: ${args[1]}`, 2);
  if (cmd === 'log' && args.length && !/^[1-9]\d{0,8}$/.test(args[0])) return fail(`not a number of actions: ${args[0]}`, 2);
  if (add) args.push('--add');
  // relative paths mean the caller's directory, not the daemon's
  if (cmd === 'upload') args[1] = resolve(args[1]);
  if (cmd === 'shot' && args.length) args[0] = resolve(args[0]);

  try {
    const out = cmd === 'login' ? await login()
      : cmd === 'start' ? await start()
        : cmd === 'watch' ? await watch(args[0])
          : cmd === 'log' ? log(args[0])
            // these may wait 5 minutes for approval
            : await request(cmd, args, cmd === 'status' ? 5000 : /^(click|press|choose)$/.test(cmd) ? 480000 : cmd === 'wait' ? Math.max(180000, (args[1] || 30) * 1000 + 30000) : 180000);
    console.log(clean(out));
  } catch (e) {
    if (!(e instanceof NotRunning) || !/^(status|stop)$/.test(cmd)) return fail(e.message);
    console.log('not running');
    if (cmd === 'status') process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
process.stdout.write('', () => process.exit()); // the daemon's IPC channel and the profile lock keep us alive otherwise
