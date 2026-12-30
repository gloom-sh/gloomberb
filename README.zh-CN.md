<div align="center">

<img src="src/assets/gloomberb-logo.svg" alt="Gloom 标志" width="76" />

# Gloomberb

**开源金融市场研究工具。快速、键盘驱动、可扩展。**

<a href="#安装"><strong>安装</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/download/desktop"><strong>桌面版</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://term.gloom.sh"><strong>在浏览器中试用</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/discord">Discord</a>
&nbsp;&middot;&nbsp;
<a href="README.md">English</a>
&nbsp;&middot;&nbsp;
<a href="README.ja.md">日本語</a>
&nbsp;&middot;&nbsp;
<a href="README.tr.md">Türkçe</a>

<br />
<br />

<img src="docs/assets/gloom-desktop.webp" alt="Gloom 界面，显示 NVDA 的图表、期权链、公司详情与分析师评级。" width="840" />

<sub>由 <a href="https://adjacent.markets/?ref=gloomberb"><img src="docs/assets/adjacent.svg" alt="" width="12" height="12" /> Adjacent</a> 赞助支持</sub>

</div>

> 本文档为社区维护的简体中文翻译。若与 [英文原版 README](README.md) 有出入，以英文版为准。

行情、图表、财务报表、监管文件、期权、新闻和你的投资组合，都在一个用键盘操作的工作区里。可在终端、桌面应用和浏览器中运行。

## 安装

macOS 或 Linux：

```bash
curl -fsSL gloom.sh/install | bash
```

Windows，在 PowerShell 中：

```powershell
irm https://gloom.sh/install.ps1 | iex
```

在 macOS 或 Linux 上，也可通过 [Bun](https://bun.sh) 安装：

```bash
bun install -g @gloom-sh/terminal
```

在中国大陆，如果下载较慢，可以改用 npmmirror 安装。以下命令只选用已发布至少 24 小时的版本：

```bash
bun install -g @gloom-sh/terminal --registry https://registry.npmmirror.com --minimum-release-age 86400
```

然后运行 `gloom`。在 Apple Silicon Mac 上，脚本还会安装桌面应用。Homebrew、npm、Windows 桌面安装程序与手动下载见[安装指南（英文）](docs/installation.md)。

## 开始使用

按 `Ctrl+P`，输入一个功能：

| 输入 | 得到 |
|---|---|
| `DES AAPL` | 公司概览 |
| `GP NVDA` | 价格图表 |
| `FA MSFT` | 财务报表 |
| `OMON SPY` | 期权链 |
| `ERN` | 财报日历 |
| `MOST` | 今日涨跌幅最大的股票 |
| `ALRT` | 提醒 |
| `HELP` | 所有命令与快捷键 |

[功能目录（英文）](https://gloom.sh/docs/functions)里还有 100 多个。[使用指南（英文）](docs/usage.md)介绍快捷键、布局、投资组合与券商。

| `HM` 市场热力图 | `OVDV NVDA` 波动率曲面 |
|---|---|
| <img src="docs/assets/heatmap.webp" alt="按行业排列的美股热力图，绿色为上涨，红色为下跌。" width="420" /> | <img src="docs/assets/volatility-surface.webp" alt="NVDA 隐含波动率的三维曲面，按到期日与 Delta 排列。" width="420" /> |

## 在终端中

<img src="docs/assets/gloom-terminal.webp" alt="终端中的 Gloom：NVDA 图表、收益率曲线、期权链、涨跌榜与全球指数。" width="840" />

在支持 Kitty 图形协议的终端（如 Ghostty、Kitty、WezTerm）中，图表显示为清晰的图像；在其他终端中显示为文本。

功能也可以在 shell 中运行。脚本可加 `--json` 或 `--csv`：

```bash
gloom quote AAPL
gloom fn FA MSFT --json
```

## 数据与隐私

- **免费数据有延迟：** 报价延迟 15 分钟，新闻延迟 12 小时。付费方案提供实时数据。
- **应用采用 MIT 许可证，数据服务则不开源：** 行情与 Ask Gloom 来自托管服务 [Gloom Cloud](https://gloom.sh/cloud)。你可以[关闭它（英文）](docs/market-data-plugins.md#running-without-gloom-cloud)，改用自己的数据。
- **崩溃报告与使用统计**默认开启。见[发送哪些内容、如何关闭（英文）](docs/telemetry.md)。

## 插件与贡献

插件可添加面板、数据源、券商与命令。用 `gloom install gloom-sh/gloom-tv` 安装一个，或花几分钟[编写你的第一个面板（英文）](PLUGINS.md#your-first-pane)。

参与 Gloom 开发，请阅读[贡献指南（英文）](CONTRIBUTING.md)。

采用 [MIT 许可证](LICENSE)。基于 [OpenTUI](https://opentui.com/) 构建。[赞助 Gloom](https://gloom.sh/sponsor)。
