import { lookingBack, LOOKING_BACK_PER_DAY } from '../looking-back.js';
import type { EffectiveInput } from '../effective-inputs.js';
import type { HubConfig, Project } from '../types.js';
import { clip, plain } from './shared.js';

/**
 * HOMEの「前の今ごろ」の欄。1か月前・3か月前・半年前・1年前の同じ日に書いたメモ・作業要約を、各日{@link LOOKING_BACK_PER_DAY}件まで並べる。
 * どの日にも記録がなければ空。本文は伏せ字を通してから先頭だけを出す。読んだ印は付けず、その日が過ぎれば入れ替わる。
 */
export async function lookingBackSection(config: HubConfig, { clock, effective, projects }: { clock: Date; effective: EffectiveInput[]; projects: Project[] }): Promise<string> {
  const view = await lookingBack(config, { now: clock, effective, projects });
  if (!view.days.length) return '';
  const rows = view.days.flatMap(d => [
    `- ${d.label}（${d.date}）${d.total > d.inputs.length ? ` — ほか${d.total - d.inputs.length}件は\`ctx day show ${d.date}\`` : ''}`,
    ...d.inputs.map(i => {
      const where = i.projects.map(id => view.projects[id]).filter((t): t is string => t !== undefined).map(t => plain(t)).join('・');
      return `  - [${clip(i.text, 60)}](${i.path})${where ? ` — ${where}` : ''}${i.kind === 'work-summary' ? '（作業要約）' : ''} / ${i.id}`;
    }),
  ]);
  return `## 前の今ごろ\n同じ日に書いた記録です。また読みたいものは「また読む日」を付けるか、抜き書きにしてください。\n${rows.join('\n')}`;
}
