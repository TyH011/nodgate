import { readFileSync } from 'node:fs';
import { clean } from './common.js';

const ICON = readFileSync(new URL('../assets/icon.svg', import.meta.url), 'utf8');

const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page that asks a person about one action. box is [left, top, width, height] as fractions of the screenshot, or null. It leaves the answer in window.answer. */
export function approvalPage(host, verb, label, canRemember, screenshot, box) {
  const [left, top, width, height] = (box || []).map((n) => `${n * 100}%`);
  const shown = escape(clean(label).replace(/\p{Cf}/gu, '')); // no invisible or text-direction tricks
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Allow this click? - Nodgate</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(ICON)}">
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 820px; margin: 24px auto; padding: 0 16px; overflow-wrap: anywhere; }
  h1 { font-size: 22px; margin: 0; }
  button { font: inherit; padding: 10px 18px; margin: 0 8px 8px 0; cursor: pointer; }
  #page { position: relative; overflow: hidden; border: 1px solid; }
  img { display: block; width: 100%; }
  #box { position: absolute; outline: 4px solid #f00; outline-offset: 2px; box-shadow: 0 0 0 9999px #0006; }
</style>
<p>Your agent wants to ${verb} this on <b>${escape(host)}</b>:</p>
<h1>${shown}</h1>
<p><button onclick="answer='no'">Do not allow</button>
<button onclick="answer='once'">Allow once</button>
${canRemember ? '<button onclick="answer=\'always\'">Always allow on this site</button>' : ''}</p>
${canRemember ? '<p>Do not choose "Always" for anything that publishes, sends or deletes.</p>' : ''}
<div id="page"><img alt="The page as it is now, with the place marked" src="data:image/jpeg;base64,${screenshot}">
${box ? `<div id="box" style="left:${left};top:${top};width:${width};height:${height}"></div>` : ''}</div>
</html>`;
}
