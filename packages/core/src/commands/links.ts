import { linksReport } from '../record-links.js';
import { output, type RegisterCommand } from '../cli-shared.js';

/** links: メモに書いた [[ ]] リンクの、指している先と逆リンク（この記録を指しているメモ）。 */
export const registerLinks: RegisterCommand = (program, config) => {
  program.command('links [target]').description('メモ・作業要約に本人が書いた [[ ]] リンクをたどる。記録ID（IN-…）・アイデアID（IDEA-…）・project:ID・person:ID か名前を指定すると、指している先と、それを指しているメモ（逆リンク）を表示する（記録は書かない）')
    .option('--unresolved', '解決できないリンク（見つからない・名前が2つ以上に当たる）を表示する')
    .action(async (target: string | undefined, opts: { unresolved?: boolean }) => {
      output(await linksReport(await config(), target, opts.unresolved ? { unresolved: true } : {}));
    });
};
