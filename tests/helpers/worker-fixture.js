'use strict';
// 署名 worker の要求時起動・自動終了の test 用 fixture。
// socket-holder（launchd の代役）、設定、worker の起動、要求、受け渡し口（HTTP）、台帳の読み取り、合成入力。

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { ROOT, makeTmp, rmTmp } = require('./env');

const MAIN = path.join(ROOT, 'service', 'src', 'main.ts');
const HOLDER_SRC = path.join(__dirname, 'socket-holder.c');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// race の時間切れ用。負けても process の終了を遅らせないよう unref する。
const sleepU = (ms) => new Promise((r) => setTimeout(r, ms).unref());

// node の既知の warning（package.json に type が無い事の再解釈）。stderr の比較から除く。
const NOISE = /MODULE_TYPELESS_PACKAGE_JSON|Reparsing as ES module|To eliminate this warning|--trace-warnings/;
const cleanStderr = (s) => s.split('\n').filter((l) => !NOISE.test(l)).join('\n');

// ---- socket-holder の build ----

let holderCache; // undefined: 未 build、null: cc が無い、string: path

/** socket-holder.c を cc で一時 dir に 1 回だけ build して path を返す。cc が無ければ null。process の終了時に消す。 */
function buildHolder() {
  if (holderCache !== undefined) return holderCache;
  const probe = spawnSync('cc', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return (holderCache = null);
  const dir = makeTmp('rsfx-holder-');
  const out = path.join(dir, 'socket-holder');
  const r = spawnSync('cc', ['-O2', '-Wall', '-Wextra', '-o', out, HOLDER_SRC], { encoding: 'utf8' });
  if (r.status !== 0) {
    rmTmp(dir);
    throw new Error(`socket-holder.c の build に失敗\n${r.stdout}${r.stderr}`);
  }
  process.on('exit', () => rmTmp(dir));
  return (holderCache = out);
}

// ---- port・設定 ----

/** 127.0.0.1 の空き port。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const DEMO_PROJECTS = () => ({
  demo: {
    kinds: ['cli-archive'],
    maxBytes: 1048576,
    signing: { method: 'adhoc' },
    grants: { alice: ['upload', 'verify'] },
    distribution: { channel: 'verification', visibility: 'private' },
  },
});

/**
 * `<dir>/config.json`（mode 600）を書く。socket は `<dir>/<name>.sock`（mode '600'）。
 * 戻り: { configPath, dataDir, port, socketPaths: { <name>: path }, raw }
 */
async function makeWorkerConfig(dir, { sockets = [{ name: 'a', principal: 'alice' }], ttlSeconds = 600, projects, idleGraceSeconds, extra } = {}) {
  const port = await freePort();
  const socketPaths = {};
  for (const s of sockets) socketPaths[s.name] = path.join(dir, `${s.name}.sock`);
  const raw = {
    dataDir: path.join(dir, 'data'),
    sockets: sockets.map((s) => ({ path: socketPaths[s.name], principal: s.principal, mode: s.mode ?? '600' })),
    upload: { listen: { host: '127.0.0.1', port }, publicBase: 'https://upload.example.invalid', ttlSeconds },
    projects: projects ?? DEMO_PROJECTS(),
    // idleGraceSeconds を渡すと要求時起動の設定になる（holder 経由で使う）。省けば常駐。
    ...(idleGraceSeconds === undefined ? {} : { activation: { mode: 'launchd', idleGraceSeconds } }),
    ...extra,
  };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  return { configPath, dataDir: raw.dataDir, port, socketPaths, raw };
}

/** worker に渡す環境。親の環境は継がない。 */
function workerEnv(home, configPath, extra) {
  return {
    PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}`,
    HOME: home,
    LANG: 'C',
    RELEASE_SERVICE_CONFIG: configPath,
    ...extra,
  };
}

// ---- holder 経由の起動 ----

/**
 * holder を起動し ready を待つ。worker は holder が要求時に起動する。
 * 戻り: { events, runs(), exits(), currentPid(), waitFor, waitExit, stderr(), stop() }
 *  - runs(): spawn の回数（数）。exits(): exit の event の配列。
 *  - events: { type: 'spawn'|'exit', n, pid?, code?, at }。code は数、signal なら 'sig<番号>'。
 */
async function startHolder({ holder, configPath, socketPaths, graceMs = 400, env = {}, cwd } = {}) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const mode = String(raw.sockets[0].mode);
  const paths = Object.values(socketPaths);
  const home = makeTmp('rsfx-home-');
  const child = spawn(holder, [mode, ...paths, '--', process.execPath, MAIN], {
    cwd: cwd ?? ROOT,
    env: workerEnv(home, configPath, { RELEASE_SERVICE_IDLE_GRACE_MS: String(graceMs), ...env }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const events = [];
  let errText = '';
  let outBuf = '';
  let readyResolve;
  const readyP = new Promise((r) => (readyResolve = r));
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => (errText += d));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    outBuf += d;
    let i;
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i);
      outBuf = outBuf.slice(i + 1);
      const f = line.split(' ');
      if (f[0] === 'ready') readyResolve(true);
      else if (f[0] === 'spawn') events.push({ type: 'spawn', n: Number(f[1]), pid: Number(f[2]), at: Date.now() });
      else if (f[0] === 'exit') events.push({ type: 'exit', n: Number(f[1]), code: /^sig/.test(f[2]) ? f[2] : Number(f[2]), at: Date.now() });
    }
  });
  const closedP = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
  const spawnErrP = new Promise((_, rej) => child.on('error', rej));

  const stderr = () => cleanStderr(errText);
  await Promise.race([
    readyP,
    spawnErrP,
    closedP.then((c) => {
      throw new Error(`holder が ready の前に終了した: ${JSON.stringify(c)}\n${errText}`);
    }),
    sleepU(10000).then(() => {
      throw new Error(`holder が ready にならない\n${errText}`);
    }),
  ]).catch((e) => {
    child.kill('SIGKILL');
    rmTmp(home);
    throw e;
  });

  async function waitFor(pred, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (pred(events)) return events;
      if (Date.now() >= end) throw new Error(`waitFor の時間切れ\nevents=${JSON.stringify(events)}\nstderr=${stderr()}`);
      await sleep(20);
    }
  }
  const isExit = (n) => (e) => e.type === 'exit' && e.n === n;
  async function waitExit(n, timeoutMs = 10000) {
    await waitFor((ev) => ev.some(isExit(n)), timeoutMs);
    return events.find(isExit(n));
  }

  let stopping;
  function stop() {
    stopping ??= (async () => {
      child.stdin.end();
      const r = await Promise.race([closedP, sleepU(20000).then(() => null)]);
      if (r === null) {
        child.kill('SIGKILL');
        await closedP;
      }
      const end = Date.now() + 5000;
      while (Object.values(socketPaths).some((p) => fs.existsSync(p)) && Date.now() < end) await sleep(20);
      rmTmp(home);
    })();
    return stopping;
  }

  return {
    events,
    runs: () => events.filter((e) => e.type === 'spawn').length,
    exits: () => events.filter((e) => e.type === 'exit'),
    currentPid() {
      const sp = events.filter((e) => e.type === 'spawn');
      const last = sp[sp.length - 1];
      return last && !events.some(isExit(last.n)) ? last.pid : null;
    },
    waitFor,
    waitExit,
    stderr,
    stop,
  };
}

/** holder を通さず worker を常駐の形（RELEASE_SERVICE_LISTEN_FDS なし）で起動する。 */
function spawnWorkerDirect({ configPath, env = {} }) {
  const home = makeTmp('rsfx-home-');
  const child = spawn(process.execPath, [MAIN], { cwd: ROOT, env: workerEnv(home, configPath, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let errText = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => (errText += d));
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      rmTmp(home);
      resolve({ code, signal, stderr: cleanStderr(errText) });
    });
    child.on('error', (e) => {
      rmTmp(home);
      resolve({ code: null, signal: null, stderr: `spawn の失敗: ${e.message}` });
    });
  });
  return { child, done };
}

// ---- 要求・HTTP ----

/** 1 行送って 1 行受ける。誤りと応答なしは { error, ms } で resolve（reject しない）。 */
function ask(socketPath, op, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    let buf = '';
    const sock = net.connect(socketPath);
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ ...v, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(`${JSON.stringify({ v: 1, op, args })}\n`));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try {
        finish({ reply: JSON.parse(buf.slice(0, i)) });
      } catch {
        finish({ error: 'bad-json', raw: buf.slice(0, i) });
      }
    });
    sock.on('error', (e) => finish({ error: e.code || e.message }));
    sock.on('close', () => finish({ error: 'no-reply' }));
  });
}

/**
 * PUT して status（数。接続の誤りは 0）を返す。chunkBytes・delayMs があれば Content-Length を付けたまま小分けに間を空けて送る。
 */
function put(port, url, body, { chunkBytes, delayMs } = {}) {
  return new Promise((resolve) => {
    let status = 0;
    const req = http.request(
      { host: '127.0.0.1', port, method: 'PUT', path: new URL(url).pathname, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } },
      (res) => {
        status = res.statusCode;
        res.resume();
        res.on('end', () => resolve(status));
      },
    );
    req.on('error', () => resolve(status));
    req.on('close', () => resolve(status));
    if (!chunkBytes) {
      req.end(body);
      return;
    }
    (async () => {
      for (let off = 0; off < body.length; off += chunkBytes) {
        if (req.destroyed) return;
        req.write(body.subarray(off, off + chunkBytes));
        if (delayMs) await sleep(delayMs);
      }
      req.end();
    })();
  });
}

/** GET して { status, body(Buffer), headers }。 */
function get(port, url) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: new URL(url).pathname }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: e.code }));
  });
}

// ---- 合成入力・台帳 ----

/** 署名できる合成の cli-archive（tool/bin/demo と README.txt の zip）。release-signing.test.js と同じ作り方（cc で作る）。 */
async function syntheticCli(dir) {
  const { packApp } = require('../../tools/macbuild/src/lib/app-zip.ts');
  const work = fs.mkdtempSync(path.join(dir, 'syn-'));
  const root = path.join(work, 'tool');
  const bin = path.join(root, 'bin', 'demo');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const src = path.join(work, 'cli.c');
  fs.writeFileSync(src, 'int puts(const char*);int main(int c,char**v){puts(c>1?v[1]:"");return 0;}\n');
  const cc = spawnSync('cc', ['-o', bin, src], { encoding: 'utf8' });
  fs.rmSync(src);
  if (cc.status !== 0) fs.copyFileSync('/bin/echo', bin);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(root, 'README.txt'), 'synthetic\n');
  const zip = path.join(work, 'cli-archive.zip');
  await packApp(root, zip);
  const buf = fs.readFileSync(zip);
  fs.rmSync(work, { recursive: true, force: true });
  return buf;
}

/** ledger.sqlite を読み取り専用で開き、各表の全行を返して閉じる。audit は id 順。 */
function readLedger(dataDir) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'ledger.sqlite'), { readOnly: true });
  try {
    return {
      jobs: db.prepare('SELECT * FROM jobs').all(),
      uploads: db.prepare('SELECT * FROM uploads').all(),
      downloads: db.prepare('SELECT * FROM downloads').all(),
      audit: db.prepare('SELECT * FROM audit ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

module.exports = { buildHolder, freePort, makeWorkerConfig, startHolder, spawnWorkerDirect, ask, put, get, syntheticCli, readLedger };
