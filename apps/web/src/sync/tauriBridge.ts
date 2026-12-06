// Tauri (デスクトップ) の webview 判定と invoke の薄いラッパー。
// gh CLI 経路 (githubGhCli.ts)・gh パス設定 (ghPathOverride.ts)・振り分け (githubProvider.ts) が
// 共有する (githubProvider.ts から切り出した。2026-12-06)。

/**
 * Tauri の webview で動いているかの判定。tauri.conf.json の app.withGlobalTauri=true で
 * webview に注入される `window.__TAURI__` の有無で見る。ブラウザ/PWA では常に false に
 * なるため、従来のブラウザ挙動は一切変わらない。
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI__" in window;
}

/**
 * `window.__TAURI__.core.invoke` の最小型 (公式の型パッケージを入れず局所宣言に留める)。
 */
interface TauriGlobal {
  core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
}

export function tauriInvoke(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  const tauri = (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
  if (!tauri) throw new Error("isTauri() が false の環境で tauriInvoke が呼ばれた");
  return tauri.core.invoke(cmd, args);
}
