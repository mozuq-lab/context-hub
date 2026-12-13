import { clipText, listText } from '../markdown-text.js';
export const plain=listText;
export const clip=(s:string,n=120)=>clipText(s,n);
export const DAY=86_400_000;
/** HOMEの「次の一手」に載せる、プロジェクトごとの上限。全件は各NOWとアプリで確認する。 */
export const NEXT_PER_PROJECT=3;
/** HOMEの「連絡待ち」に並べる上限（頼んだ日の古い順）。全件はアプリで確認する。 */
export const WAITING_ROWS=20;
/** HOMEの「頼まれたこと」「AIに任せた」に並べる上限。全件はアプリ（AIに任せた項目はMCPのcontexthub_delegated）で確認する。 */
export const PROMISE_ROWS=20,DELEGATED_ROWS=20;
/** HOMEの「先待ち」に並べる上限（プロジェクトの最近動いた順）。全件はアプリで確認する。 */
export const BLOCKED_ROWS=20;
/** 日時から今までの日数（未来なら0）。 */
export function daysSince(iso:string,now:Date):number{return Math.max(0,Math.floor((now.getTime()-Date.parse(iso))/DAY));}
