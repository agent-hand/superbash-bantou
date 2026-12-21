// release 専用。sign 葉の契約は変えず、app 内の code を深い順に署名する。
import fs from 'node:fs';
import path from 'node:path';
import * as codesign from './codesign.ts';
import { UsageError } from './errors.ts';

const BUNDLES = new Set(['.framework', '.app', '.xpc', '.appex', '.plugin']);
const MACHO = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca']);

function codeObjects(app) {
  const outer = path.resolve(app);
  const objects = [];
  const walk = (target) => {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) throw new UsageError('app の中に symlink がある');
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(target).sort()) walk(path.join(target, name));
      if (target !== outer && BUNDLES.has(path.extname(target))) objects.push(target);
      return;
    }
    if (!st.isFile()) throw new UsageError('app の中に通常の file でない物がある');
    if (st.size < 4) return;
    const fd = fs.openSync(target, 'r');
    try {
      const magic = Buffer.alloc(4);
      if (fs.readSync(fd, magic, 0, 4, 0) === 4 && MACHO.has(magic.toString('hex'))) objects.push(target);
    } finally { fs.closeSync(fd); }
  };
  walk(outer);
  objects.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length || (a < b ? -1 : a > b ? 1 : 0));
  objects.push(outer);
  return objects;
}

function signApp(app, { identity, entitlements, noTimestamp, env, redact = String, tool = codesign } = {}) {
  const targets = codeObjects(app);
  const outer = targets[targets.length - 1];
  const expected = identity && identity !== '-' ? 'certificate' : 'adhoc';
  for (const target of targets) {
    const before = tool.describe(target, { env });
    const signed = tool.sign(target, {
      identity, noTimestamp, env,
      preserve: before.kind !== 'unsigned',
      ...(target === outer && entitlements ? { entitlements } : {}),
    });
    if (!signed.ok) return { ok: false, verified: false, signature: null, error: redact(`署名が失敗: ${signed.message}`) };
  }
  const verification = tool.verify(outer, { env });
  let signature = null;
  let unexpected = false;
  for (const target of targets) {
    const current = tool.describe(target, { env });
    if (target === outer) signature = current;
    if (current.kind !== expected) unexpected = true;
  }
  if (!verification.ok) return { ok: false, verified: false, signature, error: redact(`署名の確かめが通らない: ${verification.message}`) };
  if (unexpected) return { ok: false, verified: false, signature, error: `署名が ${expected} でない code がある` };
  return { ok: true, verified: true, signature };
}

export { codeObjects, signApp };
