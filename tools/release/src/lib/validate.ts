// release の葉の引数の検査。形の誤りは UsageError（終了 2）。権限・登録の有無はサービスの側が決める。
// 返す値はサービスへ送る形（名前は snake_case）。

import { UsageError } from './errors.ts';

export const KINDS = Object.freeze(['app-archive', 'cli-archive', 'source-archive']);
export const MODES = Object.freeze(['verify', 'publish']);

const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const UPLOAD_RE = /^upl_[0-9A-Za-z]{6,40}$/;
const JOB_RE = /^job_[0-9A-Za-z]{6,40}$/;
const BYTES_RE = /^[1-9][0-9]{0,14}$/;
// 成果物の名前。サービスは台帳の名前との完全一致でだけ使う（path には使わない）。
const ARTIFACT_RE = /^[^\/\\\0]{1,200}$/;

type Values = Record<string, unknown>;

function need(values: Values, key: string, flag: string, re: RegExp, what: string): string {
  const v = values[key];
  if (typeof v !== 'string' || v === '') throw new UsageError(`${flag} が無い`);
  if (!re.test(v)) throw new UsageError(`${flag} の形が不正（${what}）`);
  return v;
}

function oneOf(values: Values, key: string, flag: string, list: readonly string[]): string {
  const v = values[key];
  if (typeof v !== 'string' || v === '') throw new UsageError(`${flag} が無い`);
  if (!list.includes(v)) throw new UsageError(`${flag} は ${list.join('・')} のどれか`);
  return v;
}

const project = (values: Values) => need(values, 'project', '--project', PROJECT_RE, '英小文字・数字・-');
const version = (values: Values) => need(values, 'version', '--version', VERSION_RE, '英数字と . + -、先頭は英数字');

export function checkPrepareUpload(values: Values) {
  return {
    project: project(values),
    version: version(values),
    kind: oneOf(values, 'kind', '--kind', KINDS),
    bytes: Number(need(values, 'bytes', '--bytes', BYTES_RE, '正の整数')),
    sha256: need(values, 'sha256', '--sha256', SHA256_RE, 'hex 64 文字、小文字'),
  };
}

export function checkSubmit(values: Values) {
  const out: Record<string, unknown> = {
    project: project(values),
    version: version(values),
    mode: oneOf(values, 'mode', '--mode', MODES),
  };
  const hasUpload = values.uploadId !== undefined;
  const hasCommit = values.commit !== undefined;
  if (hasUpload === hasCommit) throw new UsageError('--upload-id か --commit のどちらか 1 つを渡す');
  if (hasUpload) out.upload_id = need(values, 'uploadId', '--upload-id', UPLOAD_RE, 'prepare-upload が返した ID');
  else out.commit = need(values, 'commit', '--commit', COMMIT_RE, 'hex 40 文字、小文字');
  return out;
}

export function checkPrepareDownload(values: Values) {
  const out: Record<string, unknown> = { job_id: need(values, 'jobId', '--job-id', JOB_RE, 'submit が返した ID') };
  if (values.name !== undefined) out.name = need(values, 'name', '--name', ARTIFACT_RE, 'status の artifacts にある名前。/ と \\ は使えない');
  return out;
}

export function checkStatus(values: Values) {
  return { job_id: need(values, 'jobId', '--job-id', JOB_RE, 'submit が返した ID') };
}
