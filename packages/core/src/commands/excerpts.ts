import type { Command } from 'commander';
import { readInputs } from '../capture.js';
import { readProjects, resolveProject } from '../projects.js';
import { rebuildReferences } from '../references.js';
import { EXCERPT_NOTE_CHARS, EXCERPT_QUOTE_CHARS, collapseSpaces, excerptEntries, readRecordExcerpts, setRecordExcerpt } from '../record-excerpts.js';
import { redactText, secretSettings } from '../secrets.js';
import { Vault } from '../storage.js';
import { output, type LoadConfig, type RegisterCommand } from '../cli-shared.js';

/** excerpt: メモ・作業要約の本文から選んだ数文を「抜き書き」として残し、REFERENCES.mdに並べる。 */
export const registerExcerpt: RegisterCommand = (program, config) => {
  const excerpt = program.command('excerpt').description('メモ・作業要約の本文から選んだ数文を「抜き書き」として残す（原文にそのまま含まれる文だけ）。プロジェクトの資料（REFERENCES.md）に並ぶ。抜き書きは整理用のモデルにも別のAIへ渡す文脈にも載せない');
  addCommand(excerpt, config);
  removeCommand(excerpt, config);
  listCommand(excerpt, config);
};

function addCommand(excerpt: Command, config: LoadConfig): void {
  excerpt.command('add <input-id>').description('記録の本文から抜き書きを足す（訂正のIDを指定しても元のメモに付く）')
    .requiredOption('--quote <text>', `抜き書きにする文（本文にそのまま含まれる${EXCERPT_QUOTE_CHARS}文字以内。空白と改行の違いは同じとみなす）`)
    .option('--note <text>', `なぜ残すかのひとこと（1行${EXCERPT_NOTE_CHARS}文字以内）`)
    .option('--project <id>', '載せるプロジェクト（省くと元の記録のプロジェクト）')
    .requiredOption('--confirm', '記録を確かめた本人による操作')
    .action(async (id, opts) => {
      const c = await config();
      const result = await setRecordExcerpt(c, { action: 'add', inputId: id, quote: String(opts.quote), ...(opts.note !== undefined ? { note: String(opts.note) } : {}), ...(opts.project !== undefined ? { project: String(opts.project) } : {}), source: 'cli' });
      await rebuildReferences(c);
      output(result);
    });
}

function removeCommand(excerpt: Command, config: LoadConfig): void {
  excerpt.command('remove <excerpt-id>').description('抜き書きを外す（元の記録は変わらない）')
    .requiredOption('--confirm', '抜き書きを確かめた本人による操作')
    .action(async id => {
      const c = await config();
      const result = await setRecordExcerpt(c, { action: 'remove', excerptId: id, source: 'cli' });
      await rebuildReferences(c);
      output(result);
    });
}

function listCommand(excerpt: Command, config: LoadConfig): void {
  excerpt.command('list').description('今の抜き書きを新しい順に一覧にする（抜き書きとひとことは伏せ字を通す）')
    .option('--project <id>', 'このプロジェクトに載る抜き書きだけにする')
    .option('--query <text>', '抜き書き・ひとことにこの語（空白区切りですべて）を含むものだけにする')
    .action(async opts => {
      const c = await config(), projects = await readProjects(c), settings = secretSettings(c);
      const { entries, missing } = excerptEntries((await readRecordExcerpts(new Vault(c))).records, await readInputs(c), projects);
      let project: string | undefined;
      if (opts.project !== undefined) {
        if (!projects.some(p => p.id === opts.project)) throw new Error('プロジェクトが見つかりません');
        project = resolveProject(projects, String(opts.project));
      }
      const terms = opts.query === undefined ? [] : String(opts.query).normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const shown = entries.map(e => ({ ...e, quote: redactText(e.quote, settings).text, note: e.note === null ? null : redactText(e.note, settings).text }))
        .filter(e => (project === undefined || e.projectId === project) && terms.every(t => collapseSpaces(`${e.quote} ${e.note ?? ''}`).normalize('NFKC').toLocaleLowerCase().includes(t)));
      output({ excerpts: shown, missing });
    });
}
