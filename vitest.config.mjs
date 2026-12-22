import {defineConfig} from 'vitest/config';

// 更新の計画（npm run deploy -- plan）は、Mac miniで常駐サービスと並べて全テストを回す。
// 重いテストが既定の5秒を超えて落ちたことがあるので（2026-12-22）、既定の上限を20秒にする。個別に上限を指定したテストはそちらが優先される。
export default defineConfig({test:{maxWorkers:2, testTimeout:20_000}});
