<div align="center">

<img src="src/assets/gloomberb-logo.svg" alt="Gloom logosu" width="76" />

# Gloom

**Açık kaynaklı finansal piyasa araştırması. Hızlı, klavye odaklı ve genişletilebilir.**

<a href="#kurulum"><strong>Kurulum</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/download/desktop"><strong>Masaüstü uygulaması</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://term.gloom.sh"><strong>Tarayıcıda dene</strong></a>
&nbsp;&middot;&nbsp;
<a href="https://gloom.sh/discord">Discord</a>
&nbsp;&middot;&nbsp;
<a href="README.md">English</a>
&nbsp;&middot;&nbsp;
<a href="README.zh-CN.md">简体中文</a>
&nbsp;&middot;&nbsp;
<a href="README.ja.md">日本語</a>

<br />
<br />

<img src="docs/assets/gloom-desktop.webp" alt="NVDA için grafik, opsiyon zinciri, şirket detayları ve analist derecelendirmelerini gösteren Gloom." width="840" />

<sub><a href="https://adjacent.markets/?ref=gloomberb"><img src="docs/assets/adjacent.svg" alt="" width="12" height="12" /> Adjacent</a> tarafından desteklenmektedir</sub>

</div>

Fiyatlar, grafikler, finansallar, yasal bildirimler, opsiyonlar, haberler ve portföyünüz; hepsi klavyeden yönettiğiniz tek bir çalışma alanında. Şirket detayları için `DES AAPL` veya grafik için `GP NVDA` yazın. Terminalinizde (macOS, Linux, Windows), masaüstü uygulaması olarak (macOS, Windows) ve tarayıcıda çalışır.

## Kurulum

macOS veya Linux:

```bash
curl -fsSL gloom.sh/install | bash
```

Windows, PowerShell içinde:

```powershell
irm https://gloom.sh/install.ps1 | iex
```

Her üç işletim sisteminde de [Bun](https://bun.sh) ile:

```bash
bun install -g @gloom-sh/terminal
```

`npm install -g @gloom-sh/terminal` da çalışır, ancak komut Bun üzerinde çalıştığı için önce [Bun](https://bun.sh) kurun.

Ardından `gloom` komutunu çalıştırın (eski adı olan `gloomberb` de hâlâ çalışır, Windows PowerShell kurulumu dışında). Apple Silicon üzerinde betik, masaüstü uygulaması Gloom.app'i de kurar. Homebrew, Windows masaüstü yükleyicisi ve manuel indirmeler [kurulum kılavuzunda](docs/installation.md) yer almaktadır.

Grafikler Ghostty, Kitty ve WezTerm gibi Kitty uyumlu terminallerde görsel olarak, diğerlerinde ise metin olarak çizilir.

## Başlangıç

Komut çubuğunu açmak için `Ctrl+P`, hisse senedi kodu aramak için `` ` `` tuşuna basın. `HELP` tüm komutları ve kısayolları listeler; bunları [işlev kataloğunda](https://gloom.sh/docs/functions) da bulabilirsiniz.

Terminalde `gloom quote AAPL` komutu AAPL fiyatını gösterir; betiklerde kullanmak için `--json` ekleyin. [Kullanıcı kılavuzu](docs/usage.md) grafikleri, kısayolları, komut satırı arayüzünü ve aracı kurum hesaplarınızı SnapTrade ile bağlamayı anlatır.

## Veri ve gizlilik

Ücretsiz piyasa verileri gecikmelidir: fiyatlar 15 dakika, haberler 12 saat. Plus ve Pro gerçek zamanlı veri ekler. Piyasa verileri ve Ask Gloom, açık kaynak olmayan barındırılan bir hizmet olan [Gloom Cloud](https://gloom.sh/cloud) üzerinden sağlanır; uygulamanın kendisi MIT lisanslıdır. Bkz. [neler açık kaynak, neler değil](docs/open-source.md).

Çökme raporları ve kullanım sayımları kapatılabilir: [neler gönderilir](docs/telemetry.md).

## Eklentiler ve katkıda bulunma

Eklentiler yeni paneller, veri kaynakları, aracı kurumlar ve komutlar ekler. GitHub'dan bir eklentiyi `gloom install gloom-sh/gloom-tv` ile kurabilir veya [eklenti kılavuzu](PLUGINS.md#your-first-pane) ile kendinizinkini oluşturabilirsiniz. Gloom'un kendisi üzerinde çalışmak için `git clone --filter=blob:none https://github.com/gloom-sh/gloomberb.git` ile klonlayın ve [CONTRIBUTING.md](CONTRIBUTING.md) dosyasını okuyun.

[MIT lisanslıdır](LICENSE). [OpenTUI](https://opentui.com/) ile oluşturulmuştur. [Gloom'a Sponsor Olun](https://gloom.sh/sponsor).
