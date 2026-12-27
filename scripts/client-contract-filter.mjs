// 公開版のテストのうち、互換とは関係なく落ちると分かっているものを外す正規表現を出す（`flutter test --name`に渡す。なければ何も出さない）。
// 使い方: node scripts/client-contract-filter.mjs [公開版のタグ]
import { nameFilter } from './client-contract/excluded.mjs';

const filter = nameFilter(process.argv[2] ?? '');
if (filter) console.log(filter);
