// パートパスの文字の規則（本体仕様 §2.2 規則 3、§6.5）。単一ファイル形式のパートパスと doc の値のパスで共有する。

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/** `..` を含むか。セグメント単位ではなく部分文字列で判定する（`a..b` も含むとする）。 */
export function containsDotDot(path: string): boolean {
  return path.includes("..");
}

/**
 * `/` 区切りの相対パスとして形が正しいか（`..` の判定は含まない）。
 * 空文字、絶対パス（先頭の `/`）、`\`、制御文字、空のセグメント・`.` のセグメントを拒否する。
 */
export function isWellFormedRelativePath(path: string): boolean {
  if (path.includes("\\") || hasControlChar(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== ".");
}
