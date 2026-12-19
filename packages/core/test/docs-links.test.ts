import { expect, test } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { Command } from 'commander';
import { createProgram } from '../src/cli-program.js';

/**
 * README・docs・examplesのMarkdownについて、相対リンクの先・見出しへのリンク・CLIの書き方が今の本体と合っているかを確かめる。
 * 見出しの名前を変えた・節を移した・オプション名を変えたときに、文書のリンクや例が黙って古くならないようにする。
 * Markdownのパーサーは使わず、行単位で読む。意図して古い書き方を残す行は、行末に`<!-- docs-check: skip -->`を書けば除ける。
 */
const root = resolve(import.meta.dirname, '../../..');
const skipMark = '<!-- docs-check: skip -->';

/** 確かめる文書。生成物のスナップショットや依存の中は含めない。 */
function documents(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = join(dir, name);
      if (statSync(join(root, path)).isDirectory()) { if (name !== 'node_modules') walk(path); }
      else if (name.endsWith('.md')) out.push(path);
    }
  };
  for (const file of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md']) if (existsSync(join(root, file))) out.push(file);
  for (const dir of ['docs', 'examples']) walk(dir);
  for (const pkg of readdirSync(join(root, 'packages')).sort()) if (existsSync(join(root, 'packages', pkg, 'README.md'))) out.push(join('packages', pkg, 'README.md'));
  return out;
}

interface Line { text: string; line: number; fenced: boolean }
/** 行ごとに、コードブロックの中かどうかを添える。行頭（字下げ可）の```・~~~だけをフェンスとして数え、文中の```は数えない。 */
function scanLines(source: string): Line[] {
  const out: Line[] = [];
  let fence: string | undefined;
  source.split(/\r?\n/).forEach((text, i) => {
    const m = text.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) { fence = m[1]; out.push({ text, line: i + 1, fenced: true }); return; }
      if (m[1]![0] === fence[0] && m[1]!.length >= fence.length && !text.trim().slice(m[1]!.length).trim()) { fence = undefined; out.push({ text, line: i + 1, fenced: true }); return; }
    }
    out.push({ text, line: i + 1, fenced: fence !== undefined });
  });
  return out;
}

/** 見出しの文から、GitHubと同じ規則でアンカーを作る（小文字にし、文字・数字・空白・`_`・`-`以外を除き、空白を`-`にする）。 */
function slugify(heading: string): string {
  const text = heading
    .replace(/<[^>]+>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*~]/g, '')
    .trim();
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

/** 文書の見出しのアンカー。同じ名前の見出しには`-1`・`-2`の連番が付く。コードブロック内の`#`は見出しに数えない。 */
function anchors(source: string): Set<string> {
  const seen = new Map<string, number>(), out = new Set<string>();
  for (const { text, fenced } of scanLines(source)) {
    if (fenced) continue;
    const m = text.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+\s*)?$/);
    if (!m) continue;
    const base = slugify(m[1]!), n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
    // 明示的なアンカー（<a id="…"> / <a name="…">）も飛び先になる。
  }
  for (const m of source.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) out.add(m[1]!);
  return out;
}

