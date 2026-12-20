#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES, chromeArgs, claimProfile, findChrome, paths } from '../src/common.js';

const USAGE = `usage:
  sb login               sign in by hand, then close the window
  sb start | stop | status
  sb open <site or url>  sites: ${Object.keys(SITES).join(', ')}
  sb read [--new] [--buttons] [--links]
                         numbered elements and page text; only what changed since
                         the last read; without the page text; with the address
                         of each link
  sb click <n>
  sb type <n> <text>
  sb upload <n> <file>
  sb shot [path]
  sb watch <url>         download a video and make sheets of its frames`;

// command -> [fewest, most] arguments
const ARGS = { login: [0, 0], start: [0, 0], stop: [0, 0], status: [0, 0], open: [1, 1], read: [0, 3],
  click: [1, 1], type: [2, 2], upload: [2, 2], shot: [0, 1], watch: [1, 1] };

// Page text is untrusted: drop control, text-direction and invisible characters before the terminal sees them.
const clean = (s) => s.replace(/\t/g, ' ')
  .replace(/(?!\n)\p{Cc}|[\u061c\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, '')
  // the zero-width joiner stays only inside emoji like the family one
  .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d|\u200d(?!\p{Extended_Pictographic})/gu, '');

function fail(message, code = 1) {
  console.error(`sb: ${clean(message.replace(/\s*\n\s*/g, ' '))}`);
  process.exitCode = code;
}

class NotRunning extends Error {}

/** Sends one command to the daemon and returns its output. */
function request(cmd, args, ms) {
  return new Promise((ok, no) => {
    const socket = net.connect(paths().sock);
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(ms, () => socket.destroy(new Error(`no answer in ${ms / 1000} s`)));
    socket.on('error', (e) => no(/ENOENT|ECONNREFUSED/.test(e.code) ? new NotRunning('not running, run: sb start') : e));
    socket.on('connect', () => socket.write(`${JSON.stringify({ cmd, args })}\n`));
    socket.on('data', (d) => {
      data += d;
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
  const p = paths();
  await claimProfile(p);
  console.log('Sign in to each site, then close the Chrome window.');
  const chrome = spawn(findChrome(), chromeArgs(p.profile, ...Object.values(SITES)), { stdio: 'ignore' });
  const code = await new Promise((ok, no) => { chrome.on('error', no).on('exit', ok); });
  if (code) throw new Error(`Chrome exited with code ${code}`);
  return 'Chrome closed. Next: sb start';
}

async function start() {
  const { log } = paths();
  const fd = openSync(log, 'a', 0o600);
  const daemon = spawn(process.execPath, [fileURLToPath(new URL('../src/daemon.js', import.meta.url))],
    { detached: true, stdio: ['ignore', fd, fd, 'ipc'] });
  const { error } = await new Promise((ok) => {
    daemon.once('message', ok);
    daemon.once('exit', () => ok({ error: `the daemon stopped, see ${log}` }));
    setTimeout(() => { daemon.kill('SIGKILL'); ok({ error: `the daemon did not start in 60 s, see ${log}` }); }, 60000);
  });
  if (error) throw new Error(error);
  return 'started';
}

/** Runs a program and returns its output; its error text goes into the error. */
function tool(name, args) {
  return new Promise((ok, no) => {
    const child = spawn(name, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => no(e.code === 'ENOENT' ? new Error(`${name} not found, install it first`) : e));
    child.on('close', (code) => (code ? no(new Error(`${name} failed: ${err.trim().split('\n').slice(-3).join(' ')}`)) : ok(out)));
  });
}

async function watch(url) {
  if (!/^https?:$/.test(URL.parse(url)?.protocol)) throw new Error(`not an http(s) URL: ${url}`);
  const dir = join(paths().watched, new Date().toISOString().replaceAll(':', '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const video = join(dir, 'video.mp4');
  // --ignore-config: the user's own settings could read cookies from their normal browser
  await tool('yt-dlp', ['--ignore-config', '--no-playlist', '--socket-timeout', '30', '-f', 'bv*[height<=1920]+ba/b',
    '--merge-output-format', 'mp4', '--remux-video', 'mp4', '-o', join(dir, 'video.%(ext)s'), '--', url]);
  const seconds = Number(await tool('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video]));
  const every = Math.max(1, Math.ceil(seconds / 300)); // at most 300 frames
  await tool('ffmpeg', ['-v', 'error', '-i', video, '-vf', `fps=1/${every},scale=320:-2,tile=5x2`, join(dir, 'frames-%02d.jpg')]);
  return `video: ${video}\nlength: ${Math.round(seconds)} s\nframes: ${join(dir, 'frames-*.jpg')} (one every ${every} s, left to right, top to bottom)`;
}

async function main([cmd, ...args]) {
  if (/^(help|--help|-h)$/.test(cmd)) return console.log(USAGE);
  if (!cmd) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!Object.hasOwn(ARGS, cmd)) return fail(`unknown command ${cmd}, run: sb help`, 2);
  const [least, most] = ARGS[cmd];
  if (args.length < least || args.length > most) return fail(`wrong number of arguments for ${cmd}, run: sb help`, 2);
  if (/^(click|type|upload)$/.test(cmd) && !/^[1-9]\d{0,8}$/.test(args[0])) return fail(`not an element number: ${args[0]}`, 2);
  if (cmd === 'read' && !args.every((a) => /^--(new|buttons|links)$/.test(a))) return fail('read takes only --new, --buttons and --links', 2);
  // relative paths mean the caller's directory, not the daemon's
  if (cmd === 'upload') args[1] = resolve(args[1]);
  if (cmd === 'shot' && args.length) args[0] = resolve(args[0]);

  try {
    const out = cmd === 'login' ? await login()
      : cmd === 'start' ? await start()
        : cmd === 'watch' ? await watch(args[0])
          // a click may wait 5 minutes for approval
          : await request(cmd, args, cmd === 'status' ? 5000 : cmd === 'click' ? 480000 : 180000);
    console.log(clean(out));
  } catch (e) {
    if (!(e instanceof NotRunning) || !/^(status|stop)$/.test(cmd)) return fail(e.message);
    console.log('not running');
    if (cmd === 'status') process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
process.stdout.write('', () => process.exit()); // the daemon's IPC channel and the profile lock keep us alive otherwise
