# KatanA Draw.io Renderer

Draw.ioの描画と組み込み資産を提供します。移植元は [KRR `805d1992`](https://github.com/yukiyukiyukihiro/katana-render-runtime/tree/805d199265c015b515af11f3e5db640a59203d04) です。

採点は固定した公式Draw.ioから独立に生成した画像と、分離先のネイティブ描画を比較します。既存の代表20件、その他610件、99点の基準、代表fixtureの保存済みベースラインを使います。

```sh
cargo test --locked --all-targets
bun install --frozen-lockfile
bun run --bun playwright install chromium
just drawio-compare-ci
just drawio-compare-full
```
KatanA向けのDraw.io描画と独立した品質検証
