#!/usr/bin/env node
// 別Macから使える、依存パッケージ不要の受付保存ツール。
import { constants } from 'node:fs';
import { open, lstat, mkdir, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

// 新しい資料を送るときだけ、同期された機能一覧と追加規則を読む。途中のリンクをたどらず、大きすぎる記録も使わない。
async function systemRecord(root, name) {
  const path = join(root, '90_system', name);
  try {
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if ((await file.stat()).size > 1024 * 1024) throw new Error();
      return await file.readFile('utf8');
    } finally { await file.close(); }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function checkReference(root, values, text) {
  const features = JSON.parse(await systemRecord(root, 'intake-features.json') ?? '{}');
  const limits = features?.references;
  if (features?.schema_version !== 1 || !Array.isArray(features.operations) || !features.operations.includes('capture') ||
      !Array.isArray(features.capture_fields) || !features.capture_fields.includes('reference_only') || limits?.memo_only !== true ||
      !Number.isSafeInteger(limits.text_max_chars) || !Number.isSafeInteger(limits.title_max_chars)) throw new Error();
  const title = values['reference-title'];
  if (text.length > limits.text_max_chars || (title !== undefined &&
      (!title || title.trim() !== title || title.length > Math.min(100, limits.title_max_chars) ||
        /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u.test(title)))) throw new Error();
  // 配布物は本体をビルドした検査規則と一緒に置く。規則がない端末では資料を送らない。
  const deployed = new URL('../', import.meta.url).pathname.endsWith('/_ContextHub/');
  const { findSecrets, syncedSecretSettings } = deployed ? await import('./secrets.mjs') : await import('../packages/core/dist/secrets.js');
  const settings = syncedSecretSettings(await systemRecord(root, 'privacy/patterns.json'));
  if ([text, title, values.source, values.tool].some(v => v && findSecrets(v, settings).length)) throw new Error();
}

let attemptedId, reference = false;
try {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node 22以上が必要です');
  const { values } = parseArgs({ options: { vault: { type: 'string' }, kind: { type: 'string', default: 'memo' }, file: { type: 'string' }, source: { type: 'string', default: 'mac-agent' }, project: { type: 'string' }, tool: { type: 'string' }, 'happened-on': { type: 'string' }, reference: { type: 'boolean' }, 'reference-title': { type: 'string' } } });
  reference = values.reference === true;
  if ((reference && values.kind !== 'memo') || (!reference && values['reference-title'] !== undefined)) throw new Error();
  if (!values.vault || !['memo','work-summary'].includes(values.kind)) throw new Error('保存先と入力種別を確認してください');
  if (!values.source.trim() || values.source.length > 200 || (values.tool?.length ?? 0) > 100 || (values.project && !/^[a-z0-9][a-z0-9-]{1,40}$/.test(values.project))) throw new Error('出典・ツール・プロジェクト指定が不正です');
  // 後から記録する出来事の日付。実在する暦日だけを受け付け、記録した日より後か古すぎる日付はMiniが理由付きで拒否する。
  const happenedOn = values['happened-on'];
  if (happenedOn !== undefined && (!/^20\d{2}-\d{2}-\d{2}$/.test(happenedOn) || new Date(`${happenedOn}T00:00:00Z`).toISOString().slice(0, 10) !== happenedOn)) throw new Error('出来事の日付はYYYY-MM-DDで指定してください');
  const given = resolve(values.vault);
  if ((await lstat(given)).isSymbolicLink()) throw new Error('Vaultルートのsymlinkは禁止です');
  const root = await realpath(given), folder = join(root, 'Input');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Inputは通常ディレクトリにしてください');
  if (!values.file && process.stdin.isTTY) throw new Error('本文を標準入力または--fileで指定してください');
  const input = values.file ? (await open(values.file,'r')).createReadStream() : process.stdin;
  const chunks = []; let size = 0;
  for await (const chunk of input) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 32000) throw new Error('本文が文字数上限を超えています'); chunks.push(bytes); }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  if (!text.trim() || text.length > 8000) throw new Error('本文が空か8000文字を超えています');
  if (reference) await checkReference(root, values, text);
  const id = `REQ-${randomBytes(16).toString('hex')}`;
  const meta = { schema_version: 1, request_id: id, operation: 'capture', source: values.source, occurred_at: new Date().toISOString(), kind: values.kind, ...(values.project ? { project: values.project } : {}), ...(values.tool || reference ? { tool: values.tool || 'submit-input' } : {}), ...(happenedOn ? { happened_on: happenedOn } : {}),
    ...(reference ? { reference: true, reference_only: true, reference_title: values['reference-title'] } : {}) };
  // openの試行以降は、失敗してもREQ未作成と断定しない。
  attemptedId = id;
  const handle = await open(join(folder, `${id}.md`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(`---\n${JSON.stringify(meta)}\n---\n${text}`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  const dir = await open(folder, 'r'); try { await dir.sync(); } finally { await dir.close(); }
  process.stdout.write(JSON.stringify({ requestId: id, path: `Input/${id}.md`, status: '端末保存済み・同期と受付待ち' }) + '\n');
} catch {
  process.stderr.write(attemptedId
    ? `受付保存の結果が不明です。再実行せず、Input/${attemptedId}.md を確認してください。\n`
    : reference ? '今回の受付ファイルは未作成です。資料専用の受付と配布物の版・引数・文字数・秘密情報を確認してください。通常のメモでは送り直さないでください。\n'
    : '今回の受付ファイルは未作成です。Nodeの版・引数・本文・保存先を確認してください。\n');
  process.exitCode = attemptedId ? 1 : 2;
}
