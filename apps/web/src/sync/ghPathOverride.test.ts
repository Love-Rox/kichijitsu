import { describe, expect, it } from "vite-plus/test";
import { validateGhPathOverride } from "./ghPathOverride";

describe("validateGhPathOverride", () => {
  it("gh という名前の絶対パスは通す", () => {
    expect(validateGhPathOverride("/opt/homebrew/bin/gh")).toEqual({ ok: true });
    expect(validateGhPathOverride("/usr/local/bin/gh")).toEqual({ ok: true });
    // Windows 実行ファイル名も名前としては正しい
    expect(validateGhPathOverride("/opt/homebrew/bin/gh.exe")).toEqual({ ok: true });
    expect(validateGhPathOverride("C:\\Program Files\\GitHub CLI\\gh.exe")).toEqual({ ok: true });
    // 前後の空白は無視する(getGhPathOverride/setGhPathOverride と同じ流儀)
    expect(validateGhPathOverride("  /opt/homebrew/bin/gh  ")).toEqual({ ok: true });
  });

  it("空文字・空白のみは上書き解除なので通す", () => {
    expect(validateGhPathOverride("")).toEqual({ ok: true });
    expect(validateGhPathOverride("   ")).toEqual({ ok: true });
  });

  it("ファイル名が gh でなければ、名前が理由だと分かる文言で拒否する", () => {
    for (const path of ["/usr/bin/gh2", "/usr/bin/git", "/tmp/evil", "/opt/homebrew/bin/"]) {
      const result = validateGhPathOverride(path);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("gh という名前");
    }
  });

  it("末尾スラッシュは無視して gh を見る(Rust の Path::file_name と同じ)", () => {
    expect(validateGhPathOverride("/opt/homebrew/bin/gh/")).toEqual({ ok: true });
  });

  it("相対パス(裸の gh・.. 入りを含む)は絶対パスが理由だと分かる文言で拒否する", () => {
    for (const path of ["gh", "bin/gh", "./gh", "../gh", "../../opt/homebrew/bin/gh"]) {
      const result = validateGhPathOverride(path);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("絶対パス");
    }
  });

  it("絶対パスなら .. を含んでいても形としては通す(実体の確認はデスクトップ側)", () => {
    expect(validateGhPathOverride("/opt/homebrew/bin/../bin/gh")).toEqual({ ok: true });
  });
});
