import { z } from 'zod';
import { NO_AREA_LABEL, orderAreas, usesAreas } from '../areas.js';
import { readAreaVocabulary } from '../client-preferences.js';
import { lifecycleOf } from '../project-status.js';
import { projectActivity } from '../views.js';
import { listText } from '../markdown-text.js';
import type { Project } from '../types.js';
import { defineStage, type DigestContext } from './shared.js';

/** 領域を見渡す段で「しばらく動いていない」とみなす日数（進行中のプロジェクトのどれにも新しい入力がない日数）。 */
export const WEEKLY_AREA_QUIET_DAYS = 30;

/**
 * 領域ごとのまとめ。areaがnullは領域なし。active・paused・doneはその状態のプロジェクトの数（統合済みは数えない）、
 * last_evidenceは進行中・休止のプロジェクトの最終根拠の最も新しいもの。no_activeは進行中のプロジェクトが1つもないこと、
 * quietは進行中のプロジェクトがあるのに、どれも{@link WEEKLY_AREA_QUIET_DAYS}日以上新しい入力がないこと。
 */
const areaRowSchema = z.object({ area: z.string().nullable(), active: z.number().int().nonnegative(), paused: z.number().int().nonnegative(), done: z.number().int().nonnegative(), last_evidence: z.string().nullable(), no_active: z.boolean(), quiet: z.boolean() }).strict();
type AreaRow = z.infer<typeof areaRowSchema>;

/** 8. 領域を見渡す。本人がプロジェクトに領域を1つでも付けているときだけある（本人が決めた語彙の順、領域なしは最後）。統合済みのプロジェクトは統合先に数える。 */
export const areasStage = defineStage({
  fields: { areas: z.array(areaRowSchema).optional(), area_quiet_days: z.number().int().min(1).optional() },
  collect({ vault, now, projects, merged }) {
    return {
      async finish() {
        const live = projects.filter(p => !merged.has(p.id));
        if (!usesAreas(live)) return {};
        // 最終根拠（last_evidence）は入力の日時のまま示し、「静か」かどうかは定例・項目の完了と現在地の記入も含めた最後に動いた日時で判断する。
        const evidence = new Map<string, string | undefined>(), moved = new Map<string, string | undefined>();
        for (const p of live) if (lifecycleOf(p) !== 'done') { const activity = await projectActivity(vault, p.id); evidence.set(p.id, activity.evidence); moved.set(p.id, activity.latest); }
        const areas = orderAreas(live.map(p => p.area), await readAreaVocabulary(vault)).map((area): AreaRow => {
          const members = live.filter(p => p.area === area), count = (s: string) => members.filter(p => lifecycleOf(p) === s).length;
          const latest = (ids: Project[], times = evidence) => ids.map(p => times.get(p.id)).filter((x): x is string => x !== undefined).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
          const recent = latest(members.filter(p => lifecycleOf(p) !== 'done')), active = count('active'), activeLast = latest(members.filter(p => lifecycleOf(p) === 'active'), moved);
          return { area: area ?? null, active, paused: count('paused'), done: count('done'), last_evidence: recent, no_active: active === 0, quiet: active > 0 && (activeLast === null || now.getTime() - Date.parse(activeLast) >= WEEKLY_AREA_QUIET_DAYS * 86_400_000) };
        });
        return { areas, area_quiet_days: WEEKLY_AREA_QUIET_DAYS };
      },
    };
  },
});

export function areasDigest(list: { areas?: AreaRow[] | undefined; area_quiet_days?: number | undefined }, { now }: DigestContext): string[] {
  if (!list.areas?.length) return [];
  const empty = list.areas.filter(a => a.area !== null && a.no_active).length, quiet = list.areas.filter(a => a.quiet).length;
  return [`8. 領域を見渡す: ${list.areas.length}件（進行中のプロジェクトがない領域 ${empty}件・${list.area_quiet_days ?? WEEKLY_AREA_QUIET_DAYS}日以上動いていない領域 ${quiet}件。手薄な領域にプロジェクトや次の一手が要るかを考える）`,
    ...list.areas.map(a => `   - ${a.area === null ? NO_AREA_LABEL : listText(a.area)}: 進行中 ${a.active}件・休止 ${a.paused}件・完了 ${a.done}件${a.last_evidence ? `・最終根拠から${Math.max(0, Math.floor((now.getTime() - Date.parse(a.last_evidence)) / 86_400_000))}日` : ''}${a.area !== null && a.no_active ? '（進行中なし）' : a.quiet ? '（しばらく動いていない）' : ''}`)];
}
