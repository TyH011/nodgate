const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page that asks a person about one click. It leaves the answer in window.answer. */
export function approvalPage(host, label, canRemember, screenshot) {
  const shown = escape(label.replace(/\p{Cf}/gu, '')); // no invisible or text-direction tricks
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Allow this click?</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 820px; margin: 24px auto; padding: 0 16px; }
  h1 { font-size: 22px; margin: 0; overflow-wrap: anywhere; }
  button { font: inherit; padding: 10px 18px; margin: 0 8px 8px 0; cursor: pointer; }
  img { width: 100%; border: 1px solid; box-sizing: border-box; }
</style>
<p>Your agent wants to click this on <b>${escape(host)}</b>:</p>
<h1>${shown}</h1>
<p><button onclick="answer='no'">Do not allow</button>
<button onclick="answer='once'">Allow once</button>
${canRemember ? '<button onclick="answer=\'always\'">Always allow on this site</button>' : ''}</p>
${canRemember ? '<p>Do not choose "Always" for a button that publishes, sends or deletes.</p>' : ''}
<img alt="The page as it is now" src="data:image/jpeg;base64,${screenshot}">
</html>`;
}