/** 文中の`code`を除いた行（コードの中の`[x](y)`をリンクとして読まない）。 */
const withoutCode = (text: string) => text.replace(/(`+)[\s\S]*?\1/g, m => ' '.repeat(m.length));

interface Problem { at: string; message: string }

/** 近い見出しの候補（直す場所がすぐ分かるように）。共通する文字の多い順に3件。 */
function nearby(target: string, candidates: Set<string>): string {
  const chars = new Set(Array.from(target));
  const scored = [...candidates].map(c => ({ c, score: Array.from(new Set(Array.from(c))).filter(x => chars.has(x)).length / Math.max(Array.from(c).length, Array.from(target).length) }))
    .filter(x => x.score > 0.3).sort((a, b) => b.score - a.score || a.c.localeCompare(b.c)).slice(0, 3);
  return scored.length ? `（近い見出し: ${scored.map(x => `#${x.c}`).join('、')}）` : '';
}

function checkLinks(files: string[]): Problem[] {
  const problems: Problem[] = [], cache = new Map<string, Set<string>>();
  const anchorsOf = (path: string) => {
    if (!cache.has(path)) cache.set(path, anchors(readFileSync(join(root, path), 'utf8')));
    return cache.get(path)!;
  };
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const { text, line, fenced } of scanLines(source)) {
      if (fenced || text.includes(skipMark)) continue;
      for (const m of withoutCode(text).matchAll(/!?\[(?:[^\]]|\\\])*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
        const href = m[1]!;
        if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) continue; // 外部のURL・mailtoは確かめない
        const [rawPath, rawHash] = href.split('#', 2) as [string, string | undefined];
        const path = decodeURIComponent(rawPath!);
        const target = path ? relative(root, resolve(join(root, dirname(file)), path)) : file;
        const at = `${file}:${line}`;
        if (target.startsWith('..')) { problems.push({ at, message: `リンク ${href} がリポジトリの外を指しています` }); continue; }
        if (!existsSync(join(root, target))) { problems.push({ at, message: `リンク ${href} の先（${target}）がありません` }); continue; }
        if (rawHash === undefined || !target.endsWith('.md')) continue;
        const hash = decodeURIComponent(rawHash), known = anchorsOf(target);
        if (!known.has(hash)) problems.push({ at, message: `リンク ${href} の見出し #${hash} が ${target} にありません${nearby(hash, known)}` });
      }
    }
  }
  return problems;
}

/** シェルの書き方を語に分ける（引用符の中の空白・`#`はそのまま、引用符の外の`#`から後はコメント）。 */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let word = '', quote: string | undefined, has = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) { if (ch === quote) quote = undefined; else word += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has) words.push(word); word = ''; has = false; continue; }
    if (ch === '#' && !has) break;
    // パイプ・リダイレクト・つなぎの後は別のコマンド（`<project-id>`のような置き換える値の`>`は語の一部）。
    if (ch === '|' || ch === ';' || (ch === '>' && !word.startsWith('<')) || (ch === '&' && text[i + 1] === '&')) break;
    word += ch; has = true;
  }
  if (has) words.push(word);
  return words;
}

const optionNames = (command: Command) => new Set(command.options.flatMap(o => [o.long, o.short].filter((x): x is string => !!x)));
/** 置き換える値（`<project-id>`・`IN-...`・`…`）は引数として扱い、確かめない。 */
const placeholder = (word: string) => /^<.*>$/.test(word) || /[…]|\.\.\./.test(word);

/** ctxに続く語（グローバルオプション・コマンド・サブコマンド・オプション）が、本体のCLIの定義にあるか。問題の文（無ければundefined）。 */
function checkInvocation(program: Command, words: string[]): string | undefined {
  const globals = optionNames(program);
  let i = 0;
  // グローバルオプション（--config <path> など）。値を取るものは次の語も読み飛ばす。
  while (i < words.length && words[i]!.startsWith('-')) {
    const name = words[i]!.split('=')[0]!;
    if (name === '--help' || name === '-h' || name === '--version' || name === '-V') return undefined;
    const option = program.options.find(o => o.long === name || o.short === name);
    if (!option) return `${name} は ctx のオプションにありません`;
    i += (option.required || option.optional) && !words[i]!.includes('=') ? 2 : 1;
  }
  let command = program;
  const path = ['ctx'];
  // コマンド・サブコマンドの名前。子のあるコマンドでは、次の語が子の名前（か別名）でなければならない。
  while (command.commands.length && i < words.length && !words[i]!.startsWith('-')) {
    const word = words[i]!;
    if (placeholder(word)) return undefined; // `ctx <コマンド>`のような書き方は確かめない
    const sub = command.commands.find(c => c.name() === word || c.aliases().includes(word));
    if (!sub) return `${[...path, word].join(' ')} というコマンドはありません（${path.join(' ')} のコマンド: ${command.commands.map(c => c.name()).join(', ')}）`;
    command = sub; path.push(word); i++;
  }
  if (command === program && i >= words.length) return undefined;
  const known = optionNames(command);
  for (const word of words.slice(i)) {
    if (!word.startsWith('-') || word === '-' || word === '--' || /^-\d/.test(word)) continue;
    const name = word.split('=')[0]!;
    if (name === '--help' || name === '-h') continue;
    if (!known.has(name)) return `${path.join(' ')} に ${name} というオプションはありません`;
  }
  return undefined;
}

