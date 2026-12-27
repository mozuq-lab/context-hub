// client-contractジョブのDartテストの結果を、実行サマリーと注釈に出す。
// 使い方: node scripts/client-contract-report.mjs <結果のJSON> <アプリのフォルダー> [公開版のタグ]
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { excludedFor } from './client-contract/excluded.mjs';
import { annotation, brief, contractReport, readDartResults } from './client-contract/report.mjs';

const [file, root, client = ''] = process.argv.slice(2);
if (!file || !root) { console.error('使い方: node scripts/client-contract-report.mjs <結果のJSON> <アプリのフォルダー> [公開版のタグ]'); process.exit(2); }
let text = '';
try { text = readFileSync(file, 'utf8'); } catch { /* 始まる前に止まった。「最後まで読めませんでした」と示す。 */ }
const label = client ? `公開版 ${client}` : '既定ブランチ', result = readDartResults(text, resolve(root));
const report = contractReport(label, result, excludedFor(client));
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
for (const t of result.failed.slice(0, 10)) console.log(annotation('error', `アプリのテスト（${label}）が今の本体と合いません`, `${t.file}「${t.name}」: ${brief(t.message)}`));
