// 時計を進めて確かめる日時の一覧と、日時の計算。どれも日本時間（テストの設定のタイムゾーン）で数える。
const DAY = 86_400_000, JST = 9 * 3_600_000;
const parts = ms => { const d = new Date(ms + JST); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }; };
const jst = (y, m, d, hour, minute = 0) => Date.UTC(y, m, d, hour, minute) - JST;
const isLeap = y => new Date(Date.UTC(y, 1, 29)).getUTCMonth() === 1;

/** 名前・説明・今（ミリ秒）から日時（ミリ秒）を求める関数。.github/workflows/clock.ymlのmatrixは、この名前を並べる。 */
export const moments = {
  'next-week': { title: '1週間後', at: now => now + 7 * DAY },
  'next-month': { title: '1か月後', at: now => now + 30 * DAY },
  // UTCではまだ前の日の時間帯。
  'jst-morning': { title: '日本時間の朝', at: now => { const { y, m, d } = parts(now); return jst(y, m, d + 1, 0, 30); } },
  'month-end': { title: '月末', at: now => { const { y, m } = parts(now), end = jst(y, m + 1, 0, 12); return end > now ? end : jst(y, m + 2, 0, 12); } },
  // 暦では年が替わり、1日の区切り（既定は午前4時）の前なので、まだ前の年として数える時間帯。
  'new-year-night': { title: '年明けの夜中', at: now => jst(parts(now).y + 1, 0, 1, 0, 30) },
  // 1日の区切り（既定は午前4時）をすぎて年が替わり、UTCではまだ前の年の時間帯。
  'new-year': { title: '年明け', at: now => jst(parts(now).y + 1, 0, 1, 4, 30) },
  'leap-day': { title: 'うるう日', at: now => { for (let y = parts(now).y; ; y++) if (isLeap(y) && jst(y, 1, 29, 12) > now) return jst(y, 1, 29, 12); } },
};

/** 指定（一覧の名前か、タイムゾーン付きの日時）を日時（ミリ秒）にする。 */
export function parseMoment(value, now) {
  if (Object.hasOwn(moments, value)) return moments[value].at(now);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`日時は 2027-01-01T00:30+09:00 の形か、次の名前で指定してください: ${Object.keys(moments).join('・')}`);
  return Date.parse(value);
}
/** 日本時間の「2027-01-01 00:30」。 */
export const label = ms => new Date(ms + JST).toISOString().slice(0, 16).replace('T', ' ');

/**
 * 今から目当ての日時までのどこから落ちるかを、同じ時刻のまま日を二分して探す。failsは日時を渡すと落ちるかを返す。
 * 途中で通る日に戻る落ち方（月末だけ落ちるなど）では、落ち始めの1つを示す。
 * 返り値のkindは、now=今も落ちる・time=その時刻なら今日や昨日の日付でも落ちる（時刻による）・date=ある日から落ちる・flaky=もう一度動かすと通った。
 */
export async function firstFailure(now, target, fails) {
  if (!await fails(target)) return { kind: 'flaky' };
  if (await fails(now)) return { kind: 'now' };
  const days = Math.floor((target - now) / DAY), at = n => target - (days - n) * DAY;
  // at(0)は、目当てと同じ時刻が次に来る日時（24時間以内）。もう日付が変わっていることがあるので、その1日前（過ぎた時刻）でも落ちるかで、時刻によるのか、明日から落ちるのかを分ける。
  if (days <= 0 || await fails(at(0))) return await fails(at(-1)) ? { kind: 'time', at: at(-1) } : { kind: 'date', at: at(0) };
  let pass = 0, fail = days;
  while (fail - pass > 1) { const middle = (pass + fail) >> 1; if (await fails(at(middle))) fail = middle; else pass = middle; }
  return { kind: 'date', at: at(fail) };
}