interface Invocation { at: string; text: string; words: string[] }
/** コードブロックの`cli.js …`の行（行末の`\`で続く行をつなぐ）と、文中の`` `ctx …` ``。 */
function invocations(files: string[]): Invocation[] {
  const out: Invocation[] = [];
  for (const file of files) {
    const lines = scanLines(readFileSync(join(root, file), 'utf8'));
    for (let n = 0; n < lines.length; n++) {
      const { text, line, fenced } = lines[n]!;
      if (text.includes(skipMark)) continue;
      if (fenced) {
        let joined = text;
        while (/\\\s*$/.test(joined) && n + 1 < lines.length && lines[n + 1]!.fenced) joined = joined.replace(/\\\s*$/, ' ') + lines[++n]!.text;
        const m = joined.match(/(?:^|\s)(?:node\s+\S*cli\.js|npm\s+run\s+ctx\s+--)(\s.*|$)/);
        if (m && !joined.includes(skipMark)) out.push({ at: `${file}:${line}`, text: joined.trim(), words: shellWords(m[1]!) });
        continue;
      }
      for (const m of text.matchAll(/`ctx(\s[^`]*)?`/g)) out.push({ at: `${file}:${line}`, text: m[0], words: shellWords(m[1] ?? '') });
    }
  }
  return out;
}

const report = (problems: Problem[]) => problems.map(p => `${p.at}: ${p.message}`).join('\n');

test('文書の相対リンクの先のファイルと、見出しへのリンク（#…）がある', () => {
  const files = documents();
  expect(files).toContain('README.md');
  expect(files.some(f => f.startsWith('docs/'))).toBe(true);
  expect(report(checkLinks(files))).toBe('');
});

test('文書のCLIの書き方（コマンド・サブコマンド・オプション）が本体のCLIの定義にある', () => {
  const program = createProgram(), found = invocations(documents());
  // 書き方が見つからなくなった（読み方が壊れた）ときに、確かめたつもりで何も見ていない状態を避ける。
  expect(found.length).toBeGreaterThan(100);
  const problems = found.flatMap(i => { const message = checkInvocation(program, i.words); return message ? [{ at: i.at, message: `${message}: ${i.text}` }] : []; });
  expect(report(problems)).toBe('');
});

test('見出しのアンカーはGitHubと同じ規則で作る', () => {
  expect(slugify('名前・別名・キーワードの手入れ')).toBe('名前別名キーワードの手入れ');
  expect(slugify('経緯（`HISTORY.md`）')).toBe('経緯historymd');
  expect(slugify('Step 1: [Install](https://example.com) the CLI')).toBe('step-1-install-the-cli');
  expect(slugify('  ふりかえり  ')).toBe('ふりかえり');
  expect([...anchors('# A\n## A\n```\n# A\n```\n### A\n')]).toEqual(['a', 'a-1', 'a-2']);
  expect([...anchors('   ```sh\n# コメント\n   ```\n## 本当の見出し ##\n')]).toEqual(['本当の見出し']);
  expect([...anchors('文中の```は```フェンスではない\n# 見出し\n')]).toEqual(['見出し']);
});

test('CLIの書き方の読み方: 引用符・コメント・置き換える値・子のあるコマンド', () => {
  const program = createProgram();
  expect(shellWords('--config "<設定 ファイル>" find "a # b" --tag x # コメント')).toEqual(['--config', '<設定 ファイル>', 'find', 'a # b', '--tag', 'x']);
  expect(checkInvocation(program, shellWords('--config "<c>" find --project p --kind memo'))).toBeUndefined();
  expect(checkInvocation(program, shellWords('--config "<c>" item schedule <project> <key> --due 2026-12-01 --confirm'))).toBeUndefined();
  expect(checkInvocation(program, shellWords('--config "<c>" find --no-such-option'))).toMatch(/--no-such-option/);
  expect(checkInvocation(program, shellWords('--config "<c>" item no-such-sub'))).toMatch(/ctx item no-such-sub というコマンドはありません/);
  expect(checkInvocation(program, shellWords('no-such-command'))).toMatch(/ctx no-such-command/);
  expect(checkInvocation(program, shellWords('<コマンド> --help'))).toBeUndefined();
});
