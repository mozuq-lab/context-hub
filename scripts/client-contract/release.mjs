// 公開中のアプリの版の選び方。scripts/client-contract-clients.mjsが使い、packages/core/test/client-contract.test.tsが確かめる。

/** GitHubのReleaseの一覧から、下書きと試験版を除いて、いちばん新しい版（vX.Y.Z）のタグを選ぶ。なければundefined。 */
export function latestRelease(releases) {
  if (!Array.isArray(releases)) return undefined;
  const versions = releases.filter(r => r && !r.draft && !r.prerelease).flatMap(r => {
    const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(r.tag_name ?? '');
    return m ? [{ tag: m[0], parts: m.slice(1).map(Number) }] : [];
  });
  versions.sort((a, b) => b.parts[0] - a.parts[0] || b.parts[1] - a.parts[1] || b.parts[2] - a.parts[2]);
  return versions[0]?.tag;
}
