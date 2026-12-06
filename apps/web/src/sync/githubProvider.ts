import type {
  GitHubRepoIssue,
  GitHubRepoIssuesResponse,
  GitHubRepoRef,
  GitHubReposResponse,
} from "@kichijitsu/shared";
import { fetchRepoIssuesViaGh, fetchReposViaGh } from "./githubGhCli";
import { getJson, type CheckedFetch } from "./httpJson";
import { isTauri } from "./tauriBridge";

/**
 * GitHub 取得の「プロバイダ」抽象の web 側実装 (docs/github-integration.md
 * 「認証プロバイダの抽象化」)。
 *
 * リモート URL の web アプリは2系統のプロバイダを分岐で使い分ける:
 *  - **Worker OAuth** (ブラウザ/PWA、従来): `GET /api/github/queue` を叩く (App.tsx)。
 *  - **ローカル gh** (Tauri デスクトップ): `window.__TAURI__` 経由で Rust の `gh_api`
 *    コマンドを invoke し、手元の `gh auth login` 済み認証で GitHub REST を直接叩く。
 *    Worker も OAuth トークンも不要 — 認証が取りづらい org 対策 (ユーザー要望)。
 *
 * 最初の実証で作業キューだけを gh 化した後、items/activity/ci/pr-commits の4本も同じ
 * 流儀で gh 化した (2026-07-21)。返す DTO は Worker 版と同一なので UI・ストアは無変更で
 * 差し替わる。
 *
 * gh 版と Worker 版の違い:
 *  - **リポジトリ範囲**: Worker 版は GitHub App のインストール先 (`listInstallationRepos`)
 *    に限定するが、`gh api` には installation という概念が無い。代わりに
 *    `GET /user/repos` で認証ユーザーが見えるリポジトリを列挙する (discoverRepos)。
 *    こちらは安全上限 50 件 (MAX_REPOS) で打ち切り、上限ちょうどに達したら
 *    console.warn する — 2回目の呼び出しをしない限り本当の総数が分からないため。
 *  - **ページング**: Worker 版は `Link: rel="next"` ヘッダーを辿るが、`gh_api` (Rust の
 *    Tauri コマンド) は stdout の JSON 文字列しか返さずヘッダーは見えない。代わりに
 *    `page=N` クエリを自前で足しながら `gh_api` を複数回呼び、ページの件数が
 *    `per_page` を下回ったら打ち切る (paginateGhApi)。小さめの page 数上限も設け、
 *    Worker 版の各種 MAX_*_PER_REPO 相当の安全上限を超えたら console.warn して切り捨てる
 *    (数値は同じ精神で選ぶが厳密な一致は求めない)。
 */

/**
 * サーバー経路 (`/api/github/*`) のレスポンスに対して、クライアントが取るべき挙動の分類。
 */
export type GitHubResponseClass = "auth_expired" | "not_connected" | "transient" | "ok";

/**
 * HTTP ステータスを上の4分類へ落とす **純関数**。
 *
 * なぜ切り出したか(リファクタリング フェーズ2 ③、2026-07-25): items / activity / ci / queue /
 * pr-commits の5経路がまったく同じ三分岐を書き写していたため、判定だけをここへ寄せて
 * テストで固めた。分岐後の「何をするか」は経路ごとに違う(409 を空扱いにするか無視するか等)
 * ので、そこは呼び出し側 (hooks/useGitHubData.ts) に残している。
 *
 * 各分類の意味 (docs/github-integration.md フェーズ①Part B のコメント参照):
 *  - `auth_expired` (401 github_auth_expired): トークン失効。設定モーダルに再連携導線を出す
 *    ため呼び出し側が githubAuthExpired を立てる。
 *  - `not_connected` (409 github_not_connected): 未連携。通常は me.github が null のはずなので
 *    基本発生しない(呼び出し側は空扱い、または無視)。
 *  - `transient` (その他の非 2xx。502 github_fetch_failed 等): 一時的な取得失敗。再連携は不要
 *    なので warn だけして前回表示を据え置く。
 *  - `ok` (2xx): 本文を読んで反映してよい。
 *
 * 401/409 も `Response.ok === false` に含まれるため、判定順(401 → 409 → 非 2xx)そのものが
 * 仕様になっている。
 */
export function classifyGitHubResponse(status: number): GitHubResponseClass {
  if (status === 401) return "auth_expired";
  if (status === 409) return "not_connected";
  // `Response.ok` と同じ判定(2xx 以外を非 2xx とみなす)
  if (status < 200 || status >= 300) return "transient";
  return "ok";
}

// ---------------------------------------------------------------------------
// 5. repos / repo-issues の取得 (実績 UX 刷新フェーズ3「手動追加フォームのプルダウン化」、
// 2026-07-23)。右ペイン(GitHubPane)の org/repo/issue カスケードプルダウンの元データ。他の GitHub 取得と
// 同じ isTauri() 分岐で gh 経路 / サーバー経路を出し分ける統一 API (fetchRepos / fetchRepoIssues)
// を提供する。サーバー経路は cookie 認証の checkedFetch を呼び出し側 (App/モーダル) から渡してもらう
// (fetchGithubQueue と同じ考え方だが、gh 版の他関数と違いサーバー fetch もこの関数内で行う)。
// ---------------------------------------------------------------------------

/**
 * App.tsx の checkedFetch (オフライン判定を挟む fetch ラッパー) の型。
 * 定義は sync/httpJson.ts へ寄せた (2026-07-25) — 同じ型が2箇所にあると
 * ドリフトするため。従来どおりこのモジュール経由でも参照できるよう再エクスポートする。
 */
export type { CheckedFetch };

/** サーバー経路の repo 一覧取得 (GET /api/github/repos)。非 2xx は HttpError を投げる。 */
async function fetchReposViaServer(checkedFetch: CheckedFetch): Promise<GitHubRepoRef[]> {
  const data = await getJson<GitHubReposResponse>(checkedFetch, "/api/github/repos");
  return data.repos;
}

/** サーバー経路の repo-issues 取得 (GET /api/github/repo-issues?repo=)。非 2xx は HttpError を投げる。 */
async function fetchRepoIssuesViaServer(
  repo: string,
  checkedFetch: CheckedFetch,
): Promise<GitHubRepoIssue[]> {
  const data = await getJson<GitHubRepoIssuesResponse>(
    checkedFetch,
    `/api/github/repo-issues?repo=${encodeURIComponent(repo)}`,
  );
  return data.issues;
}

/**
 * 統一 API: repo 一覧を取得する。Tauri デスクトップでは手元の gh CLI 認証で直接取得し、
 * ブラウザ/PWA では checkedFetch 経由で GET /api/github/repos を叩く (fetchGithubQueue と同じ流儀)。
 * 失敗は呼び出し側 (GitHubPane) が握って手入力フォールバックへ切り替える。
 */
export function fetchRepos(checkedFetch: CheckedFetch): Promise<GitHubRepoRef[]> {
  return isTauri() ? fetchReposViaGh() : fetchReposViaServer(checkedFetch);
}

/**
 * 統一 API: 指定 repo ("owner/repo") の open issue/PR を取得する。isTauri() で gh 経路 /
 * サーバー経路を出し分ける (fetchRepos と同じ)。失敗は呼び出し側が握る。
 */
export function fetchRepoIssues(
  repo: string,
  checkedFetch: CheckedFetch,
): Promise<GitHubRepoIssue[]> {
  return isTauri() ? fetchRepoIssuesViaGh(repo) : fetchRepoIssuesViaServer(repo, checkedFetch);
}
