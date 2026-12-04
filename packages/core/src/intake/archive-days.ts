/**
 * 受け付けた古い依頼をまとめるまでの日数の下限と既定。下限より短いと、アプリの「保存と反映」で結果を確かめる前に消えることがある。
 * 設定の検査（config.ts）からも使うため、ほかのモジュールを読み込まない。
 */
export const INTAKE_ARCHIVE_MIN_DAYS = 30, INTAKE_ARCHIVE_DEFAULT_DAYS = 90;
