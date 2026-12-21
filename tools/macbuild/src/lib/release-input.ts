// release の引数検査。publish は import せず、同じ検査の意味だけを写す。
import fs from 'node:fs';
import path from 'node:path';
import { UsageError } from './errors.ts';

const REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._\/+-]*$/;
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._\/+-]*$/;

function parseRepo(repo) {
  const m = typeof repo === 'string' ? repo.match(REPO_RE) : null;
  if (!m || m[2] === '.' || m[2] === '..' || m[2].endsWith('.git')) {
    throw new UsageError('repo は owner/name の形で指定する（必須）');
  }
  return { owner: m[1], name: m[2], full: `${m[1]}/${m[2]}` };
}

function checkTag(tag) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) throw new UsageError('tag の形が不正（必須。英数字で始める）');
  return tag;
}

function checkTarget(target) {
  if (target !== undefined && (typeof target !== 'string' || !TARGET_RE.test(target))) {
    throw new UsageError('target（branch か commit）の形が不正');
  }
  return target;
}

function readNotes(notesFile, cwd) {
  if (notesFile === undefined) return null;
  if (typeof notesFile !== 'string' || notesFile.includes('\0')) throw new UsageError('notes-file の形が不正');
  const abs = path.resolve(cwd, notesFile);
  try {
    if (!fs.statSync(abs).isFile()) throw new Error('not-file');
    fs.readFileSync(abs, 'utf8');
  } catch { throw new UsageError('notes の file が無い、または読めない'); }
  return { abs };
}

export { parseRepo, checkTag, checkTarget, readNotes };
