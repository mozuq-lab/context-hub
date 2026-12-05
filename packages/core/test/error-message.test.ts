import {afterEach,expect,test} from 'vitest';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {z} from 'zod';
import {defaultConfig,loadConfig} from '../src/config.js';
import {userFacingError} from '../src/error-message.js';
const roots:string[]=[];afterEach(async()=>{await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});

test('CLIのエラーは、既知の失敗を日本語にし、パス・本文・外部のstderrは出さない',()=>{
 expect(userFacingError(new Error('infer:spawn'))).toContain('モデル実行のコマンドを起動できません');
 expect(userFacingError(new Error('infer:exit'))).toContain('モデル実行のコマンドが失敗しました');
 // 先頭が英字でも、本体が書いた日本語の文はそのまま示す。
 expect(userFacingError(new Error('frontmatter がありません'))).toBe('frontmatter がありません');
 expect(userFacingError(new Error('Vault内にsymlinkがあります'))).toBe('Vault内にsymlinkがあります');
 // オプション名・開きかっこ・数字で始まる案内文も、本体が書いた文としてそのまま示す（一般的な案内に置き換えない）。
 for(const own of ['--setか--clearのどちらかを指定してください','--from-keyと--from・--from-textは同時に指定できません','「いつかやる」の日付に先の日付は付けられません','1回にまとめる上限は1以上で指定してください','2026-plan は統合済みです','--due・--review・--repeat・--clearのいずれかを指定してください'])expect(userFacingError(new Error(own))).toBe(own);
 // 英語の語が続く文・記号だけで始まる文は、外部の例外として扱う。
 for(const foreign of ['--config requires a path: 社外秘','error: unknown option 社外秘','- 社外秘の箇条書き','「secret」is invalid','--a・b 社外秘'])expect(userFacingError(new Error(foreign))).toBe('処理に失敗しました。設定・引数とctx doctorを確認してください');
 // 外部の例外（パスを含む）や複数行は一般的な案内にする。
 expect(userFacingError(new Error("ENOENT: no such file or directory, open '/home/someone/秘密.md'"))).not.toContain('/home/someone');
 expect(userFacingError(new Error('失敗しました\n/home/someone/x'))).not.toContain('/home/someone');
 expect(userFacingError(new Error('読めません: /Users/someone/vault/x.md'))).not.toContain('/Users/someone');
 // 引数の形式の誤りは、値を出さずに項目を示す。
 const parsed=z.object({project:z.string().regex(/^[a-z]+$/)}).safeParse({project:'秘密の値'});
 const message=userFacingError(parsed.error);expect(message).toContain('project');expect(message).not.toContain('秘密の値');
});

test('設定の誤りは、値を出さずにキーの場所を示す',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ctx-config-'));roots.push(root);const path=join(root,'config.json');
 await writeFile(path,JSON.stringify({...defaultConfig(join(root,'vault'),join(root,'state')),organize:{...defaultConfig(join(root,'vault')).organize,timeoutSec:'秘密の値'},privacy:{redactSecrets:true,patterns:[{label:'x',pattern:'('}]}}));
 const error=await loadConfig(path).then(()=>undefined,(e:Error)=>e);
 expect(error?.message).toContain('organize.timeoutSec');expect(error?.message).toContain('privacy.patterns.0.pattern');expect(error?.message).not.toContain('秘密の値');
 const run=await new Promise<string>(done=>{const p=spawn(process.execPath,[resolve('packages/core/dist/cli.js'),'--config',path,'doctor'],{stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',d=>err+=d);p.on('close',()=>done(err));});
 expect(run).toContain('organize.timeoutSec');expect(run).not.toContain('秘密の値');
});
test('JSON・YAMLの解析エラーやOSのエラーは、Vaultの本文を含みうるため一般的な案内にする',async()=>{
 const parse=(text:string)=>{try{JSON.parse(text);}catch(error){return error;}};
 for(const error of [parse('{"claim":社内Wikiの合言葉はsakura2026"}'),parse('パスワードはhunter22です'),parse('{"a":1}xパスワード'),new Error('Unexpected token: 社外秘の本文'),Object.assign(new Error('権限がありません 山田の記録'),{code:'EACCES'})]){
  const message=userFacingError(error);expect(message).toBe('処理に失敗しました。設定・引数とctx doctorを確認してください');
 }
 const{parseMarkdown}=await import('../src/storage.js');let yaml:unknown;try{parseMarkdown('---\na: 1\na: 社外秘の合言葉\n---\n');}catch(error){yaml=error;}
 expect(yaml).toBeDefined();expect(userFacingError(yaml)).not.toContain('社外秘');
});
test('追加の伏せ字規則は、アプリ（Dart）で解釈できない書き方を設定の検証で拒否し、どの規則が何故だめかを示す',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ctx-config-'));roots.push(root);const path=join(root,'config.json');
 const load=async(patterns:{label:string;pattern:string}[])=>{await writeFile(path,JSON.stringify({...defaultConfig(join(root,'vault'),join(root,'state')),privacy:{redactSecrets:true,patterns}}));return loadConfig(path).then(()=>undefined,(e:Error)=>e.message);};
 // 先読み・後読み・名前付きグループ・非捕捉グループはDartも解釈できるので通す。
 expect(await load([{label:'社員番号',pattern:'(?<![A-Z])EMP-(?<num>\\d{6})(?=\\b)(?:-x)?'},{label:'後読み',pattern:'(?<=ID:)\\d+'},{label:'括弧',pattern:'\\(?i:[(?i:]'}])).toBeUndefined();
 const inline=await load([{label:'普通',pattern:'EMP-\\d{6}'},{label:'修飾子',pattern:'(?i:secret)-\\d+'}]);
 expect(inline).toContain('privacy.patterns.1.pattern');expect(inline).toContain('インライン修飾子');expect(inline).not.toContain('secret');
 expect(await load([{label:'外す修飾子',pattern:'(?-i:Key)\\d+'}])).toContain('privacy.patterns.0.pattern');
 const dup=await load([{label:'重複',pattern:'(?<n>a\\d)|(?<n>b\\d)'}]);
 expect(dup).toContain('privacy.patterns.0.pattern');expect(dup).toContain('名前付きグループ');
});
test('Objectの既定の名前と同じ文のエラーを、既知の失敗コードとして読まない',()=>{
 for(const name of ['constructor','toString','__proto__'])expect(userFacingError(new Error(name))).toBe('処理に失敗しました。設定・引数とctx doctorを確認してください');
});
