// upload の一時保存。URL の token は保存しない。release はキーで zip を確保する。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UsageError } from './errors.ts';

const KEY_RE = /^[0-9a-f]{32}$/;

function uploadRoot() {
  return path.join(os.tmpdir(), 'superbash-bantou-upload');
}

function keyDir(key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw new UsageError('upload のキーの形が不正');
  }
  return path.join(uploadRoot(), 'keys', key);
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() ||
      (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
    throw new Error('upload の一時領域を安全に開けない');
  }
  fs.chmodSync(dir, 0o700);
}

function writeMeta(dir, state, expiresAt) {
  const temporary = path.join(dir, 'meta-' + randomBytes(8).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(temporary, JSON.stringify({ state, expiresAt }) + '\n', {
      flag: 'wx', mode: 0o600,
    });
    fs.renameSync(temporary, path.join(dir, 'meta.json'));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** token と独立したキーを作り、受信前の状態を公開する。 */
function createUpload(expiresAt) {
  const root = uploadRoot();
  privateDir(root);
  privateDir(path.join(root, 'keys'));
  for (let attempt = 0; attempt < 8; attempt++) {
    const key = randomBytes(16).toString('hex');
    const dir = keyDir(key);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      writeMeta(dir, 'pending', expiresAt);
      return { key, dir, expiresAt, payload: path.join(dir, 'payload.zip') };
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  throw new Error('upload のキーを発行できない');
}

/** 呼ぶ側が zip の受信と検査を終えてからだけ呼ぶ。 */
function markReady(upload) {
  if (Date.now() >= upload.expiresAt) throw new UsageError('upload のキーは期限切れ');
  fs.chmodSync(upload.payload, 0o600);
  writeMeta(keyDir(upload.key), 'ready', upload.expiresAt);
}

/** TTL の削除対象とは別の、release 自身の作業 dir にコピーする。待たない。 */
function copyUpload(key, destination) {
  const dir = keyDir(key);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    if (meta.state !== 'ready' || !Number.isFinite(meta.expiresAt) ||
        meta.expiresAt <= Date.now()) {
      throw new Error('not-ready');
    }
    fs.copyFileSync(path.join(dir, 'payload.zip'), destination, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(destination, 0o600);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code) || error.message === 'not-ready' ||
        error instanceof SyntaxError) {
      throw new UsageError('upload のキーが不明・未受信・期限切れ');
    }
    throw error;
  }
  return destination;
}

function removeUpload(key) {
  fs.rmSync(keyDir(key), { recursive: true, force: true });
}

export { KEY_RE, uploadRoot, createUpload, markReady, copyUpload, removeUpload };
