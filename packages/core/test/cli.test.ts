import {afterEach,expect,test} from 'vitest';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {defaultConfig} from '../src/config.js';
const roots:string[]=[];afterEach(async()=>{await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});
async function setup(){const root=await mkdtemp(join(tmpdir(),'ctx-cli-'));roots.push(root);const config=join(root,'config.json');await writeFile(config,JSON.stringify(defaultConfig(join(root,'vault'),join(root,'state'))));return{root,config};}
function cli(config:string,args:string[],stdin=''):Promise<{code:number|null,out:string,err:string}>{return new Promise((done,reject)=>{const p=spawn(process.execPath,[resolve('packages/core/dist/cli.js'),'--config',config,...args],{stdio:['pipe','pipe','pipe'],env:{...process.env,CONTEXT_HUB_CONFIG:config}});let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>done({code,out,err}));p.stdin.end(stdin);});}
test('CLIでstdin原文保存・再送・検索・0件整理・doctorまでモデルなしで実行',async()=>{
 const{root,config}=await setup();expect((await cli(config,['init'])).code).toBe(0);
 const text='日本語メモ\nhttps://example.com/\n';
 const saved=await cli(config,['add','--event-id','same','--occurred-at','2026-09-14T00:00:00Z'],text);expect(saved.code).toBe(0);const id=JSON.parse(saved.out).inputId;expect(id).toMatch(/^IN-/);
 const file=(await readdir(join(root,'vault/00_inbox')))[0];expect(await readFile(join(root,'vault/00_inbox',file),'utf8')).toContain(text);
 expect(JSON.parse((await cli(config,['add','--event-id','same'],text)).out).inputId).toBe(id);
 expect((await cli(config,['find','日本語'])).out).toContain(id);
 const organized=await cli(config,['organize']);expect(organized.code).toBe(0);expect(JSON.parse(organized.out).processed).toBe(1);
 expect((await cli(config,['organize','--quiet-empty'])).out.trim()).toBe('NO_REPLY');
 expect((await cli(config,['doctor'])).code).toBe(0);
},15000);
test('不正CLI入力で保存成功を返さず、候補承認にhashを要求',async()=>{
 const{config}=await setup();await cli(config,['init']);const failed=await cli(config,['add'],'  ');expect(failed.code).not.toBe(0);expect(failed.out).not.toContain('inputId');
 const approve=await cli(config,['approve','CAN-01K5ABCDEFGHJKMNPQRSTVWXYZ']);expect(approve.code).not.toBe(0);expect(approve.err).toContain('hash');
});
test('UTF-16ファイルを文字化けのまま成功保存しない',async()=>{
 const{root,config}=await setup();await cli(config,['init']);const file=join(root,'utf16.txt');await writeFile(file,Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('日本語の要約','utf16le')]));
 const result=await cli(config,['add','--file',file]);expect(result.code).not.toBe(0);expect(result.out).not.toContain('inputId');expect(await readdir(join(root,'vault/00_inbox'))).toHaveLength(0);
});
test('organize --thinking は推論CLIへ渡り、報告されたモデルをreceiptに記録する',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ctx-cli-'));roots.push(root);const config=join(root,'config.json');const executable=join(root,'infer fixture');const argvFile=join(root,'argv.json');
 const result={segments:[],category:'idea',summary:'試すと面白そう',project_candidates:[],next_action_suggestions:[],extracted:{current:[],next:[],open:[]},knowledge_candidate:null,new_project_hint:null};
 await writeFile(executable,`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argvFile)},JSON.stringify(process.argv.slice(2)));process.stdout.write(JSON.stringify({ok:true,capability:'model.run',transport:'gateway',provider:'openai',model:'gpt-6-astra',attempts:[],outputs:[{text:${JSON.stringify(JSON.stringify(result))}}]}));\n`,{mode:0o700});
 const base=defaultConfig(join(root,'vault'),join(root,'state'));await writeFile(config,JSON.stringify({...base,organize:{...base.organize,llm:{...base.organize.llm,provider:'openclaw-infer',executable,agent:'hub'}}}));
 expect((await cli(config,['init'])).code).toBe(0);const saved=await cli(config,['add'],'いつか試すと面白そう');const id=JSON.parse(saved.out).inputId;
 expect((await cli(config,['organize','--thinking','bogus'])).code).not.toBe(0);
 const organized=await cli(config,['organize','--thinking','low','--id',id]);expect(organized.code).toBe(0);expect(JSON.parse(organized.out).processed).toBe(1);
 const argv=JSON.parse(await readFile(argvFile,'utf8'));expect(argv.slice(0,3)).toEqual(['infer','model','run']);expect(argv).toContain('--gateway');expect(argv.slice(-4)).toEqual(['--agent','hub','--thinking','low']);expect(argv).not.toContain('--model');
 const receipt=JSON.parse(await readFile(join(root,'vault/90_system/receipts',`${id}.json`),'utf8'));expect(receipt.llm).toEqual({provider:'openclaw-infer',model:'openai/gpt-6-astra',prompt_version:2});
},15000);
test('CLIで次の一手を完了にするとHOMEの次の一手からも外れる',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 expect((await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n')).code).toBe(0);
 expect((await cli(config,['cycle'])).code).toBe(0);
 const home=()=>readFile(join(root,'vault/HOME.md'),'utf8');
 expect(await home()).toContain('  - 利用者に見せる');
 const items=JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string}[];
 const resolved=await cli(config,['item','resolve','hub',items.find(i=>i.text==='利用者に見せる')!.key,'--confirm']);expect(resolved.code).toBe(0);
 expect(await home()).not.toContain('  - 利用者に見せる');
 expect(await home()).toContain('  - 名前を決める');
},15000);
test('CLIで期日を付けると保たれ、片方だけ変えられ、--clearで外せる。経緯も作り直せる',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 const key=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string}[])[0]!.key;
 expect((await cli(config,['item','schedule','hub',key])).code).not.toBe(0);
 expect((await cli(config,['item','schedule','hub',key,'--confirm'])).code).not.toBe(0);
 expect((await cli(config,['item','schedule','hub',key,'--due','2026-02-30','--confirm'])).code).not.toBe(0);
 expect(JSON.parse((await cli(config,['item','schedule','hub',key,'--due','2099-12-01','--confirm'])).out)).toMatchObject({due:'2099-12-01',review_after:null});
 expect(JSON.parse((await cli(config,['item','schedule','hub',key,'--review','2099-11-01','--confirm'])).out)).toMatchObject({due:'2099-12-01',review_after:'2099-11-01'});
 expect(JSON.parse((await cli(config,['item','list','hub'])).out)[0]).toMatchObject({due:'2099-12-01',review_after:'2099-11-01'});
 expect(JSON.parse((await cli(config,['item','schedule','hub',key,'--due','none','--confirm'])).out)).toMatchObject({due:null,review_after:'2099-11-01'});
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).toContain('見直す日まで休ませている項目: 1件');
 expect(JSON.parse((await cli(config,['item','schedule','hub',key,'--clear','--confirm'])).out)).toMatchObject({due:null,review_after:null});
 expect((await cli(config,['item','schedule','hub',key,'--clear','--due','2099-12-01','--confirm'])).code).not.toBe(0);
 const history=await cli(config,['history','hub']);expect(history.code).toBe(0);expect(JSON.parse(history.out)).toEqual([{projectId:'hub',path:'10_projects/hub/HISTORY.md',written:false}]);
 expect(await readFile(join(root,'vault/10_projects/hub/HISTORY.md'),'utf8')).toContain('# 集約ツールの経緯');
},20000);
test('CLIで引き継いだ日付の片方だけを変えても、もう片方と繰り返しを保つ',async()=>{
 const{config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 const first=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string}[])[0]!.key;
 expect((await cli(config,['item','schedule','hub',first,'--due','2099-12-01','--repeat','weekly','--confirm'])).code).toBe(0);
 // 次の作業要約で同じ次の一手が別のキーになり、日付は本文で引き継がれる（新しいキーの記録はない）。
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-31T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 const second=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;due:string|null}[]).find(i=>i.key!==first&&i.due)!;
 expect(second.due).toBe('2099-12-01');
 expect(JSON.parse((await cli(config,['item','schedule','hub',second.key,'--review','2099-11-01','--confirm'])).out)).toMatchObject({due:'2099-12-01',review_after:'2099-11-01',repeat:'毎週'});
 // 曜日の指定。平日はweekdays、曜日はコンマ区切りで、結果と一覧に同じ表示を返す。
 expect(JSON.parse((await cli(config,['item','schedule','hub',second.key,'--repeat','wed,mon,fri','--confirm'])).out)).toMatchObject({due:'2099-12-01',repeat:'毎週 月・水・金'});
 expect((JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;repeat:string|null}[]).find(i=>i.key===second.key)!.repeat).toBe('毎週 月・水・金');
 expect(JSON.parse((await cli(config,['item','schedule','hub',second.key,'--repeat','weekdays','--confirm'])).out)).toMatchObject({repeat:'平日'});
 expect((await cli(config,['item','schedule','hub',second.key,'--repeat','mon,mon','--confirm'])).code).not.toBe(0);
},20000);
test('CLIで項目を誤りとして外すと、完了とは別の欄へ移り、未解決へ戻せる',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 expect((await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n')).code).toBe(0);
 expect((await cli(config,['cycle'])).code).toBe(0);
 type Item={key:string;text:string;resolved:unknown;excluded?:{reason:string;note?:string}};
 const list=async()=>JSON.parse((await cli(config,['item','list','hub'])).out) as Item[];
 const key=(await list()).find(i=>i.text==='利用者に見せる')!.key;
 // 理由のない依頼と、知らない理由は記録しない。
 expect((await cli(config,['item','exclude','hub',key,'--confirm'])).code).not.toBe(0);
 expect((await cli(config,['item','exclude','hub',key,'--reason','unknown','--confirm'])).code).not.toBe(0);
 const excluded=await cli(config,['item','exclude','hub',key,'--reason','outdated','--note','先月で終わった話','--confirm']);expect(excluded.code).toBe(0);
 const now=()=>readFile(join(root,'vault/10_projects/hub/NOW.md'),'utf8');
 expect(await now()).toContain('# 誤りとして外した項目（本人報告）');expect(await now()).toContain('理由: もう古い（先月で終わった話）');
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).not.toContain('  - 利用者に見せる');
 const item=(await list()).find(i=>i.key===key)!;expect(item.resolved).toBeNull();expect(item.excluded).toMatchObject({reason:'outdated',note:'先月で終わった話'});
 expect((await cli(config,['item','reopen','hub',key,'--confirm'])).code).toBe(0);
 expect(await now()).not.toContain('# 誤りとして外した項目（本人報告）');expect((await list()).find(i=>i.key===key)!.excluded).toBeUndefined();
},20000);
test('CLIでバックアップを確かめると結果を記録し、復元できないときは失敗で終わる',async()=>{
 const{root,config}=await setup();const backups=join(root,'backups');await mkdir(backups);
 const settings=JSON.parse(await readFile(config,'utf8'));settings.backup={dir:backups,verifyMaxAgeDays:7};await writeFile(config,JSON.stringify(settings));
 await cli(config,['init']);expect((await cli(config,['add','--occurred-at','2026-10-30T00:00:00Z'],'バックアップを確かめるメモ\n')).code).toBe(0);
 // バックアップがまだない間は、確かめられないことを失敗として返す。
 const none=await cli(config,['backup','verify']);expect(none.code).not.toBe(0);
 // 実際のバックアップと同じく、名前の日時（日本時間）と作った時刻をそろえる。
 const stamp=(hoursAgo:number)=>{const local=new Date(Date.now()+(9-hoursAgo)*3_600_000).toISOString();return `vault-${local.slice(0,10).replaceAll('-','')}-${local.slice(11,19).replaceAll(':','')}.tar.gz`;};
 const name=stamp(1),archive=join(backups,name);
 expect(spawnSync('tar',['-czf',archive,'-C',join(root,'vault'),'.']).status).toBe(0);
 const verified=await cli(config,['backup','verify']);expect(verified.code).toBe(0);
 const result=JSON.parse(verified.out) as {check:{status:string;archive:string;restored:{inputs:number}}};
 expect(result.check).toMatchObject({status:'ok',archive:name,restored:{inputs:1}});
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).toContain('最後に確かめた復元点: ');
 const status=JSON.parse((await cli(config,['backup','status'])).out) as {restore_point:{archive:string}|null;warnings:string[]};
 expect(status.restore_point?.archive).toBe(name);expect(status.warnings).toEqual([]);
 // 途中で切れたアーカイブは復元できないと記録し、終了コードで知らせる。確かめた復元点は残す。
 const broken=join(backups,stamp(0));await writeFile(broken,(await readFile(archive)).subarray(0,200));
 const failed=await cli(config,['backup','verify']);expect(failed.code).toBe(1);expect(JSON.parse(failed.out).check.status).toBe('failed');
 expect(JSON.parse((await cli(config,['backup','status'])).out).restore_point.archive).toBe(name);
},30000);
test('CLIで本人の行動を次の一手に追加し、作業要約の次の一手を行動にできる',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 expect((await cli(config,['item','add','hub','請求書を送る'])).code).not.toBe(0);
 const added=await cli(config,['item','add','hub','請求書を送る','--confirm']);expect(added.code).toBe(0);
 expect(JSON.parse(added.out)).toMatchObject({deduped:false,projectId:'hub'});
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).toContain('  - 本人が追加: 請求書を送る');
 expect((await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n')).code).toBe(0);
 expect((await cli(config,['cycle'])).code).toBe(0);
 let items=JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string;added_by_person?:boolean;from?:unknown}[];
 expect(items.map(i=>[i.text,i.added_by_person??false])).toEqual([['本人が追加: 請求書を送る',true],['利用者に見せる',false]]);
 const ai=items.find(i=>i.text==='利用者に見せる')!;
 expect((await cli(config,['item','add','hub','--from-key',ai.key,'--confirm'])).code).toBe(0);
 items=JSON.parse((await cli(config,['item','list','hub'])).out);
 expect(items.map(i=>i.text)).toEqual(['本人が追加: 請求書を送る','本人が追加: 利用者に見せる']);
 expect(items[1]!.from).toMatchObject({text:'利用者に見せる',key:ai.key});
 expect((await cli(config,['item','add','hub','x','--from','IN-01M7WSZTS5GZJ4A16AYVW0T46Z','--confirm'])).code).not.toBe(0);
 // 未解決の項目は行動にできない。同じ受付IDの再送は重複せず、別の内容なら断る。
 expect((await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-31T00:00:00Z'],'## 未解決\n- 認証をどうするか\n')).code).toBe(0);
 expect((await cli(config,['cycle'])).code).toBe(0);
 const open=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;section:string}[]).find(i=>i.section==='open')!;
 const refused=await cli(config,['item','add','hub','--from-key',open.key,'--confirm']);expect(refused.code).not.toBe(0);expect(refused.err).toContain('未解決は行動にできません');
 const first=JSON.parse((await cli(config,['item','add','hub','見積もりを取る','--event-id','e1','--confirm'])).out);
 const again=JSON.parse((await cli(config,['item','add','hub','見積もりを取る','--event-id','e1','--confirm'])).out);
 expect(again).toMatchObject({inputId:first.inputId,deduped:true,itemKey:first.itemKey});
 expect((await cli(config,['item','add','hub','別の文面','--event-id','e1','--confirm'])).code).not.toBe(0);
 // 追加と一緒に期日と繰り返しを付ける（プロジェクト未定の定例）。効いた期日と繰り返しを結果に示す。繰り返しだけは断り、行動を保存しない。
 const routine=await cli(config,['item','add','_unassigned','ゴミを出す','--due','2026-12-01','--repeat','weekly','--event-id','routine-1','--confirm']);expect(routine.code).toBe(0);
 expect(JSON.parse(routine.out)).toMatchObject({due:'2026-12-01',repeat:'毎週',deduped:false});
 // 同じ受付IDの再送で別の期日を添えても、最初の期日のままであることが結果で分かる。
 expect(JSON.parse((await cli(config,['item','add','_unassigned','ゴミを出す','--due','2026-12-05','--event-id','routine-1','--confirm'])).out)).toMatchObject({due:'2026-12-01',repeat:'毎週',deduped:true});
 const listed=(JSON.parse((await cli(config,['item','list','_unassigned'])).out) as {key:string;due:string|null;repeat:string|null}[]).find(i=>i.key===JSON.parse(routine.out).itemKey)!;
 expect(listed).toMatchObject({due:'2026-12-01',repeat:'毎週'});
 const lone=await cli(config,['item','add','_unassigned','水をやる','--repeat','daily','--confirm']);expect(lone.code).not.toBe(0);expect(lone.err).toContain('繰り返し（--repeat）には期日（--due）が必要です');
 expect((await cli(config,['item','add','_unassigned','水をやる','--repeat','none','--confirm'])).code).not.toBe(0);
 expect((await cli(config,['item','list','_unassigned'])).out).not.toContain('水をやる');
 // noneは「繰り返しを付けない」（期日だけが付く）。
 expect(JSON.parse((await cli(config,['item','add','_unassigned','水をやる','--due','2026-12-01','--repeat','none','--confirm'])).out)).toMatchObject({due:'2026-12-01',repeat:null});
},30000);
test('CLIで人を登録・変更・外し、変更と外すには確認したハッシュを求める',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['add','--occurred-at','2026-11-10T00:00:00Z'],'田中さんと話した');await cli(config,['organize']);
 const added=await cli(config,['person','add','tanaka','--name','田中さん','--aliases','田中,Tanaka']);expect(added.code).toBe(0);expect(JSON.parse(added.out)).toMatchObject({personId:'tanaka',action:'add'});
 expect(await readFile(join(root,'vault/40_people/tanaka/SUMMARY.md'),'utf8')).toContain('田中さんと話した');
 expect((await cli(config,['person','show','tanaka'])).out).toContain('記録 1件');
 const listed=JSON.parse((await cli(config,['person','list'])).out);expect(listed.people[0]).toMatchObject({id:'tanaka',aliases:['田中','Tanaka']});
 expect((await cli(config,['person','edit','tanaka','--remove-alias','Tanaka','--confirm'])).code).not.toBe(0);
 expect((await cli(config,['person','edit','tanaka','--remove-alias','Tanaka','--hash',listed.people[0].hash,'--confirm'])).code).toBe(0);
 // 呼び名が多くても変更できる（受付IDの長さの上限を超えない）。
 const many=Array.from({length:20},(_,i)=>`呼び名${'あ'.repeat(20)}${i}`);
 const hash1=JSON.parse((await cli(config,['person','list'])).out).people[0].hash;
 expect((await cli(config,['person','edit','tanaka',...many.flatMap(a=>['--add-alias',a]),'--remove-alias','田中','--hash',hash1,'--confirm'])).code).toBe(0);
 expect(JSON.parse((await cli(config,['person','list'])).out).people[0].aliases).toHaveLength(20);
 const hash2=JSON.parse((await cli(config,['person','list'])).out).people[0].hash;
 expect((await cli(config,['person','remove','tanaka','--hash',hash2,'--confirm'])).code).toBe(0);
 expect(JSON.parse((await cli(config,['person','list'])).out).people).toEqual([]);
 expect(await readdir(join(root,'vault/40_people/tanaka')).catch(()=>[])).toEqual([]);
},20000);
test('CLIで変更を元へ戻した後に同じ変更をもう一度すると、前の操作の重複にせず、もう一度変える',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 const json=async(args:string[])=>{const r=await cli(config,args);expect(r.code,`${args.join(' ')}: ${r.err}`).toBe(0);return JSON.parse(r.out);};
 // 人: 呼び名を足す→外す→もう一度足す。定義が同じhashへ戻っても、3回目は別の操作として記録する。
 await json(['person','add','tanaka','--name','田中さん']);
 const person=async()=>(await json(['person','list'])).people[0] as {hash:string;aliases:string[]};
 const first=await person();
 expect((await json(['person','edit','tanaka','--add-alias','タナカ','--hash',first.hash,'--confirm'])).deduped).not.toBe(true);
 await json(['person','edit','tanaka','--remove-alias','タナカ','--hash',(await person()).hash,'--confirm']);
 expect((await person()).hash).toBe(first.hash);
 expect((await json(['person','edit','tanaka','--add-alias','タナカ','--hash',first.hash,'--confirm'])).deduped).not.toBe(true);
 expect((await person()).aliases).toEqual(['タナカ']);
 // 外す→同じ内容で登録し直す→もう一度外す。
 const kept=await person();
 await json(['person','remove','tanaka','--hash',kept.hash,'--confirm']);
 await json(['person','add','tanaka','--name','田中さん','--aliases','タナカ']);
 expect((await person()).hash).toBe(kept.hash);
 expect((await json(['person','remove','tanaka','--hash',kept.hash,'--confirm'])).deduped).not.toBe(true);
 expect((await json(['person','list'])).people).toEqual([]);

 // プロジェクトの領域: 付ける→外す→付け直す。
 await json(['project','add','hub','--title','集約ツール']);
 const project=async()=>(await json(['project','list'])).find((p:{id:string})=>p.id==='hub') as {hash:string;area?:string;title:string};
 const bare=await project();
 await json(['project','area','hub','--set','仕事','--hash',bare.hash,'--confirm']);
 await json(['project','area','hub','--clear','--hash',(await project()).hash,'--confirm']);
 expect((await project()).hash).toBe(bare.hash);
 expect((await json(['project','area','hub','--set','仕事','--hash',bare.hash,'--confirm'])).deduped).not.toBe(true);
 expect((await project()).area).toBe('仕事');
 expect(await readdir(join(root,'vault/90_system/project-areas'))).toHaveLength(3);
 // プロジェクトの名前: 変える→戻す→もう一度変える。
 const named=await project();
 await json(['project','edit','hub','--title','集約の道具','--hash',named.hash,'--confirm']);
 await json(['project','edit','hub','--title','集約ツール','--hash',(await project()).hash,'--confirm']);
 expect((await project()).hash).toBe(named.hash);
 expect((await json(['project','edit','hub','--title','集約の道具','--hash',named.hash,'--confirm'])).deduped).not.toBe(true);
 expect((await project()).title).toBe('集約の道具');
},60000);

