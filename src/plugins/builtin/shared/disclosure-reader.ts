import { t, tf } from "../../../i18n";
import { escapeMarkdown } from "../../../utils/markdown";
import { isCloudSessionRequired } from "./research-cloud-session";

/** A language code as a heading may name it (`ja`, `zh-hant`); anything else names none. */
function languageTag(language: string | null | undefined): string {
  const tag = (language ?? "").trim().toLowerCase();
  return /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/.test(tag) ? tag : "";
}

export interface DisclosureReaderSummaryState {
  loading: boolean;
  error: string | null;
  summaryEn: string | null;
  summaryPoints: string[];
  translatedBodyEn?: string | null;
  model: string | null;
}

export interface DisclosureReaderDocumentState {
  loading: boolean;
  error: string | null;
  text: string | null;
  truncated: boolean;
  language?: string | null;
}

/**
 * Composes a clean, institutional Markdown document for `DetailReader` (`bodyFormat: "markdown"`)
 * across both `DISC` and `SEC` / `DES Filings`: 1.
 */
export function formatDisclosureReaderMarkdown(input: {
  title: string;
  useOriginalTitle?: boolean;
  titleEn?: string | null;
  language?: string | null;
  summary: DisclosureReaderSummaryState;
  document?: DisclosureReaderDocumentState | null;
}): string {
  const sections: string[] = [];
  const { summary, document: doc } = input;
  const lang = languageTag(input.language ?? doc?.language);
  const translatedBody = summary.translatedBodyEn?.trim() || null;

  if (summary.loading) {
    sections.push(`## ${t("Summary")}\n\n_${t("Generating English summary and key takeaways...")}_`);
  } else if (summary.summaryEn?.trim()) {
    // Written from the issuer's words in markdown: its own marks stay, its links and headings do not.
    const bullets = summary.summaryPoints.length
      ? `\n\n### ${t("Key Takeaways")}\n\n` +
        summary.summaryPoints.map((point) => `- ${escapeMarkdown(point, { styles: true })}`).join("\n")
      : "";
    sections.push(`## ${t("Summary")}\n\n${escapeMarkdown(summary.summaryEn.trim(), { styles: true })}${bullets}`);
  } else if (summary.error) {
    if (
      isCloudSessionRequired(summary.error) ||
      /\b401\b|unauthorized|authentication required|sign in|email verification/i.test(
        summary.error,
      )
    ) {
      sections.push(
        `## ${t("Summary")}\n\n_${t("Sign in to generate an AI summary and English translation. The full document is below.")}_`,
      );
    } else if (!doc?.text) {
      sections.push(`## ${t("Summary")}\n\n_${tf("Summary unavailable: {error}", { error: escapeMarkdown(summary.error) })}_`);
    }
  }

  if (translatedBody) {
    // Written in markdown: its own marks stay, its links and headings do not.
    sections.push(`## ${t("English Translation")}\n\n${escapeMarkdown(translatedBody, { styles: true })}`);
  }

  if (doc) {
    const docHeading =
      translatedBody && lang && lang !== "en" && lang !== "auto"
        ? `## ${t("Original Document")} (${lang.toUpperCase()})`
        : `## ${t("Full Document")}`;

    if (doc.loading && !doc.text) {
      sections.push(`${docHeading}\n\n_${t("Loading filing document...")}_`);
    } else if (doc.text?.trim()) {
      const truncationNote = doc.truncated
        ? `\n\n---\n\n_${t("Document preview truncated at 40,000 characters. Use Open filing for the complete source document.")}_`
        : "";
      sections.push(`${docHeading}\n\n${escapeMarkdown(doc.text.trim())}${truncationNote}`);
    } else if (doc.error) {
      sections.push(
        `${docHeading}\n\n_${tf("Document text unavailable ({error}). Use Open filing to view the original source file.", { error: escapeMarkdown(doc.error) })}_`,
      );
    } else {
      sections.push(
        `${docHeading}\n\n_${t("This filing appears to be a scanned image or binary attachment without extractable text. Use Open filing to view the original file.")}_`,
      );
    }
  } else if (sections.length === 0) {
    sections.push(
      `## ${t("Summary")}\n\n_${t("Open the original disclosure document for full details.")}_`,
    );
  }

  if (
    input.titleEn?.trim() &&
    input.title.trim() &&
    input.titleEn.trim() !== input.title.trim()
  ) {
    const langTag = lang && lang !== "auto" ? ` (${lang.toUpperCase()})` : "";
    const heading = input.useOriginalTitle ? t("English Title") : t("Original Title") + langTag;
    const alternate = input.useOriginalTitle ? input.titleEn.trim() : input.title.trim();
    sections.push(`### ${heading}\n\n${escapeMarkdown(alternate)}`);
  }

  return sections.join("\n\n");
}
