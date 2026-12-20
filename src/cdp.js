import { EventEmitter } from 'node:events';

/** DevTools protocol over the --remote-debugging-pipe file descriptors. Emits 'event' (method, params, sessionId). */
export class Cdp extends EventEmitter {
  #id = 0;
  #pending = new Map();
  #out;

  constructor(out, input) {
    super();
    this.#out = out;
    out.on('error', () => {});
    input.on('error', () => {});
    let chunks = [];
    input.on('data', (data) => {
      for (let end; (end = data.indexOf(0)) >= 0; data = data.subarray(end + 1)) {
        const message = Buffer.concat([...chunks, data.subarray(0, end)]);
        chunks = [];
        let parsed;
        try {
          parsed = JSON.parse(message);
        } catch (e) { // longer than the longest string; we cannot tell whose reply it was
          this.#failAll(new Error(`cannot read Chrome's reply: ${e.message}`));
          continue;
        }
        this.#receive(parsed);
      }
      if (data.length) chunks.push(data);
    });
    input.on('close', () => this.#failAll(new Error('Chrome closed')));
  }

  #failAll(error) {
    for (const { settle } of this.#pending.values()) settle(error);
  }

  /** Fails what still waits for an answer from this session. */
  failSession(session, error) {
    for (const { settle, sessionId } of this.#pending.values()) if (sessionId === session) settle(error);
  }

  #receive({ id, method, params, sessionId, result, error }) {
    if (id) this.#pending.get(id)?.settle(error && new Error(error.message), result);
    else this.emit('event', method, params, sessionId);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.#id;
    return new Promise((ok, fail) => {
      const settle = (error, result) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) fail(error); else ok(result);
      };
      const timer = setTimeout(() => settle(new Error(`Chrome did not answer in 30 s (${method}), the page may be slow or hung; if it stays that way run: nodgate stop, then nodgate start`)), 30000);
      this.#pending.set(id, { settle, sessionId });
      this.#out.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }
}