test('CLIの受付IDは、同じ確認内容の再実行では最後の記録のIDを使い、前の版が記録した形も回復として扱う',async()=>{
 const{cliEventId}=await import('../src/cli-shared.js');
 const base='cli:hub:'+'a'.repeat(64)+':area:仕事';
 const fresh=cliEventId(base,[]);
 expect(fresh).toMatch(/^cli:[0-9a-f]{64}$/);
 // 記録の後に止まった操作の再実行は、同じ受付ID（回復）。
 const r1={id:'PAREA-1',source:'cli',source_event_id:fresh};
 expect(cliEventId(base,[r1])).toBe(fresh);
 // 別の変更（元へ戻す）の後は、同じ確認内容でも別の受付ID。
 const back=cliEventId('cli:hub:'+'b'.repeat(64)+':area:',[r1]),r2={id:'PAREA-2',source:'cli',source_event_id:back};
 const again=cliEventId(base,[r1,r2]);
 expect(again).not.toBe(fresh);
 expect(cliEventId(base,[r1,r2,{id:'PAREA-3',source:'cli',source_event_id:again}])).toBe(again);
 // 前の版が確認内容だけで作った受付IDの記録も、同じ確認内容の再実行なら回復として扱う。端末の記録の後は別の操作。
 expect(cliEventId(base,[{id:'PAREA-0',source:'cli',source_event_id:base}])).toBe(base);
 expect(cliEventId(base,[{id:'PAREA-0',source:'flutter',source_event_id:base}])).not.toBe(base);
 // 受付IDの長さの上限（200文字）を超えない。
 expect(cliEventId('cli:'+'x'.repeat(400),[]).length).toBeLessThan(200);
});

