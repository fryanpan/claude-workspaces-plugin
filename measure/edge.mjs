/**
 * Measurement only, never merged. Two TLS names in front of one server, over
 * one shaped link: HTTP/2 with a certificate per name, a fixed round trip, a
 * shared bandwidth, and a round trip charged for each TCP handshake (a
 * loopback connect has none of its own). DNS is not charged.
 * node edge.mjs <upstream> <mbps> <rtt> <certdir> <controlPort> <name...>
 */
import { readFileSync } from 'node:fs';
import { createServer as http, request } from 'node:http';
import { createSecureServer } from 'node:http2';
import { connect, createServer as tcp } from 'node:net';
import { createSecureContext } from 'node:tls';

const [upstream, mbps, rtt, certs, control] = process.argv.slice(2);
const names = process.argv.slice(7);
const RTT = Number(rtt);
let log = [];
const at = () => Math.round(performance.timeOrigin + performance.now());
const note = (e) => log.push({ at: at(), ...e });

class Direction {
  waiting = new Map();
  credit = 0;
  last = 0;
  timer = null;
  constructor(bps) {
    this.bps = bps;
  }
  send(to, chunk) {
    const q = this.waiting.get(to) ?? [];
    for (let i = 0; i < chunk.length; i += 4096) q.push(chunk.subarray(i, i + 4096));
    this.waiting.set(to, q);
    if (this.timer === null) {
      this.last = performance.now();
      this.credit = 0;
      this.tick();
    }
  }
  end(to) {
    if (this.waiting.has(to)) setTimeout(() => this.end(to), 2);
    else setTimeout(() => to.end(), RTT / 2 + 5);
  }
  tick = () => {
    const now = performance.now();
    this.credit += ((now - this.last) * this.bps) / 8000;
    this.last = now;
    while (this.credit > 0 && this.waiting.size > 0) {
      const [to, q] = this.waiting.entries().next().value;
      const piece = q.shift();
      this.waiting.delete(to);
      if (q.length) this.waiting.set(to, q);
      this.credit -= piece.length;
      setTimeout(() => to.destroyed || to.write(piece), RTT / 2);
    }
    this.timer = this.waiting.size ? setTimeout(this.tick, 1) : null;
  };
}
const down = new Direction(Number(mbps) * 1e6);
const up = new Direction(Number(mbps) * 5e5);

const ctx = Object.fromEntries(
  names.map((n) => [
    n,
    createSecureContext({ key: readFileSync(`${certs}/${n}.key`), cert: readFileSync(`${certs}/${n}.crt`) }),
  ]),
);
const open = new Map();
const edge = createSecureServer(
  {
    allowHTTP1: true,
    SNICallback: (n, cb) => cb(null, ctx[n] ?? ctx[names[0]]),
    key: readFileSync(`${certs}/${names[0]}.key`),
    cert: readFileSync(`${certs}/${names[0]}.crt`),
  },
  (req, res) => {
    const host = req.headers[':authority'] ?? req.headers.host;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith(':')));
    headers.host = host;
    const e = { kind: 'req', host, method: req.method, url: req.url, dest: req.headers['sec-fetch-dest'], from: at() };
    const onward = request(
      { host: '127.0.0.1', port: Number(upstream), method: req.method, path: req.url, headers },
      (r) => {
        const out = { ...r.headers };
        for (const k of ['connection', 'transfer-encoding', 'keep-alive']) delete out[k];
        e.status = r.statusCode;
        e.head = at();
        e.bytes = 0;
        r.on('data', (b) => {
          e.bytes += b.length;
        });
        r.on('end', () => note({ ...e, end: at() }));
        res.writeHead(r.statusCode, out);
        r.pipe(res);
      },
    );
    onward.on('error', () => res.destroy());
    res.on('close', () => onward.destroy());
    if (req.url.endsWith('/load-reports')) {
      let body = '';
      req.on('data', (b) => {
        body += b;
      });
      req.on('end', () => note({ kind: 'report', body }));
    }
    req.pipe(onward);
  },
);
edge.on('secureConnection', (s) => {
  open.set(s, s.servername);
  note({ kind: 'tls', host: s.servername, alpn: s.alpnProtocol });
  s.on('close', () => open.delete(s));
  s.on('error', () => {});
});
edge.on('upgrade', (req, socket, head) => {
  const onward = connect(Number(upstream), '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    onward.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) onward.write(head);
    onward.pipe(socket);
    socket.pipe(onward);
  });
  note({ kind: 'ws', url: req.url });
  const drop = () => {
    onward.destroy();
    socket.destroy();
  };
  for (const s of [onward, socket]) s.on('error', drop).on('close', drop);
});
edge.on('sessionError', () => {});
edge.on('tlsClientError', (e) => note({ kind: 'tls-error', error: String(e.message).slice(0, 120) }));
edge.listen(0, '127.0.0.1', () => {
  const inner = edge.address().port;
  tcp((client) => {
    const from = performance.now();
    note({ kind: 'tcp' });
    const onward = connect(inner, '127.0.0.1');
    for (const s of [client, onward]) {
      s.setNoDelay(true);
      s.on('error', () => {
        client.destroy();
        onward.destroy();
      });
    }
    client.on('data', (b) => {
      const wait = RTT - (performance.now() - from);
      if (wait > 0) setTimeout(() => up.send(onward, b), wait);
      else up.send(onward, b);
    });
    onward.on('data', (b) => down.send(client, b));
    client.on('end', () => up.end(onward));
    onward.on('end', () => down.end(client));
    onward.on('close', () => down.end(client));
  }).listen(443, '0.0.0.0', () => console.log('edge up'));
});

http((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/drop') {
    for (const [s, n] of open) if (n === u.searchParams.get('host')) s.destroy();
  }
  if (u.pathname === '/clear') log = [];
  res.end(JSON.stringify(log));
}).listen(Number(control), '127.0.0.1');
