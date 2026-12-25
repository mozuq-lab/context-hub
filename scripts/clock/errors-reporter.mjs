// テストの外で起きたエラー（待っていない処理の例外など）を、CTX_CLOCK_ERRORSのファイルに書き出すvitestのreporter。JSONの結果には載らないため。
import { writeFileSync } from 'node:fs';

export default class {
  onTestRunEnd(_modules, errors) { writeFileSync(process.env.CTX_CLOCK_ERRORS, JSON.stringify(errors.map(e => `${e.name ?? 'Error'}: ${e.message ?? e}`))); }
}
