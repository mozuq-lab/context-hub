// 時計を進めてテストを動かすための、Nodeの起動時に読む小さなファイル（scripts/test-clock.mjsがNODE_OPTIONSの--importで渡す）。
// Dateの「今」だけをCTX_CLOCK_SHIFT_MSのぶんずらす。日時を渡して作るDateは変えない。環境変数で渡すので、テストが起動する子プロセス（CLIなど）にも伝わる。
// ファイルの更新時刻・setTimeout・performance.now()は本物の時計のまま。製品のコードからは読まない。
const shift = Number(process.env.CTX_CLOCK_SHIFT_MS ?? 0);
if (!Number.isFinite(shift)) throw new Error('CTX_CLOCK_SHIFT_MSは数字（ミリ秒）で指定してください');
if (shift !== 0 && !globalThis.Date.ctxShifted) {
  const Real = globalThis.Date, now = () => Real.now() + shift;
  // Dateは関数としても呼ばれる（Date()は今の日時の文字列）ので、classではなくProxyで包む。new.targetを渡し、継承したclassもそのまま使えるようにする。
  globalThis.Date = new Proxy(Real, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: () => new Real(now()).toString(),
    get: (target, key) => key === 'now' ? now : key === 'ctxShifted' ? true : Reflect.get(target, key),
  });
  Object.defineProperty(Real.prototype, 'constructor', { value: globalThis.Date, writable: true, configurable: true });
  // 引数を省いたformatは内部の時計を読むので、ずらした今を渡す。
  const format = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format');
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', { ...format, get() { const f = format.get.call(this); return (date = now()) => f(date); } });
}
