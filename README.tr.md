<div align="center">

<img src="src/assets/gloomberb-logo.svg" alt="Gloom logosu" width="76" />

# Gloomberb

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

Fiyatlar, grafikler, finansallar, yasal bildirimler, opsiyonlar, haberler ve portföyünüz, klavyeden yönettiğiniz tek bir çalışma alanında. Terminalde, masaüstü uygulaması olarak ve tarayıcıda çalışır.

## Kurulum

macOS veya Linux:

```bash
curl -fsSL gloom.sh/install | bash
```

Windows, PowerShell içinde:

```powershell
irm https://gloom.sh/install.ps1 | iex
```

Her işletim sisteminde, [Bun](https://bun.sh) ile:

```bash
bun install -g @gloom-sh/terminal
```

Ardından `gloom` komutunu çalıştırın. Apple Silicon üzerinde betik, masaüstü uygulamasını da kurar. Homebrew, npm, Windows masaüstü yükleyicisi ve manuel indirmeler [kurulum kılavuzunda (İngilizce)](docs/installation.md) yer alır.

## Başlangıç

`Ctrl+P` tuşlarına basın ve bir işlev yazın:

| Yazın | Görün |
|---|---|
| `DES AAPL` | Şirkete genel bakış |
| `GP NVDA` | Fiyat grafiği |
| `FA MSFT` | Finansal tablolar |
| `OMON SPY` | Opsiyon zinciri |
| `ERN` | Bilanço takvimi |
| `MOST` | Günün en çok hareket edenleri |
| `ALRT` | Alarmlar |
| `HELP` | Tüm komutlar ve kısayollar |

[İşlev kataloğunda (İngilizce)](https://gloom.sh/docs/functions) 100'den fazlası daha var. [Kullanıcı kılavuzu (İngilizce)](docs/usage.md) kısayolları, düzenleri, portföyleri ve aracı kurumları anlatır.

| `HM` piyasa ısı haritası | `OVDV NVDA` volatilite yüzeyi |
|---|---|
| <img src="docs/assets/heatmap.webp" alt="Sektöre göre ABD hisselerinin ısı haritası; yeşil yükseliş, kırmızı düşüş." width="420" /> | <img src="docs/assets/volatility-surface.webp" alt="NVDA için vade ve deltaya göre üç boyutlu zımni volatilite yüzeyi." width="420" /> |

## Terminalde

<img src="docs/assets/gloom-terminal.webp" alt="Terminalde Gloom: NVDA grafiği, getiri eğrileri, opsiyon zinciri, en çok hareket edenler ve dünya endeksleri." width="840" />

Grafikler Ghostty, Kitty ve WezTerm gibi Kitty grafiklerini destekleyen terminallerde net görseller olarak, diğerlerinde metin olarak çizilir.

İşlevler kabuktan da çalışır. Betikler için `--json` veya `--csv` ekleyin:

```bash
gloom quote AAPL
gloom fn FA MSFT --json
```

## Veri ve gizlilik

- **Ücretsiz veriler gecikmelidir:** fiyatlar 15 dakika, haberler 12 saat. Ücretli planlar gerçek zamanlıdır.
- **Uygulama MIT lisanslıdır, veri hizmeti açık kaynak değildir:** piyasa verileri ve Ask Gloom, barındırılan [Gloom Cloud](https://gloom.sh/cloud) hizmetinden gelir. [Kapatıp (İngilizce)](docs/market-data-plugins.md#running-without-gloom-cloud) kendi verinizi kullanabilirsiniz.
- **Çökme raporları ve kullanım sayımları** varsayılan olarak açıktır. [Neler gönderildiğine ve nasıl kapatılacağına (İngilizce)](docs/telemetry.md) bakın.

## Eklentiler ve katkıda bulunma

Eklentiler panel, veri kaynağı, aracı kurum ve komut ekler. `gloom install gloom-sh/gloom-tv` ile birini kurun veya birkaç dakikada [ilk panelinizi yazın (İngilizce)](PLUGINS.md#your-first-pane).

Gloom'un kendisi üzerinde çalışmak için [CONTRIBUTING.md (İngilizce)](CONTRIBUTING.md) dosyasını okuyun.

[MIT lisanslıdır](LICENSE). [OpenTUI](https://opentui.com/) ile oluşturulmuştur. [Gloom'a sponsor olun](https://gloom.sh/sponsor).
