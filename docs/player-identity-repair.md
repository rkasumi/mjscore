# プレイヤーIDの重複確認と修復

成績分析は内部IDで集計する。同じ名前が2行ある場合は、まずログイン済みの
ブラウザーで `/api/analytics` の `players` を確認する。同じ名前に異なる
`playerId` が付いていれば、保存データ内で成績が分かれている。
`/api/players` の `knownPlayers` で現在の登録名も確認できる。
ブラウザーの自動翻訳はJSONのキーや文字列を変えることがあるため、原文を読む。

名前が同じだけでは同一人物と断定しない。対象の2つのIDが同じ人物か確認してから
統合する。成績表示だけを名前でまとめると、直接対決・個人記録・過去の卓の参照が
分かれたままになるため、修復は保存済みの参照を更新する。

## 診断

Node.jsとpnpmのバージョンはREADMEに従う。本番は管理者の実行経路を使い、
配置先・実行ユーザー・mount・競合writerをprivate opsのSQLite手順で確認する。
本番のDBファイルを直接コピーせず、既存の `backup:sqlite` で検証済みbackupを作り、
そのbackupをアクセス制限した作業ディレクトリーへコピーする。以下のパスは例。

```sh
pnpm repair:players --database /private/work/mjscore.sqlite --report /private/work/players.json
```

診断はread-only接続で行う。標準出力はversion、整合性、重複グループ数、
重複ID数、同卓のあるグループ数のみ。`--report` は任意で、ID・名前・各IDの
卓数、全半荘参照数、確定済み半荘数を含むファイルを新規作成する（mode `0600`、
既存ファイルは上書きしない）。このファイルやDBをGit・チャットに貼らない。

`sharedSessionPairs` が空でない組合せは、同じ卓に両IDが登録されている。
同一人物の重複登録か別人かを個別に確認する必要があり、このコマンドでは統合できない。
診断は現在の登録名をNFKC・前後空白除去・小文字化して比較する。改名履歴によって
画面上の過去名だけが一致するケースは、この同名統合の対象外。

## 計画とdry-run

統合先は今後も使うID、統合元は廃止するIDを指定する。1回につき1組。
診断の `version` を `baseVersion` に、統合元の `sessions` と `handResults` を
それぞれの件数上限に設定する。次は形式の例であり、実際の値に置き換える。

```json
{
  "format": 1,
  "baseVersion": 42,
  "sourcePlayerId": "retired-player-id",
  "targetPlayerId": "continuing-player-id",
  "maxSessions": 1,
  "maxHandResults": 4
}
```

計画JSONをprivateな `merge.json` として保存し、`shasum -a 256 merge.json`
（Linuxでは `sha256sum merge.json`）でSHA-256を取得する。
同じ固定コード・計画・checksumを使い、隔離したbackupコピーでdry-runする。

```sh
pnpm repair:players --database /private/work/mjscore.sqlite \
  --plan /private/work/merge.json --plan-sha256 <SHA256>
```

dry-runは実際のUPDATEと整合性検証をtransaction内で実行してからrollbackする。
SQLiteのsidecarが必要になるため作業コピーは書込み可能にする。業務データは確定しない。
出力の `status=dry-run`、対象件数、checksumを確認する。

ビルド済みAPIでは、すべての例の `pnpm repair:players` を
`node server/dist/server/repair-players.js` に置き換える。

## 適用と検証

本番適用は管理者操作。事前に検証済みbackupを保持し、対象と復旧経路を確認する。
この版のAPIを先に使用し、古いクライアントが廃止済みIDに新たな参照を作らないようにする。
通常のAPI起動やdeployでは統合は実行されず、DB schemaも変更しない。

必要な競合writerだけを停止し、成功・失敗のどちらでも元の稼働状態へ戻す。
backup更新処理が復旧用snapshotを上書きしないよう、そのsnapshotは別途保持する。
固定済み計画に `--apply` を付けてlive DBへ適用する。

```sh
pnpm repair:players --database /path/to/live/mjscore.sqlite \
  --plan /private/work/merge.json --plan-sha256 <SHA256> --apply
```

- `BEGIN IMMEDIATE` 内でversion・対象の名前・件数上限・同卓の有無を再確認する。
- `session_players` と `hand_results` のID参照だけを統合先へ移す。除外済みの卓も含む。
- 元IDの登録は削除せずinactiveにする。名前・点数・席順・半荘・卓の状態は保持する。
- global versionと対象卓のversionを進め、古い画面からの保存を競合扱いにする。
- 更新前後のSQLite整合性、外部キー、半荘4席・名簿参照、点数・履歴のfingerprint、
  移動件数を検証する。失敗時は全体をrollbackする。
- 完了済みの同じ組合せを再実行しても参照が戻らず、versionも増えない。

適用後はアプリを再読込し、成績分析が1人分になったこと、半荘数・通算ptが元の2行の
合計になったこと、対象卓数・全体半荘数が変わらないことを確認する。直接対決・個人記録・
期間指定も統合後のIDで集計される。

commit前の失敗はDB変更がrollbackされる。commit後に後続確認が失敗した場合は、
候補コードと修復済みデータを保持し、診断とアプリの稼働状態を確認して再開する。
古いimageへの自動rollbackやbackupによるlive DBの自動上書きは行わない。
誤った人物を統合した場合のrestoreは、以後の更新の有無も確認した別の管理者操作とする。
