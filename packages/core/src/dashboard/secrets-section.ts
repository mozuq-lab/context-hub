import { describeFindings, findSecrets, secretSettings } from '../secrets.js';
import { dateLabel } from '../views.js';
import type { HubConfig, Input } from '../types.js';
import { plain } from './shared.js';
/** HOMEに載せる、秘密情報らしい文字列を含むメモの上限。新しい順に載せる。 */
const SECRET_ROWS=10;
export function secretInputRows(config:HubConfig,inputs:Input[]):string{
 const settings=secretSettings(config);if(!settings.enabled)return'';
 const found=inputs.map(i=>({input:i,findings:findSecrets(i.text,settings)})).filter(x=>x.findings.length)
  .sort((a,b)=>Date.parse(b.input.received_at)-Date.parse(a.input.received_at)||b.input.id.localeCompare(a.input.id));
 if(!found.length)return'';
 const rows=found.slice(0,SECRET_ROWS).map(x=>`- [${x.input.id}](${x.input.path}): ${plain(describeFindings(x.findings))}（${dateLabel(x.input.received_at,config.timezone)}受信）`);
 return `\n\n## 秘密情報らしい文字列を含むメモ（${found.length}件）\nAPIキー・トークン・パスワードなどに見える文字列です。整理用のモデルと別AI向けのcontextへは伏せ字にして渡しています。原文は書き換えないため、同期先の端末とバックアップには残ります。本当に秘密の値なら、発行元で無効化・再発行してください。値はここに表示しません。${found.length>SECRET_ROWS?`新しい${SECRET_ROWS}件を載せます。全件は\`ctx doctor\`で確認できます。`:''}\n${rows.join('\n')}`;
}
