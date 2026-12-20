// nodgate watch, with the real yt-dlp and ffmpeg on a local video.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { assertError, sandbox, serve } from './helpers';

const box = sandbox();
after(() => box.cleanup());
const missing = ['yt-dlp', 'ffmpeg', 'ffprobe'].find((t) => spawnSync(t, ['-version']).error);

test('watch saves the video and sheets of its frames', { skip: missing && `${missing} not found` }, async () => {
  const file = path.join(box.work, 'clip.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=360x640:d=12', '-pix_fmt', 'yuv420p', file]);
  const web = await serve({ '/clip.mp4': (req, res) => {
    res.setHeader('content-type', 'video/mp4');
    res.end(fs.readFileSync(file));
  } });
  try {
    const { out } = await box.ok(['watch', `${web.url}/clip.mp4`]);
    assert.match(out, /length: 12 s/);
    const video = /^video: (.+)$/m.exec(out)[1];
    assert.ok(fs.statSync(video).size > 0);
    const sheets = fs.readdirSync(path.dirname(video)).filter((f) => /^frames-\d+\.jpg$/.test(f));
    assert.equal(sheets.length, 2); // 12 frames, 10 on a sheet
    assertError(await box.nodgate(['watch', `${web.url}/nothing.mp4`]), /yt-dlp failed/);
  } finally { web.close(); }
});

test('watch refuses anything but http(s), and says which tool is missing', async () => {
  assertError(await box.nodgate(['watch', 'file:///etc/passwd']), /not an http/);
  assertError(await box.nodgate(['watch', 'http://127.0.0.1:9/'], { env: { PATH: box.work } }), /yt-dlp not found/);
});
