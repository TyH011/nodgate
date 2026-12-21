/**
 * Runs inside the page, in an isolated world the page's own scripts cannot reach.
 * It is sent as source text, so it must not use anything from outside the function.
 */
export function install() {
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'combobox', 'listbox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem']);
  const INPUT_ROLES = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
    file: 'file', submit: 'button', button: 'button', reset: 'button', image: 'button', color: 'button' };
  const TAG_ROLES = { A: 'link', BUTTON: 'button', SUMMARY: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', LABEL: 'label' };
  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'tel', 'url', 'number']);
  const DATES = { date: 'YYYY-MM-DD', time: 'HH:MM', 'datetime-local': 'YYYY-MM-DDTHH:MM', month: 'YYYY-MM', week: 'YYYY-Www, for example 2026-W05' };
  const NO_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'svg', 'VIDEO', 'AUDIO', 'CANVAS', 'OBJECT']);
  // characters per read, sized for an AI reader
  const MAX_TEXT = 50000;
  const MAX_ELEMENTS = 50000;
  const MAX_VALUE = 6000;
  let refs = new Map(); // number -> { el, id }
  let lastNumber = 0; // never reused, so an old number cannot point at another element
  const passwords = new WeakSet(); // a "show password" button turns type=password into text

  // <input name="childNodes"> hides form.childNodes, so read these from the prototype.
  const raw = (proto, key) => {
    const { get, value } = Object.getOwnPropertyDescriptor(proto, key);
    return (node) => (get || value).call(node);
  };
  const nodeType = raw(Node.prototype, 'nodeType');
  const childNodes = raw(Node.prototype, 'childNodes');
  const parentNode = raw(Node.prototype, 'parentNode');
  const tagName = raw(Element.prototype, 'tagName');
  const shadowRoot = raw(Element.prototype, 'shadowRoot');
  const assignedSlot = raw(Element.prototype, 'assignedSlot');
  const hasRendering = raw(Element.prototype, 'checkVisibility');
  const docTitle = raw(Document.prototype, 'title');
  const docElement = raw(Document.prototype, 'documentElement');

  const cut = (s, max) => (s.length > max ? `${s.slice(0, max)} (cut)` : s);
  const quote = (s) => JSON.stringify(cut(s, MAX_VALUE));
  const oneLine = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const attr = (el, name) => oneLine(el.getAttribute(name));
  const isFile = (el) => el.tagName === 'INPUT' && el.type === 'file';
  function isPassword(el) {
    if (el.tagName === 'INPUT' && (el.type === 'password' || /password/.test(el.autocomplete))) passwords.add(el);
    return passwords.has(el);
  }
  const isEditor = (el) => el.isContentEditable && !el.parentElement?.isContentEditable;
  const isTextField = (el) => el.tagName === 'TEXTAREA' || isEditor(el) || (el.tagName === 'INPUT' && TEXT_INPUTS.has(el.type));
  const isPushButton = (el) => el.tagName === 'INPUT' && INPUT_ROLES[el.type] === 'button';
  const hasBox = (el) => [...el.getClientRects()].some((r) => r.width && r.height);
  const visible = (el) => hasBox(el) && getComputedStyle(el).visibility === 'visible';

  /** Children as rendered: shadow tree first, slots filled. */
  function kids(el) {
    const slotted = tagName(el) === 'SLOT' ? el.assignedNodes() : [];
    return slotted.length ? slotted : childNodes(shadowRoot(el) || el);
  }

  /** The parent as rendered: the slot, the parent, or the host of a shadow root. */
  const up = (node) => (nodeType(node) === 1 && assignedSlot(node)) || parentNode(node) || (nodeType(node) === 11 ? node.host : null);

  function flatText(node) {
    if (nodeType(node) === 3) return node.data;
    if (nodeType(node) !== 1 || /^(script|style)$/i.test(node.tagName)) return '';
    if (node.tagName === 'IMG') return ` ${node.alt} `;
    return [...kids(node)].map(flatText).join('');
  }

  // what is inside belongs to another site: never click into it
  const isFrame = (el) => /^(I?FRAME|OBJECT|EMBED)$/i.test(tagName(el));

  function interactive(el) {
    if (isFrame(el)) return false;
    if (tagName(el) === 'FORM') return false;
    if (el.tagName === 'INPUT') return el.type !== 'hidden';
    // a label matters only when it stands in for a control that is hidden
    if (el.tagName === 'LABEL') return !!el.control && !isFile(el.control) && !visible(el.control);
    return el.matches('a[href], button, select, textarea, summary, [onclick], [tabindex="0"]')
      || ROLES.has(attr(el, 'role')) || isEditor(el);
  }

  function roleOf(el) {
    if (isFile(el)) return 'file';
    const role = attr(el, 'role');
    if (ROLES.has(role)) return role;
    if (el.tagName === 'INPUT') return INPUT_ROLES[el.type] || 'textbox';
    return TAG_ROLES[el.tagName] || (isEditor(el) ? 'textbox' : 'clickable');
  }

  function nameOf(el) {
    const root = el.getRootNode();
    const labelledBy = attr(el, 'aria-labelledby').split(' ').map((id) => id && root.getElementById(id)?.textContent).join(' ');
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || isEditor(el);
    return cut(oneLine(labelledBy) || attr(el, 'aria-label')
      // el.labels searches the whole document, too slow to ask for every button
      || oneLine([...((field && el.labels) || [])].map((l) => l.innerText || l.textContent).join(' '))
      || (isPushButton(el) && oneLine(el.value || el.alt || el.type))
      || (!field && ((!el.querySelector('slot') && oneLine(el.innerText)) || oneLine(flatText(el))))
      || attr(el, 'placeholder') || attr(el, 'aria-placeholder') || attr(el, 'data-placeholder')
      || attr(el, 'title') || attr(el, 'name') || attr(el, 'id'), 120);
  }

  const labelOf = (el) => `${roleOf(el)} ${quote(nameOf(el))}`;

  // A reused DOM node ("Next" turned into "Publish", or a link to another page) counts as a different element.
  const identity = (el, label = labelOf(el)) => JSON.stringify([label, el.getAttribute('href'), el.ownerDocument.URL, location.href]);

  function valueOf(el) {
    if (el.tagName === 'SELECT') return [...el.selectedOptions].map((o) => oneLine(o.label)).join(', ');
    return isEditor(el) ? el.innerText.replace(/\n$/, '') : el.value;
  }

  function stateOf(el) {
    const s = [];
    if (isPassword(el)) s.push('password', el.value ? 'filled' : 'empty');
    else if (isFile(el)) {
      if (el.files.length) s.push(`value=${quote([...el.files].map((f) => f.name).join(', '))}`);
      if (el.accept) s.push(`accept=${quote(el.accept)}`);
      if (el.multiple) s.push('multiple');
    } else if (/^(checkbox|radio)$/.test(el.type)) s.push(el.checked ? 'checked' : 'unchecked');
    else if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? !isPushButton(el) : isEditor(el)) s.push(`value=${quote(valueOf(el))}`);
    for (const a of ['checked', 'selected', 'expanded', 'pressed']) {
      const v = attr(el, `aria-${a}`);
      if (v) s.push(v === 'true' ? a : v === 'false' ? `not ${a}` : `${a}=${quote(v)}`);
    }
    if (el.matches(':disabled') || attr(el, 'aria-disabled') === 'true') s.push('disabled');
    return s.join(' ');
  }

  /** New numbers start above `from`. */
  function read(from = 0) {
    lastNumber = Math.max(lastNumber, from);
    const before = new Map([...refs].map(([n, { el, id }]) => [el, { n, id }]));
    refs = new Map();
    const elements = [];
    const links = {}; // element line -> address
    const notes = [];
    const text = [];
    let textRoom = MAX_TEXT;
    let elementRoom = MAX_ELEMENTS;
    let cutElements = 0;
    let broken = 0;

    function addText(data) {
      if (textRoom < 0) return;
      const s = data.replace(/\s+/g, ' ');
      text.push(s === ' ' ? s : cut(s, textRoom));
      if (s !== ' ') textRoom -= s.length; // below zero once something was cut
    }

    function addElement(el) {
      if (elementRoom <= 0) { cutElements++; return; }
      const label = labelOf(el);
      const id = identity(el, label);
      const old = before.get(el);
      const n = old?.id === id ? old.n : ++lastNumber; // an unchanged element keeps its number
      const line = `[${n}] ${label} ${stateOf(el)}`.trim();
      refs.set(n, { el, id });
      elements.push(line);
      if (el.tagName === 'A' && el.href) links[line] = quote(oneLine(el.href));
      elementRoom -= line.length;
    }

    function walk(el, hidden, faded) {
      try { visit(el, hidden, faded); } catch { broken++; }
    }

    function visit(el, hidden, faded) {
      const tag = tagName(el);
      const css = getComputedStyle(el);
      // display:contents has no box, so checkVisibility() would wrongly call it hidden
      hidden ||= css.display === 'none' || (css.display !== 'contents' && !hasRendering(el));
      faded ||= css.opacity === '0';
      if (tag === 'INPUT') isPassword(el); // remember it even while it is hidden
      try {
        if (isFile(el) || (!hidden && interactive(el) && visible(el))) addElement(el);
      } catch { broken++; }
      const around = hidden || /^(inline|contents)$/.test(css.display) ? '' : /^inline|^table-cell/.test(css.display) ? ' ' : '\n';
      text.push(tag === 'BR' ? '\n' : around);
      if (/^I?FRAME$/.test(tag)) {
        const root = el.contentDocument && docElement(el.contentDocument); // null when cross-origin
        if (root) walk(root, hidden, faded);
        else if (!hidden && visible(el)) notes.push(`(cross-origin frame not shown: ${cut(oneLine(el.src), 300)})`);
      } else {
        // text directly in a closed <details> has no element of its own to check
        const mute = hidden || faded || (tag === 'DETAILS' && !el.open) || NO_TEXT.has(tag) || css.visibility !== 'visible';
        for (const child of kids(el)) {
          const type = nodeType(child);
          if (type === 1) walk(child, hidden, faded);
          else if (type === 3 && !mute) addText(child.data);
        }
        // light children that no slot shows can still hold a file input
        if (shadowRoot(el)) for (const child of childNodes(el)) if (nodeType(child) === 1 && !assignedSlot(child)) walk(child, true, faded);
      }
      text.push(around);
    }

    walk(docElement(document), false, false);
    if (cutElements) notes.push(`(cut) ${cutElements} more elements`);
    if (broken) notes.push(`(${broken} elements could not be read)`);
    return { ...info(), last: lastNumber, elements, links, notes, text: text.join('').split('\n').map(oneLine).filter(Boolean) };
  }

  const info = () => ({ title: cut(oneLine(docTitle(document)), 500), url: cut(location.href, 4000) });

  /** The element the last read numbered n, only if it still is what that read showed. */
  function get(n) {
    const ref = refs.get(n);
    if (!ref?.el.isConnected || !ref.el.ownerDocument.defaultView || identity(ref.el) !== ref.id) throw new Error('stale');
    return ref.el;
  }

  /** The frames around an element, innermost first. */
  function framesOf(el) {
    const frames = [];
    for (let f = el; (f = f.ownerDocument.defaultView.frameElement);) frames.push(f);
    return frames;
  }

  /** True if the node or anything around it is scaled, rotated or skewed; moving is fine. */
  function distorted(node) {
    for (; node; node = up(node)) {
      if (nodeType(node) !== 1) continue;
      const css = getComputedStyle(node);
      const m = new DOMMatrix(css.transform);
      if (!m.is2D || m.a !== 1 || m.b || m.c || m.d !== 1 || css.scale !== 'none' || css.rotate !== 'none'
        || css.zoom !== '1' || css.offsetPath !== 'none') return true;
    }
    return false;
  }

  function frameOffset(frame) {
    const r = frame.getBoundingClientRect();
    const css = getComputedStyle(frame);
    return [r.left + frame.clientLeft + parseFloat(css.paddingLeft), r.top + frame.clientTop + parseFloat(css.paddingTop)];
  }

  /** Where the window that el is in starts on the top page. */
  function offsetOf(el) {
    const offsets = framesOf(el).map(frameOffset);
    return [0, 1].map((i) => offsets.reduce((sum, offset) => sum + offset[i], 0));
  }

  /** Innermost element at a point of the top page, through shadow roots and same-origin frames. */
  function elementAt(x, y) {
    for (let root = document; ;) {
      const el = root.elementFromPoint(x, y);
      const inner = el?.shadowRoot?.elementFromPoint(x, y);
      if (inner && inner !== el) root = el.shadowRoot;
      else if (el?.tagName === 'IFRAME' && el.contentDocument) {
        const [dx, dy] = frameOffset(el);
        x -= dx;
        y -= dy;
        root = el.contentDocument;
      } else return el;
    }
  }

  /** What a click landing on `hit` would activate: el itself, or the thing in its way. */
  function activated(hit, el) {
    if (nodeType(hit) === 1 && isFrame(hit)) return hit;
    for (let p = hit; p; p = up(p)) {
      if (p === el) return el;
      if (nodeType(p) !== 1) continue;
      if ((tagName(p) === 'LABEL' && p.control === el) || (el.tagName === 'LABEL' && p === el.control)) return el;
      if (interactive(p)) return p;
    }
    return hit;
  }

  let release = () => null;
  let lastKey; // the last keydown the guard let through

  /** Blocks these events wherever allowed(event) is false, until nodgate.release() reports { seen, bad }. */
  function guard(el, types, allowed) {
    release();
    const targets = new Set([el.ownerDocument.defaultView]);
    (function add(w) {
      try { void w.document; } catch { return; } // cross-origin
      targets.add(w);
      for (let i = 0; i < w.length; i++) add(w[i]);
    })(window);
    const seen = new Set(); // event types and keys that reached el
    let bad = null;
    let input; // the last beforeinput let through
    const check = (e) => {
      if (!e.isTrusted) return;
      if (!bad && allowed(e)) {
        seen.add(e.type);
        if (e.key) seen.add(e.key);
        if (e.type === 'beforeinput') input = e;
        if (e.type === 'keydown') lastKey = e;
        return;
      }
      bad ||= e.type;
      e.preventDefault();
      e.stopImmediatePropagation();
      // The page saw el pressed and may be dragging: tell el, and only el, that the button is up.
      if (e.type.endsWith('up') && seen.has(e.type.replace('up', 'down'))) {
        (el.isConnected ? el : el.ownerDocument).dispatchEvent(new e.constructor(e.type, e));
      }
    };
    // If the page's own beforeinput handler moves the focus, the edit would land in the other field.
    const onBlur = (e) => {
      if (!input?.eventPhase || e.composedPath()[0] !== el) return;
      bad ||= 'blur';
      input.preventDefault();
    };
    const listeners = [];
    const listen = (target, type, fn) => {
      target.addEventListener(type, fn, { capture: true, passive: false });
      listeners.push([target, type, fn]);
    };
    for (const w of targets) {
      for (const t of types) listen(w, t, check);
      listen(w, 'blur', onBlur);
    }
    listen(el, 'blur', onBlur); // inside one shadow tree, blur does not reach the window
    // the back/forward cache would bring the page back with the guard still on
    for (const w of [window, el.ownerDocument.defaultView]) listen(w, 'pagehide', () => release());
    // the daemon releases it; the timer is for a page that hung in between
    const timer = setTimeout(() => release(), 60000);
    release = () => {
      clearTimeout(timer);
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn, { capture: true });
      release = () => null;
      return { seen: [...seen], bad };
    };
  }

  /** Scrolls el into view and waits for animations to settle, so that it is where we measure it. */
  async function show(el) {
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const where = () => { const r = el.getBoundingClientRect(); return `${r.x},${r.y},${r.width},${r.height}`; };
    for (let i = 0, before; i < 40 && before !== where(); i++) {
      before = where();
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Scrolls element n into view, for a page part that only comes into the window with it (a pop-up tied to a field). */
  async function reveal(n) {
    await show(get(n));
    return labelOf(get(n));
  }

  async function point(n) {
    let el = get(n);
    if (isFile(el)) throw new Error(`element ${n} is a file input, use: nodgate upload ${n} <file>`);
    if (el.tagName === 'SELECT') throw new Error(`element ${n} is a dropdown (<select>), use: nodgate choose ${n} <option>`);
    if (el.matches(':disabled')) throw new Error(`element ${n} is disabled`);
    if (framesOf(el).some(distorted)) throw new Error(`element ${n} is in a scaled or transformed frame, nodgate cannot click it safely`);
    await show(el);
    el = get(n);
    if (!visible(el)) throw new Error('stale');
    const [dx, dy] = offsetOf(el);
    let blocker;
    for (const r of el.getClientRects()) {
      for (const [fx, fy] of [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.1], [0.5, 0.9]]) {
        const x = dx + r.left + r.width * fx;
        const y = dy + r.top + r.height * fy;
        const hit = elementAt(x, y);
        const target = hit && activated(hit, el);
        if (target === el) return { x, y, label: labelOf(el) };
        blocker ||= target;
      }
    }
    throw new Error(`element ${n} cannot be clicked, ${blocker ? `it is covered by ${labelOf(blocker)}` : 'it is outside the window'}`);
  }

  /** Where element n is, as [left, top, width, height] in fractions of the window, for the approval screenshot; null for a hidden file input. */
  async function mark(n) {
    if (isFile(get(n)) && !visible(get(n))) return null;
    if (framesOf(get(n)).some(distorted)) throw new Error(`element ${n} is in a scaled or transformed frame, nodgate cannot show it for approval`);
    await show(get(n));
    const el = get(n);
    if (!visible(el)) throw new Error('stale');
    const [dx, dy] = offsetOf(el);
    const r = el.getBoundingClientRect();
    return [(dx + r.left) / innerWidth, (dy + r.top) / innerHeight, r.width / innerWidth, r.height / innerHeight];
  }

  /** The label a person must approve before a click; null for text fields. */
  function approval(n) {
    const el = get(n);
    const field = isTextField(el) && !el.readOnly && /^(textbox|searchbox|combobox|spinbutton)$/.test(roleOf(el));
    return field ? null : labelOf(el);
  }

  /** After the mouse has moved to x,y: checks that el is still there, and guards the press. */
  function aim(n, x, y) {
    const el = get(n);
    if (framesOf(el).some(distorted)) throw new Error(`element ${n} is in a scaled or transformed frame, nodgate cannot click it safely`);
    const hit = elementAt(x, y);
    const target = hit && activated(hit, el);
    if (target !== el) throw new Error(`element ${n} was not clicked, when the mouse got there it was covered${target ? ` by ${labelOf(target)}` : ''}`);
    let clicks = 0;
    guard(el, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'],
      // a click on a label makes a second click, on its control
      (e) => (e.type === 'click' && clicks++ > 0) || activated(e.composedPath()[0], el) === el);
  }

  const hasFocus = (el) => [el, ...framesOf(el)].every((x) => x.getRootNode().activeElement === x);

  function refusePassword(el, n) {
    if (isPassword(el)) throw new Error(`element ${n} is a password field, sign in by hand with: nodgate login`);
  }

  /** Element n, if nodgate may type into it. */
  function field(n) {
    const el = get(n);
    refusePassword(el, n);
    if (!isTextField(el) || el.matches(':disabled') || el.readOnly) throw new Error(`element ${n} is not an editable text field`);
    return el;
  }

  function focus(n) {
    const el = field(n);
    const label = labelOf(el);
    const had = hasFocus(el);
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    el.focus();
    refusePassword(el, n); // focusing can change the type
    if (!hasFocus(el)) throw new Error(`element ${n} did not take the focus`);
    guard(el, ['keydown', 'keypress', 'beforeinput', 'keyup'], (e) => e.composedPath().includes(el) && hasFocus(el) && !isPassword(el));
    return { label, had };
  }

  /** Runs before every typing step. The label may change while typing, so get() is too strict here. */
  function typing(n) {
    const { el } = refs.get(n);
    if (isPassword(el)) throw new Error(`element ${n} became a password field, typing stopped`);
    if (!el.isConnected || !hasFocus(el)) throw new Error(`element ${n} lost the focus, typing stopped`);
  }

  /** Moves the caret of the focused field n to its end, without a key that the page would see. Unlike setSelectionRange() this also works for email and number. */
  function toEnd(n) {
    refs.get(n).el.ownerDocument.getSelection().modify('move', 'forward', 'documentboundary');
  }

  /** After a keydown in field n: should its character follow, did the page handle the key itself, or did n lose the focus? */
  function afterKey(n) {
    const { el } = refs.get(n);
    if (lastKey?.defaultPrevented) return 'handled';
    return el.isConnected && hasFocus(el) && !isPassword(el) ? 'type' : 'lost';
  }

  /** Scripts of the page may wrap these setters (React does), but in this isolated world they are the browser's own. */
  function set(el, key, value) {
    el[key] = value;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Sets date or time field n and returns its label and new value; null if n is another kind of field. */
  function typeDate(n, text, add) {
    const el = get(n);
    if (el.tagName !== 'INPUT' || !Object.hasOwn(DATES, el.type)) return null;
    refusePassword(el, n);
    if (el.matches(':disabled') || el.readOnly) throw new Error(`element ${n} is not an editable ${el.type} field`);
    if (add) throw new Error(`element ${n} is a ${el.type} field, --add does not work there`);
    const probe = el.cloneNode(); // a wrong value would empty the real field
    probe.value = text;
    if (text && !(probe.value && probe.validity.valid)) {
      const limits = ['min', 'max', 'step'].filter((a) => attr(el, a)).map((a) => `${a}=${quote(attr(el, a))}`).join(' ');
      throw new Error(`element ${n} does not take this value, it needs a ${el.type} as ${DATES[el.type]}${limits && `, within ${limits}`}`);
    }
    const label = labelOf(el);
    set(el, 'value', probe.value);
    return { label, value: probe.value };
  }

  /** The one option of dropdown n that shows this text. */
  function findOption(n, text) {
    const el = get(n);
    if (el.tagName !== 'SELECT') throw new Error(`element ${n} is not a dropdown (<select>)`);
    if (el.matches(':disabled')) throw new Error(`element ${n} is disabled`);
    if (el.multiple) throw new Error(`element ${n} takes more than one option, nodgate cannot operate it`);
    if (!visible(el)) throw new Error('stale');
    const shown = [...el.options].filter((o) => getComputedStyle(o).display !== 'none');
    const found = shown.filter((o) => oneLine(o.label) === text);
    if (!found.length) throw new Error(`element ${n} has no option ${quote(text)}, it has: ${cut(shown.map((o) => quote(oneLine(o.label))).join(', '), 2000)}`);
    if (found.length > 1) throw new Error(`element ${n} has ${found.length} options ${quote(text)}, nodgate cannot tell them apart`);
    if (found[0].matches(':disabled')) throw new Error(`option ${quote(text)} of element ${n} is disabled`);
    return found[0];
  }

  const option = (n, text) => ({ value: findOption(n, text).value, label: labelOf(get(n)) });

  /** value is what option() returned before the approval. */
  function choose(n, text, value) {
    const found = findOption(n, text);
    if (found.value !== value) throw new Error('stale');
    set(get(n), 'selectedIndex', found.index);
  }

  function fileInput(n) {
    const el = get(n);
    if (!isFile(el)) throw new Error(`element ${n} is not a file input`);
    return el;
  }

  function valueAt(n) {
    const { el } = refs.get(n);
    return isPassword(el) ? null : valueOf(el);
  }

  /** What a field holds after nodgate set it; null if the page replaced the field. */
  const held = (n) => (refs.get(n).el.isConnected ? valueAt(n) : null);

  const labelAt = (n) => labelOf(get(n));
  const fieldLabel = (n) => labelOf(field(n));

  /** After nodgate open: old numbers must not work, even if the document stayed. */
  function opened() {
    refs = new Map();
    return info();
  }

  globalThis.nodgate = { read, info, opened, labelAt, reveal, point, mark, approval, aim, fieldLabel, focus, typing, toEnd, afterKey, typeDate,
    option, choose, fileInput, valueAt, held, release: () => release() };
}
