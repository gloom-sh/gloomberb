<div align="center">

<img src="src/assets/gloomberb-logo.svg" alt="Gloom のロゴ" width="76" />

# Gloomberb

**オープンソースの金融市場リサーチ。高速で、キーボードで操作でき、拡張できます。**

<a href="#インストール"><strong>インストール</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/download/desktop"><strong>デスクトップアプリ</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://term.gloom.sh"><strong>ブラウザーで試す</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/discord">Discord</a>
&nbsp;&middot;&nbsp;
<a href="README.md">English</a>
&nbsp;&middot;&nbsp;
<a href="README.zh-CN.md">简体中文</a>
&nbsp;&middot;&nbsp;
<a href="README.tr.md">Türkçe</a>

<br />
<br />

<img src="docs/assets/gloom-desktop.webp" alt="NVDA のチャート、オプションチェーン、企業の詳細、アナリストの評価を表示している Gloom。" width="840" />

<sub><a href="https://adjacent.markets/?ref=gloomberb"><img src="docs/assets/adjacent.svg" alt="" width="12" height="12" /> Adjacent</a> の支援を受けています</sub>

</div>

株価、チャート、財務情報、開示書類、オプション、ニュース、そしてあなたのポートフォリオを、キーボードで操作する 1 つのワークスペースにまとめています。ターミナル、デスクトップアプリ、ブラウザーで動きます。

## インストール

macOS または Linux：

```bash
curl -fsSL gloom.sh/install | bash
```

Windows では PowerShell で：

```powershell
irm https://gloom.sh/install.ps1 | iex
```

macOS と Linux では [Bun](https://bun.sh) でも：

```bash
bun install -g @gloom-sh/terminal
```

それから `gloom` を実行します。Apple Silicon では、スクリプトがデスクトップアプリもインストールします。Homebrew、npm、Windows のデスクトップ版インストーラー、手動でのダウンロードは[インストールガイド（英語）](docs/installation.md)にあります。

## はじめる

`Ctrl+P` を押して、機能を入力します：

| 入力 | 表示されるもの |
|---|---|
| `DES AAPL` | 企業の概要 |
| `GP NVDA` | 株価チャート |
| `FA MSFT` | 財務諸表 |
| `OMON SPY` | オプションチェーン |
| `ERN` | 決算カレンダー |
| `MOST` | 今日の値動きが大きい銘柄 |
| `ALRT` | アラート |
| `HELP` | すべてのコマンドとショートカット |

[機能カタログ（英語）](https://gloom.sh/docs/functions)には、ほかにも 100 以上の機能があります。ショートカット、レイアウト、ポートフォリオ、ブローカーについては[ユーザーガイド（英語）](docs/usage.md)で説明しています。

| `HM` マーケットのヒートマップ | `OVDV NVDA` ボラティリティ・サーフェス |
|---|---|
| <img src="docs/assets/heatmap.webp" alt="業種別の米国株ヒートマップ。緑は上昇、赤は下落。" width="420" /> | <img src="docs/assets/volatility-surface.webp" alt="NVDA のインプライド・ボラティリティを満期とデルタで表した 3D サーフェス。" width="420" /> |

## ターミナルで

<img src="docs/assets/gloom-terminal.webp" alt="ターミナルの Gloom。NVDA のチャート、イールドカーブ、オプションチェーン、値動きの大きい銘柄、世界の指数。" width="840" />

Ghostty、Kitty、WezTerm など Kitty グラフィックスに対応したターミナルでは、チャートが鮮明な画像で表示されます。それ以外ではテキストで描画されます。

機能はシェルからも実行できます。スクリプトでは `--json` か `--csv` を付けます：

```bash
gloom quote AAPL
gloom fn FA MSFT --json
```

## データとプライバシー

- **無料のデータは遅延します：** 株価は 15 分、ニュースは 12 時間です。有料プランではリアルタイムになります。
- **アプリは MIT ライセンスですが、データサービスはオープンソースではありません：** マーケットデータと Ask Gloom は、ホスト型の [Gloom Cloud](https://gloom.sh/cloud) から提供されます。[オフにして（英語）](docs/market-data-plugins.md#running-without-gloom-cloud)、自分のデータを使うこともできます。
- **クラッシュレポートと利用回数**の送信は、初期設定でオンです。[送信される内容とオフにする方法（英語）](docs/telemetry.md)を参照してください。

## プラグインとコントリビューション

プラグインは、ペイン、データソース、ブローカー、コマンドを追加します。`gloom install gloom-sh/gloom-tv` でインストールするか、数分で[最初のペインを作れます（英語）](PLUGINS.md#your-first-pane)。

Gloom 自体の開発に参加するには、[CONTRIBUTING.md（英語）](CONTRIBUTING.md)を読んでください。

[MIT ライセンス](LICENSE)。[OpenTUI](https://opentui.com/) で作られています。[Gloom をスポンサーする](https://gloom.sh/sponsor)。
