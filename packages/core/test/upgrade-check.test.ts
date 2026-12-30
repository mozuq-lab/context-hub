import { expect, test } from 'vitest';
import { changedLines, compareNames, compareSettled, compareUpgrade, intended, isGenerated, newIssues, withoutTimes, type UpgradeItem, type UpgradeSnapshot } from '../../../scripts/upgrade/compare.mjs';

// 前の版のVaultを新しい版で動かす確かめ（npm run upgrade-check）の、比べ方の規則。実際に2つの版を動かすのはCIのupgradeジョブ。
const item = (key: string, text: string, extra: Partial<UpgradeItem> = {}): UpgradeItem => ({ key, section: 'next', text, label: '', input_id: 'IN-1', resolution: null, schedule: null, ...extra });
const vault = (items: UpgradeItem[], files: Record<string, string> = {}, folds: { key: string; into: { key: string } }[] = []): UpgradeSnapshot => ({ files: { '00_inbox/a.md': '1', '10_projects/hub/NOW.md': '1', ...files }, lists: { hub: { items, folds } }, texts: {} });

test('原文・記録が変わる・なくなると失敗し、生成物の書き換えと新しいファイルは問わない', () => {
  const before = vault([], { '90_system/item-waits/WAIT-1.json': '1' });
  expect(compareUpgrade(before, vault([], { '90_system/item-waits/WAIT-1.json': '1', '10_projects/hub/NOW.md': '2', '90_system/new/a.json': '1' }))).toEqual([]);
  expect(compareUpgrade(before, vault([], { '90_system/item-waits/WAIT-1.json': '2' }))).toEqual(['原文か記録が書き換わりました: 90_system/item-waits/WAIT-1.json']);
  expect(compareUpgrade(before, vault([]))).toEqual(['ファイルがなくなりました: 90_system/item-waits/WAIT-1.json']);
  expect(isGenerated('10_projects/hub/project.md')).toBe(false);
  // 人ごとのまとめは日付の数え方で変わる生成物、定義（person.md）は本人の記録。
  expect(isGenerated('40_people/PEOPLE.md')).toBe(true);
  expect(isGenerated('40_people/person-1/SUMMARY.md')).toBe(true);
  expect(isGenerated('40_people/person-1/person.md')).toBe(false);
});

test('項目がなくなる・片付いたことになる・片付けた項目が戻ると失敗し、キーが変わっただけの項目とまとめた行は残ったものとして扱う', () => {
  const before = vault([item('k1', '書く'), item('k2', '出す'), item('k3', '消す', { resolution: { id: 'RES-1' } })]);
  expect(compareUpgrade(before, vault([item('k9', '書く'), item('k2', '出す'), item('k3', '消す', { resolution: { id: 'RES-1' } })]))).toEqual([]);
  expect(compareUpgrade(before, vault([item('k2', '出す')]))).toEqual(['片付いていない項目がなくなりました: hub「書く」']);
  expect(compareUpgrade(before, vault([item('k1', '書く', { resolution: { id: 'RES-2' } }), item('k2', '出す'), item('k3', '消す')]))).toEqual(['片付いていない項目が片付いたことになりました: hub「書く」', '片付けた項目が戻りました: hub「消す」']);
  expect(compareUpgrade(before, { ...before, lists: {} })).toHaveLength(2);
  // 同じ文面の2件のうち1件が消えたら、残った1件を2回数えない。まとめた行なら、まとめ先に残っている。
  const twice = vault([item('a', '読む'), item('b', '読む')]);
  expect(compareUpgrade(twice, vault([item('a', '読む')]))).toEqual(['片付いていない項目がなくなりました: hub「読む」']);
  expect(compareUpgrade(twice, vault([item('a', '読む')], {}, [{ key: 'b', into: { key: 'a' } }]))).toEqual([]);
});

test('項目の印がなくなる・値が変わると失敗し、新しい版が足した欄は問わない', () => {
  const before = vault([item('k1', '書く', { waiting: { id: 'WAIT-1', since: '2026-11-01' }, contexts: ['自宅'] })]);
  expect(compareUpgrade(before, vault([item('k1', '書く', { waiting: { id: 'WAIT-1', since: '2026-11-01', added: 1 }, contexts: ['自宅'], question: {} })]))).toEqual([]);
  expect(compareUpgrade(before, vault([item('k1', '書く', { waiting: { id: 'WAIT-1', since: '2026-11-02' } })]))).toEqual(['項目の印が変わりました: hub「書く」のwaiting', '項目の印がなくなりました: hub「書く」のcontexts']);
});

test('項目一覧に出ない記録の名前が生成物から消えると失敗し、見本がどこにも載っていないことも知らせる', () => {
  const texts = (home: string): UpgradeSnapshot => ({ files: {}, lists: {}, texts: { 'HOME.md': home, 'REVIEW.md': 'x' } });
  expect(compareNames(texts('数字: 原稿 120枚'), texts('数字: 原稿 121枚'), ['原稿'])).toEqual([]);
  expect(compareNames(texts('数字: 原稿 120枚'), texts('数字なし'), ['原稿', '節目'])).toEqual(['生成物から記録がなくなりました: HOME.mdの「原稿」', '見本の記録がどの生成物にも載っていません（scripts/upgrade/sample.mjsを確かめてください）: 節目']);
});

test('意図した変更は理由とPRを添えたものだけ認める', () => {
  const before = vault([item('k1', '書く')], { '90_system/old/a.json': '1' }), after = vault([]);
  expect(compareUpgrade(before, after, [{ file: /^90_system\/old\//, item: /^書く$/, reason: '置き場をやめた', since: '#1' }])).toEqual([]);
  expect(compareUpgrade(before, before, [{ file: /x/, reason: ' ', since: '#1' }])).toHaveLength(1);
  for (const rule of intended) expect(rule).toMatchObject({ reason: expect.stringMatching(/\S/), since: expect.stringMatching(/\S/) });
  expect(newIssues(['前から'], ['前から', '新しい', '予定どおり'], [{ issue: /予定/, reason: '点検を足した', since: '#1' }])).toEqual(['doctorに新しい指摘が出ました: 新しい']);
});

test('2回目の書き換えは、生成した時刻だけの違いを除いて知らせる', () => {
  const first = vault([]), second = vault([], { 'HOME.md': '1', '10_projects/hub/NOW.md': '2' });
  expect(compareSettled(first, second)).toEqual(['2回目の実行で書き換わりました: 10_projects/hub/NOW.md', '2回目の実行で増えました: HOME.md']);
  expect(withoutTimes('generated_at: 2026-12-23T00:00:00Z\ngenerated_hash: sha256:aa\n生成時点: 2026-12-23\n期間: 2026-12-16 19:00 〜 2026-12-23 19:00\n期日 2026-12-24\n{"generated_at":"2026"}')).toBe('generated_at: -\ngenerated_hash: -\n生成時点: -\n期間: -\n期日 2026-12-24\n{"generated_at":"-"}');
  expect(changedLines({ files: {}, lists: {}, texts: { 'HOME.md': 'a\nb' } }, { files: {}, lists: {}, texts: { 'HOME.md': 'b\nc' } })).toEqual(['--- HOME.md', '-a', '+c']);
});
