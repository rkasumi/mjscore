# Fire TVで卓のスコアを表示する

「Fire TVを準備して」でスリープを止め、SilkでTVモードを開く。「Fire TVを戻して」で開始前のスリープ設定に戻す。終了操作は卓が終わったと伝えられたときに行う。mjscoreの卓データ、スクリーンセーバー、テレビ本体の設定は変更しない。

## このMacに残す情報

mjscoreのルートで次の保存先を使う。別の会話でも最初に読み、値はシェルとして実行しない。

```sh
state="$(git rev-parse --git-common-dir)/mjscore-fire-tv"
umask 077
mkdir -p "$state"
```

- `device.json` に前回の接続先（`endpoint`）、メーカー（`manufacturer`）、機種（`model`）、TVモードのURL（`url`）を保存する。初回は利用中のmjscoreのトップURLに `?display=1` を付ける。
- `pending.json` は復元待ちの間だけ使う。端末の識別値（`deviceId`）と開始前の値（`sleepTimeout`）を文字列で保存する。ファイルが存在するときは上書きしない。

どちらもGit管理領域内のローカルファイルで、別のcloneには引き継がれない。接続先、端末識別値、実際の配信URLは追跡ファイルに書かない。

## 共通の接続手順

1. MacとFire TVが同じLANにあり、ADBデバッグが有効な状態で行う。`adb devices -l` で既存接続を確認し、前回の接続先を優先する。つながらなければ、Macの履歴から `adb connect` の接続先だけを抽出し、ルーターの端末一覧などと照合する。特定できなければFire TVの「設定 → マイFire TV → バージョン情報 → ネットワーク」でIPを確認してもらう。
2. `target` に確認した `IPアドレス:5555` を入れる。未接続なら `adb connect "$target"` を実行する。認証待ちならテレビ側で許可してもらう。
3. 次の順にメーカー、機種、端末識別値、スリープ時間（ミリ秒）を読む。端末識別値にはFire TV側のAndroid IDを使う。

```sh
adb -s "$target" shell getprop ro.product.manufacturer
adb -s "$target" shell getprop ro.product.model
adb -s "$target" shell settings get secure android_id
adb -s "$target" shell settings get secure sleep_timeout
```

Amazon製で記録した機種と一致することを確認する。識別値が空・`null`、候補が複数で区別できない、または復元待ちの識別値と異なる場合は変更しない。IPが変わったら端末確認後に接続先を更新する。

**成功・失敗を問わず**、今回開いた接続は作業の最後に `adb disconnect "$target"` で切る。既存接続は維持する。

## 卓を始める

1. 共通の接続手順を実行する。復元待ちがなければ、読み取った非負整数または未設定を表す文字列 `null` を識別値とともに `pending.json` に新規作成し、読み直して一致を確認する。取得失敗や保存失敗なら設定を変えない。再度の開始依頼では同じ端末の既存記録を保持する。
2. 以下の設定後、読み取り結果が `0` であることを確認する。

```sh
adb -s "$target" shell settings put secure sleep_timeout 0
adb -s "$target" shell settings get secure sleep_timeout
```

3. `url` に記録したTVモードのURLを入れて実行する。

```sh
adb -s "$target" shell am start -W -a android.intent.action.VIEW -d "$url" com.amazon.cloud9
```

起動結果を確認して切断する。Silkの起動成功と画面の表示確認は区別し、ログインが必要ならテレビ側で行ってもらう。起動に失敗して準備を中止する場合は、切断前に下記の復元を試みる。

## 卓を終える

1. `pending.json` がなければ元の値は不明なので、20分などの推測値を書き込まない。記録があれば共通の接続手順で識別値の一致を確認する。
2. 保存した値が非負整数なら `original` に入れ、`adb -s "$target" shell settings put secure sleep_timeout "$original"` を実行する。文字列 `null` の場合だけ `adb -s "$target" shell settings delete secure sleep_timeout` で未設定に戻す。元が `0` なら復元後もスリープ無効であることを伝える。
3. `adb -s "$target" shell settings get secure sleep_timeout` が成功し、保存値と一致した場合だけ `pending.json` を削除する。接続先の記録は残す。失敗時は復元待ちの記録を保持し、未復元であることを伝える。最後に切断する。
