import path from "node:path";

type BuildPaths = {
  DRAWIO_BIN?: string;
  CARGO_TARGET_DIR?: string;
};

// Justfile と同じ優先順で、検証対象のビルドを選ぶ。
export function drawioBinary(env: BuildPaths): string {
  return path.resolve(env.DRAWIO_BIN ?? path.join(env.CARGO_TARGET_DIR ?? "target", "debug", "drawio"));
}
