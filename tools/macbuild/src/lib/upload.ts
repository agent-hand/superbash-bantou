// 一時の POST 受け口。token は開始の案内以外には出さず、TTL で保存物も消す。
import fs from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EnvError, UsageError } from './errors.ts';
import { inspectZip } from './app-zip.ts';
import { createUpload, markReady, removeUpload } from './upload-store.ts';

const DEFAULT_MAX_BYTES = 4 * 1024 ** 3;

function positiveInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!/^[0-9]+$/.test(String(value))) throw new UsageError(`${name} は正の整数でなければならない`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new UsageError(`${name} は正の安全な整数でなければならない`);
  return n;
}

function advertisedHost(value) {
  const host = String(value);
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) return host;
  if (isIP(host) === 6) return '[' + host + ']';
  if (!host || host.length > 253 || !/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new UsageError('advertise は scheme・path・port を含まない host でなければならない');
  }
  return host;
}

function parseListen(value, advertise) {
  const text = value === undefined ? '127.0.0.1:0' : String(value);
  const m = text.match(/^\[([^\]]+)\]:([0-9]+)$/) || text.match(/^([^:\s/]+):([0-9]+)$/);
  if (!m) throw new UsageError('listen は host:port（IPv6 は [host]:port）');
  const host = m[1];
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('listen の port は 0 から 65535');
  advertisedHost(host);
  if ((host === '0.0.0.0' || (isIP(host) === 6 && new URL('http:' + '//' + '[' + host + ']').hostname === '[::]')) && advertise === undefined) {
    throw new UsageError('wildcard の listen には advertise が必要');
  }
  const publicHost = advertisedHost(advertise === undefined ? host : advertise);
  if (publicHost === '0.0.0.0' || publicHost === '[::]') throw new UsageError('advertise に wildcard は使えない');
  return { host, port, publicHost };
}

async function uploadArtifact(values, { stderr = process.stderr } = {}) {
  if (process.platform !== 'darwin') throw new EnvError('mac（darwin）でしか動かない');
  const listen = parseListen(values.listen, values.advertise);
  const ttl = positiveInteger(values.ttl, 3600, 'ttl');
  const maxBytes = positiveInteger(values.maxBytes, DEFAULT_MAX_BYTES, 'max-bytes');
  const expiresAt = Date.now() + ttl * 1000;
  if (!Number.isSafeInteger(expiresAt)) throw new UsageError('ttl が大きすぎる');
  const token = randomBytes(32).toString('hex');
  let upload;
  let server;
  let timer;
  let task;
  let stopping = false;
  let claimed = false;
  let received = false;
  let uploadUrl = null;
  const sockets = new Set();
  const active = new AbortController();
  let complete;
  const ended = new Promise((resolve) => { complete = resolve; });
  const finish = (exitCode, error) => {
    if (stopping) return;
    stopping = true;
    complete({ exitCode, error });
  };
  const interrupted = () => finish(1, 'upload-interrupted');
  const scheduleExpiry = () => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) { finish(received ? 0 : 1, received ? null : 'upload-timeout'); return; }
    timer = setTimeout(scheduleExpiry, Math.min(remaining, 0x7fffffff));
  };
  const respond = (res, status, text) => {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' });
      res.end(text + '\n');
    }
  };
  try {
    upload = createUpload(expiresAt);
    server = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      if (stopping || Date.now() >= expiresAt) { respond(res, 410, 'expired'); return; }
      if (req.url !== '/' + token) { respond(res, 404, 'not found'); return; }
      if (req.method !== 'POST') { respond(res, 405, 'POST only'); return; }
      if (claimed) { respond(res, 409, 'already used'); return; }
      claimed = true;
      task = (async () => {
        try {
          const declared = req.headers['content-length'];
          if (declared !== undefined && (!/^[0-9]+$/.test(declared) || Number(declared) > maxBytes)) {
            respond(res, 413, 'too large');
            finish(1, 'upload-too-large');
            return;
          }
          let bytes = 0;
          const limit = new Transform({ transform(chunk, encoding, callback) {
            bytes += chunk.length;
            if (bytes > maxBytes) {
              const error = new Error('upload-too-large');
              error.code = 'UPLOAD_TOO_LARGE';
              callback(error);
            } else callback(null, chunk);
          } });
          await pipeline(req, limit, fs.createWriteStream(upload.payload, { flags: 'wx', mode: 0o600 }), { signal: active.signal });
          if (stopping) return;
          await inspectZip(upload.payload, { maxBytes });
          if (stopping || Date.now() >= expiresAt) { respond(res, 410, 'expired'); return; }
          markReady(upload);
          received = true;
          respond(res, 201, 'ready');
        } catch (error) {
          if (stopping) return;
          const invalidZip = error instanceof UsageError;
          respond(res, invalidZip ? 400 : 500, invalidZip ? 'invalid zip' : 'upload failed');
          finish(invalidZip ? 2 : 1, invalidZip ? 'upload-invalid-zip' : error.code === 'UPLOAD_TOO_LARGE' ? 'upload-too-large' : 'upload-failed');
        }
      })();
    });
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.on('clientError', (error, socket) => { socket.destroy(); });
    await new Promise((resolve, reject) => {
      const onError = () => reject(new Error('upload-bind-failed'));
      server.once('error', onError);
      server.listen({ host: listen.host, port: listen.port }, () => {
        server.removeListener('error', onError);
        server.on('error', () => finish(1, 'upload-server-failed'));
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('upload-bind-failed');
    const base = 'http:' + '//' + listen.publicHost + ':' + address.port + '/';
    uploadUrl = base + '<upload-token>';
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
    scheduleExpiry();
    if (!stopping) {
      // この 1 行だけが token を出す。以後の error は固定の識別子だけ。
      stderr.write('macbuild: upload: ' + base + token + '\n');
      stderr.write('macbuild: upload-key: ' + upload.key + '\n');
    }
    const outcome = await ended;
    return { exitCode: outcome.exitCode, result: {
      ok: outcome.exitCode === 0, uploadKey: upload.key, uploadUrl, received,
      ...(outcome.error ? { error: outcome.error } : {}),
    } };
  } catch {
    return { exitCode: 1, result: { ok: false, uploadUrl,
      ...(upload ? { uploadKey: upload.key } : {}), error: 'upload-start-failed' } };
  } finally {
    stopping = true;
    clearTimeout(timer);
    process.removeListener('SIGINT', interrupted);
    process.removeListener('SIGTERM', interrupted);
    active.abort();
    if (server) {
      const closed = new Promise((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    }
    if (task) await task;
    if (upload) removeUpload(upload.key);
  }
}

export { DEFAULT_MAX_BYTES, positiveInteger, parseListen, uploadArtifact };
