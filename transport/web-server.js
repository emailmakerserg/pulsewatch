// transport/web-server.js — lightweight zero-dependency HTTP & SSE server
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const HTTP_CODE = { bad_input: 400, forbidden: 403, denied: 409, crashed: 500 };
const BODY_LIMIT = 64 * 1024;

class WebServer {
  constructor({ port, host = '127.0.0.1', publicDir, streams, routes, webhooks = {}, handlers = {}, actor, resolveActor = null, keepAliveMs = 15000 }) {
    Object.assign(this, { port, host, publicDir, streams, routes, webhooks, handlers, actor, resolveActor, keepAliveMs, server: null, live: new Set() });
  }
  start() {
    if (this.server) return Promise.resolve(this);
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch(error => this._json(res, 500, { ok: false, code: 'crashed', detail: { message: error.message } }));
    });
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => resolve(this));
    });
  }
  address() { return this.server ? `http://${this.host}:${this.server.address().port}` : null; }
  stop() {
    if (!this.server) return Promise.resolve();
    for (const close of [...this.live]) close();
    const server = this.server;
    this.server = null;
    return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://local');
    const notFound = () => this._json(res, 404, { ok: false, code: 'not_found', detail: { path: url.pathname } });
    if (req.method === 'POST' && Object.hasOwn(this.webhooks, url.pathname)) {
      const raw = await this._readJson(req);
      const result = await this.webhooks[url.pathname](raw, req.headers);
      return this._json(res, result.status || 200, result.body, result.headers);
    }
    const handlerKey = `${req.method} ${url.pathname}`;
    if (Object.hasOwn(this.handlers, handlerKey)) {
      const raw = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await this._readJson(req);
      const result = await this.handlers[handlerKey](raw, req);
      return this._json(res, result.status || 200, result.body, result.headers);
    }
    const route = this.routes.find(r => r.method === req.method && r.path === url.pathname);
    if (route) {
      const raw = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await this._readJson(req);
      const actor = this.resolveActor ? this.resolveActor(req) : this.actor;
      const envelope = raw === undefined
        ? { ok: false, code: 'bad_input', detail: { errors: ['request body must be a valid JSON object'] } }
        : await route.call(raw, { actor });
      return this._json(res, envelope.ok ? 200 : HTTP_CODE[envelope.code] || 500, envelope);
    }
    if (req.method !== 'GET') return notFound();
    if (url.pathname === '/healthz') return this._json(res, 200, { ok: true });
    if (url.pathname === '/api/doors')                       // action directory generated from ActionSpec descriptors
      return this._json(res, 200, { ok: true, doors: this.routes.map(({ method, path: p, passport }) => ({ method, path: p, ...passport })) });
    const [, api, name, tail] = url.pathname.split('/');
    if (api === 'api') {
      const stream = Object.hasOwn(this.streams, name) ? this.streams[name] : null;
      if (stream && tail === undefined) return this._json(res, 200, stream.getSnapshot());
      if (stream && tail === 'live') return this._live(req, res, stream);
      return notFound();
    }
    const file = path.normalize(path.join(this.publicDir, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(this.publicDir + path.sep) || !MIME[path.extname(file)]) return notFound();
    fs.readFile(file, (error, body) => {
      if (error) return notFound();
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)], 'Cache-Control': 'no-store' });
      res.end(body);
    });
  }
  _live(req, res, stream) {                                  // Server-Sent Events live stream
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const off = stream.subscribe(message => res.write(`data: ${JSON.stringify(message)}\n\n`));
    const beat = setInterval(() => res.write(': keep-alive\n\n'), this.keepAliveMs);
    const close = () => { off(); clearInterval(beat); this.live.delete(close); res.end(); };
    this.live.add(close);
    req.on('close', close);
  }
  _readJson(req) {                                           // returns undefined if body cannot be parsed or exceeds limit
    return new Promise(resolve => {
      let size = 0;
      const chunks = [];
      req.on('data', chunk => { size += chunk.length; if (size <= BODY_LIMIT) chunks.push(chunk); });
      req.on('end', () => {
        if (size > BODY_LIMIT) return resolve(undefined);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { resolve(undefined); }
      });
      req.on('error', () => resolve(undefined));
    });
  }
  _json(res, status, body, extraHeaders = null) {
    if (res.headersSent) return res.end();
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    });
    res.end(JSON.stringify(body));
  }
}

module.exports = { WebServer, MIME, HTTP_CODE, BODY_LIMIT };