test('CLIで連絡待ちの印を付けるとHOMEの次の一手から外れて連絡待ちにまとまり、--clearで外せる',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 const key=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string}[]).find(i=>i.text==='利用者に見せる')!.key;
 const home=()=>readFile(join(root,'vault/HOME.md'),'utf8');
 expect((await cli(config,['item','wait','hub',key])).code).not.toBe(0);
 expect((await cli(config,['item','wait','hub',key,'--since','2026-02-30','--confirm'])).code).not.toBe(0);
 expect((await cli(config,['item','wait','hub',key,'--clear','--who','山田さん','--confirm'])).code).not.toBe(0);
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--who','山田さん','--since','2026-11-01','--confirm'])).out)).toMatchObject({waiting:{who:'山田さん',since:'2026-11-01'},deduped:false});
 // 同じ内容をもう一度送ると、記録後の停止からの回復として同じ受付IDで受け付ける。
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--who','山田さん','--since','2026-11-01','--confirm'])).out)).toMatchObject({deduped:true});
 expect(JSON.parse((await cli(config,['item','list','hub'])).out).find((i:{key:string})=>i.key===key).waiting).toMatchObject({who:'山田さん',since:'2026-11-01'});
 // 相手だけ変えても頼んだ日は今のまま（待った日数を数え直さない）。--no-whoで相手だけ外せる。
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--who','佐藤さん','--confirm'])).out)).toMatchObject({waiting:{who:'佐藤さん',since:'2026-11-01'},deduped:false});
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--no-who','--confirm'])).out).waiting).toEqual({since:'2026-11-01'});
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--who','山田さん','--confirm'])).out)).toMatchObject({waiting:{who:'山田さん',since:'2026-11-01'},deduped:false});
 expect(await home()).not.toContain('  - 利用者に見せる');
 expect(await home()).toContain('次の一手: 利用者に見せる（相手: 山田さん・2026-11-01から');
 expect(await readFile(join(root,'vault/10_projects/hub/NOW.md'),'utf8')).not.toContain('山田');
 expect(JSON.parse((await cli(config,['item','wait','hub',key,'--clear','--confirm'])).out)).toMatchObject({waiting:null});
 expect(await home()).toContain('  - 利用者に見せる');
 expect(await home()).not.toContain('## 連絡待ち');
},20000);
test('CLIで項目を「次に話すこと」にすると人の画面にまとまり、同じ指定は断り、記録後の停止からは同じ指定で回復する',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 expect((await cli(config,['person','add','tanaka','--name','田中さん'])).code).toBe(0);
 const key=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string}[]).find(i=>i.text==='利用者に見せる')!.key;
 const listed=async()=>JSON.parse((await cli(config,['item','list','hub'])).out).find((i:{key:string})=>i.key===key).agenda;
 expect((await cli(config,['item','agenda','hub',key,'--person','sato','--confirm'])).code).not.toBe(0);
 expect(JSON.parse((await cli(config,['item','agenda','hub',key,'--person','tanaka','--confirm'])).out)).toMatchObject({person:'tanaka',deduped:false});
 expect(await listed()).toMatchObject({person:'tanaka'});
 expect(await readFile(join(root,'vault/40_people/tanaka/SUMMARY.md'),'utf8')).toContain('## 次に話すこと（1件）');
 expect(await readFile(join(root,'vault/10_projects/hub/NOW.md'),'utf8')).not.toContain('tanaka');
 // 今と同じ相手を重ねて指定すると、理由を示して断る。
 const again=await cli(config,['item','agenda','hub',key,'--person','tanaka','--confirm']);
 expect(again.code).not.toBe(0);expect(again.err).toContain('既に同じ相手');
 // 記録した後、項目一覧を作り直す前に止まったときは、同じ指定で再生成だけを行う（記録は増やさない）。
 const itemsPath=join(root,'vault/90_system/now-items/hub.json'),items=JSON.parse(await readFile(itemsPath,'utf8'));
 for(const i of items.items)delete i.agenda;
 await writeFile(itemsPath,JSON.stringify(items,null,2)+'\n');
 expect(JSON.parse((await cli(config,['item','agenda','hub',key,'--person','tanaka','--confirm'])).out)).toMatchObject({deduped:true});
 expect(await listed()).toMatchObject({person:'tanaka'});
 expect(await readdir(join(root,'vault/90_system/item-agendas'))).toHaveLength(1);
 expect(JSON.parse((await cli(config,['item','agenda','hub',key,'--clear','--confirm'])).out)).toMatchObject({person:null,deduped:false});
 expect(await listed()).toBeNull();
 expect((await cli(config,['item','agenda','hub',key,'--clear','--confirm'])).code).not.toBe(0);
},20000);
test('CLIで項目を「いつかやる」へ移すとHOMEの次の一手から外れ、そのまま・戻すができ、休止中のプロジェクトも一覧に並ぶ',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 await cli(config,['project','add','old','--title','昔の企画']);
 await cli(config,['add','--kind','work-summary','--project','hub','--tool','codex','--occurred-at','2026-10-30T00:00:00Z'],'## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n');
 expect((await cli(config,['cycle'])).code).toBe(0);
 const key=(JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string}[]).find(i=>i.text==='利用者に見せる')!.key;
 const home=()=>readFile(join(root,'vault/HOME.md'),'utf8');
 expect((await cli(config,['item','someday','hub',key])).code).not.toBe(0);
 expect((await cli(config,['item','someday','hub',key,'--keep','--confirm'])).code).not.toBe(0);
 expect((await cli(config,['item','someday','hub',key,'--keep','--clear','--confirm'])).code).not.toBe(0);
 const moved=JSON.parse((await cli(config,['item','someday','hub',key,'--confirm'])).out);
 expect(moved).toMatchObject({deduped:false,someday:{since:expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)}});
 // 同じ内容をもう一度送ると、記録後の停止からの回復として同じ受付IDで受け付ける。
 expect(JSON.parse((await cli(config,['item','someday','hub',key,'--confirm'])).out)).toMatchObject({deduped:true});
 expect(JSON.parse((await cli(config,['item','list','hub'])).out).find((i:{key:string})=>i.key===key).someday).toMatchObject({since:moved.someday.since});
 expect(await home()).not.toContain('  - 利用者に見せる');
 expect(await home()).toContain('## いつかやる（1件）');
 expect(await readFile(join(root,'vault/10_projects/hub/NOW.md'),'utf8')).toContain('利用者に見せる');
 expect(JSON.parse((await cli(config,['item','someday','hub',key,'--keep','--confirm'])).out)).toMatchObject({someday:{since:moved.someday.since,reviewed:moved.someday.since}});
 const hash=JSON.parse((await cli(config,['project','list'])).out).find((p:{id:string})=>p.id==='old').hash;
 expect((await cli(config,['someday','keep-project','old','--confirm'])).code).not.toBe(0);
 expect((await cli(config,['project','status','old','--set','paused','--hash',hash,'--confirm'])).code).toBe(0);
 expect((await cli(config,['someday','keep-project','old','--confirm'])).code).toBe(0);
 const listed=JSON.parse((await cli(config,['someday','list'])).out) as {kind:string;stale:boolean}[];
 expect(listed.map(e=>e.kind)).toEqual(['item','project']);
 expect(listed.every(e=>e.stale===false)).toBe(true);
 // 再開を考える日。同じ日に再開・休止し直した後の同じ指定は、前の休止の間の見直しの再送にしない。
 const resumeOn=async()=>(JSON.parse((await cli(config,['someday','list'])).out) as {kind:string;resume_on?:string}[]).find(e=>e.kind==='project')!.resume_on;
 const setStatus=async(status:string)=>{const h=JSON.parse((await cli(config,['project','list'])).out).find((p:{id:string})=>p.id==='old').hash;expect((await cli(config,['project','status','old','--set',status,'--hash',h,'--confirm'])).code).toBe(0);};
 expect(JSON.parse((await cli(config,['someday','keep-project','old','--resume-on','3m','--confirm'])).out)).toMatchObject({deduped:false});
 expect(JSON.parse((await cli(config,['someday','keep-project','old','--resume-on','3m','--confirm'])).out)).toMatchObject({deduped:true});
 const resume=await resumeOn();expect(resume).toMatch(/^\d{4}-\d{2}-\d{2}$/);
 await setStatus('active');await setStatus('paused');
 expect(await resumeOn()).toBeUndefined();
 expect(JSON.parse((await cli(config,['someday','keep-project','old','--resume-on','3m','--confirm'])).out)).toMatchObject({deduped:false});
 expect(await resumeOn()).toBe(resume);
 expect((await cli(config,['someday','idea','IDEA-00000000000000000000000000','bogus','--confirm'])).code).not.toBe(0);
 expect(JSON.parse((await cli(config,['item','someday','hub',key,'--clear','--confirm'])).out)).toMatchObject({someday:null});
 expect(await home()).toContain('  - 利用者に見せる');
},60000);
test('CLIで週次レビューの点検の一覧を確かめ、本人の確認付きで見直したと記録するとHOMEとふりかえりに日付が出る',async()=>{
 const{root,config}=await setup();await cli(config,['init']);
 await cli(config,['project','add','hub','--title','集約ツール']);
 expect((await cli(config,['cycle'])).code).toBe(0);
 const shown=JSON.parse((await cli(config,['weekly-review','show'])).out);
 expect(shown).toMatchObject({last_review:null,days_since_last_review:null,projects:[{project_id:'hub',next:0}]});
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).toContain('週次レビュー: まだ見直した記録がありません');
 expect((await cli(config,['weekly-review','done'])).code).not.toBe(0);
 expect((await cli(config,['weekly-review','done','--on','2999-01-01','--confirm'])).code).not.toBe(0);
 const done=JSON.parse((await cli(config,['weekly-review','done','--confirm'])).out);
 expect(done).toMatchObject({deduped:false,weeklyReviewId:expect.stringMatching(/^WRV-/)});
 expect(JSON.parse((await cli(config,['weekly-review','done','--confirm'])).out)).toMatchObject({weeklyReviewId:done.weeklyReviewId,deduped:true});
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).toContain(`週次レビュー: 最後に見直したのは${done.on}（今日）。`);
 expect(await readFile(join(root,'vault/REVIEW.md'),'utf8')).toContain(`最後に見直した日: ${done.on}（今日）`);
 expect(JSON.parse((await cli(config,['weekly-review','show'])).out)).toMatchObject({last_review:{id:done.weeklyReviewId},days_since_last_review:0});
},30000);
test('CLIで本人が追加した行動をプロジェクトへ移し、確認なしでは移さない',async()=>{
 const{config}=await setup();await cli(config,['init']);expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 const added=JSON.parse((await cli(config,['item','add','_unassigned','見積もりを頼む','--confirm'])).out) as {itemKey:string};
 expect((await cli(config,['item','move','_unassigned',added.itemKey,'hub'])).code).not.toBe(0);
 const moved=await cli(config,['item','move','_unassigned',added.itemKey,'hub','--event-id','m1','--confirm']);expect(moved.code).toBe(0);
 const result=JSON.parse(moved.out) as {projectId:string;itemKey:string};expect(result.projectId).toBe('hub');
 expect((JSON.parse((await cli(config,['item','list','hub'])).out) as {key:string;text:string}[]).map(i=>[i.key,i.text])).toEqual([[result.itemKey,'本人が追加: 見積もりを頼む']]);
 expect(JSON.parse((await cli(config,['item','list','_unassigned'])).out)).toEqual([]);
},15000);
test('ファイルだけを添えたメモはCLIからの入力として記録し、試し実行は整理の予定を出し、候補を作るとHOMEをすぐ作り直す',async()=>{
 const{root,config}=await setup();expect((await cli(config,['init'])).code).toBe(0);
 await writeFile(join(root,'memo.pdf'),'%PDF-1.4 test');
 const saved=await cli(config,['add','--attach',join(root,'memo.pdf')]);expect(saved.code,saved.err).toBe(0);
 const file=(await readdir(join(root,'vault/00_inbox')))[0]!;expect(await readFile(join(root,'vault/00_inbox',file),'utf8')).toMatch(/^source: cli$/m);
 const planned=await cli(config,['organize','--dry-run','--quiet-empty']);expect(planned.out.trim()).not.toBe('NO_REPLY');expect(JSON.parse(planned.out).inputIds).toHaveLength(1);
 await cli(config,['cycle']);const before=await readFile(join(root,'vault/HOME.md'),'utf8');
 const proposed=await cli(config,['propose','会議は30分で切り上げる','--kind','decision']);expect(proposed.code,proposed.err).toBe(0);
 expect(await readFile(join(root,'vault/HOME.md'),'utf8')).not.toBe(before);
},20000);
test('ctx policies --cwd は、見つからない作業フォルダー対応の警告を添える',async()=>{
 const{root,config}=await setup();const base=JSON.parse(await readFile(config,'utf8'));
 await mkdir(join(root,'work'));await writeFile(config,JSON.stringify({...base,policy:{...base.policy,projectRoots:[{path:join(root,'消したリポジトリ'),projectId:'one'}]}}));
 expect((await cli(config,['init'])).code).toBe(0);
 const result=await cli(config,['policies','--cwd',join(root,'work')]);expect(result.code,result.err).toBe(0);
 expect(result.out).toContain('見つからない作業フォルダー');expect(result.out).not.toContain('消したリポジトリ');
},15000);
test('ctx add --workedは項目ごとに繰り返し、本文を後ろに書いても本文として読む',async()=>{
 const{config}=await setup();expect((await cli(config,['init'])).code).toBe(0);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 const key='a'.repeat(64),other='b'.repeat(64);
 const saved=await cli(config,['add','--kind','work-summary','--project','hub','--worked',key,'--worked',`${other}:done:見積もりを送った`,'## 現在地\n- [確認済み] 見積もりを送った']);
 expect(saved.code,saved.err).toBe(0);
 const id=JSON.parse(saved.out).inputId;
 const{readInputs}=await import('../src/capture.js');const{loadConfig}=await import('../src/config.js');
 const input=(await readInputs(await loadConfig(config))).find(i=>i.id===id)!;
 expect(input.text).toContain('見積もりを送った');
 expect(input.worked_items).toEqual([{key,state:'progressed'},{key:other,state:'maybe-done',quote:'見積もりを送った'}]);
});
test('CLIでキーワードの候補を見て、確認した本人だけが「候補にしない」を選べる（同じ引数の再実行は同じ記録）',async()=>{
 const{config}=await setup();await cli(config,['init']);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 for(const text of ['Syncthingの受付を直す','Syncthingを入れ直す','Syncthingの競合を消す'])expect((await cli(config,['add','--project','hub'],text)).code).toBe(0);
 const listed=JSON.parse((await cli(config,['project','keyword-hints','hub'])).out);
 expect(listed).toMatchObject({project_id:'hub',hintless:3,hints:[{term:'Syncthing',memos:3,others:0}]});
 const refused=await cli(config,['project','keyword-hints','hub','--dismiss','Syncthing']);expect(refused.code).not.toBe(0);expect(refused.err).toContain('--confirm');
 const first=await cli(config,['project','keyword-hints','hub','--dismiss','Syncthing','--confirm']);expect(first.code).toBe(0);
 const again=await cli(config,['project','keyword-hints','hub','--dismiss','Syncthing','--confirm']);
 expect(JSON.parse(again.out)).toMatchObject({dismissalId:JSON.parse(first.out).dismissalId,deduped:true});
 expect(JSON.parse((await cli(config,['project','keyword-hints','hub'])).out)).toEqual({project_id:'hub',title:'集約ツール',hints:[]});
 expect((await cli(config,['project','keyword-hints','nope'])).code).not.toBe(0);
},20000);
test('CLIでやらないことを足して外し、連絡待ちの「返事が来たかも」を見て、確認した本人だけが「違う」を選べる',async()=>{
 const{config}=await setup();await cli(config,['init']);
 expect((await cli(config,['project','add','hub','--title','集約ツール'])).code).toBe(0);
 const project=async()=>JSON.parse((await cli(config,['project','list'])).out).find((p:{id:string})=>p.id==='hub') as {hash:string;not_doing?:string[]};
 const added=await cli(config,['project','edit','hub','--add-not-doing','iOS版は作らない — 端末がない','--add-not-doing','・Windows版は作らない','--hash',(await project()).hash,'--confirm']);
 expect(added.code).toBe(0);expect((await project()).not_doing).toEqual(['iOS版は作らない — 端末がない','Windows版は作らない']);
 const missing=await cli(config,['project','edit','hub','--remove-not-doing','Linux版は作らない','--hash',(await project()).hash,'--confirm']);expect(missing.code).not.toBe(0);
 expect((await cli(config,['project','edit','hub','--remove-not-doing','- Windows版は作らない','--hash',(await project()).hash,'--confirm'])).code).toBe(0);
 expect((await project()).not_doing).toEqual(['iOS版は作らない — 端末がない']);
 const item=JSON.parse((await cli(config,['item','add','hub','見積もりを田中さんに頼む','--confirm'])).out) as {itemKey:string};
 expect((await cli(config,['item','wait','hub',item.itemKey,'--who','田中さん','--since','2026-01-05','--confirm'])).code).toBe(0);
 const memo=JSON.parse((await cli(config,['add','--occurred-at','2026-01-10T00:00:00Z'],'田中さんから見積もりが届いた')).out).inputId as string;
 expect(JSON.parse((await cli(config,['item','wait-reply','list'])).out)).toEqual([expect.objectContaining({project_id:'hub',item_key:item.itemKey,input_id:memo})]);
 const refused=await cli(config,['item','wait-reply','dismiss','hub',item.itemKey,'--input',memo]);expect(refused.code).not.toBe(0);expect(refused.err).toContain('--confirm');
 const first=await cli(config,['item','wait-reply','dismiss','hub',item.itemKey,'--input',memo,'--confirm']);expect(first.code).toBe(0);
 expect(JSON.parse((await cli(config,['item','wait-reply','dismiss','hub',item.itemKey,'--input',memo,'--confirm'])).out)).toMatchObject({dismissalId:JSON.parse(first.out).dismissalId,deduped:true});
 expect(JSON.parse((await cli(config,['item','wait-reply','list'])).out)).toEqual([]);
},20000);
