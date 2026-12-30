import { APP_SERVER_PORT, issueAppServerToken, readAppServerState, startAppServer } from '../app-server.js';
import { output, positive, type RegisterCommand } from '../cli-shared.js';

/** app-server: 同期を使えない端末（iPadなど）のアプリが読み書きする窓口。 */
export const registerAppServer: RegisterCommand = (program, config) => {
  const command = program.command('app-server').description('ファイル同期を使えない端末（iPadなど）のアプリが、記録を読み、依頼を送る窓口（試作）');
  command.command('token').description('アプリに入れる合鍵を新しく作って1回だけ表示する。前の合鍵は使えなくなる')
    .action(async () => {
      const { token, replaced } = await issueAppServerToken(await config());
      output(`${replaced ? '新しい合鍵です。前の合鍵は使えなくなりました。' : '合鍵です。'}アプリの「Mac miniにつなぐ」に貼り付けてください（もう一度は表示できません）。\n${token}`);
    });
  command.command('run').description('窓口を動かし続ける。このMacの中（127.0.0.1）だけで待ち受けるので、ほかの端末からはTailscale Serveなどを通す')
    .option('--port <番号>', `待ち受けるポート（既定${APP_SERVER_PORT}）`, positive)
    .action(async opts => {
      // 起動時の設定の誤りと合鍵の作り忘れは、待ち受けを始めずに終わる。
      if (!await readAppServerState(await config())) throw new Error('合鍵がまだありません。先に ctx app-server token で作ってください');
      const line = (value: object) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...value })}\n`);
      let last: string | undefined;
      const { port } = await startAppServer(() => config(), opts.port ?? APP_SERVER_PORT, { onProblem: problem => { if (problem !== last) line({ problem }); last = problem; } });
      line({ listening: `http://127.0.0.1:${port}` });
    });
};
