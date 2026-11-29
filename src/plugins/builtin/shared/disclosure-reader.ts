import { isCloudSessionRequired } from "./research-cloud-session";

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
 * Composes a clean, institutional Markdown document for `DetailReader`
 * (`bodyFormat: "markdown"`) across both `DISC` and `SEC` / `DES Filings`:
 * 1. Executive summary & bulleted key takeaways
 * 2. Clean English translation (for concise non-English notices when available)
 * 3. Full extracted document body (paragraphs/headings preserved, up to 40k chars)
 * 4. Original non-English title when translated
 */
export function formatDisclosureReaderMarkdown(input: {
  title: string;
  titleEn?: string | null;
  language?: string | null;
  summary: DisclosureReaderSummaryState;
  document?: DisclosureReaderDocumentState | null;
}): string {
  const sections: string[] = [];
  const { summary, document: doc } = input;
  const lang = (input.language ?? doc?.language ?? "").trim().toLowerCase();
  const translatedBody = summary.translatedBodyEn?.trim() || null;

  if (summary.loading) {
    sections.push("## Summary\n\n_Generating English summary and key takeaways..._");
  } else if (summary.summaryEn?.trim()) {
    const bullets = summary.summaryPoints.length
      ? "\n\n### Key Takeaways\n\n" +
        summary.summaryPoints.map((point) => `- ${point}`).join("\n")
      : "";
    sections.push(`## Summary\n\n${summary.summaryEn.trim()}${bullets}`);
  } else if (summary.error) {
    if (
      isCloudSessionRequired(summary.error) ||
      /\b401\b|unauthorized|authentication required|sign in|email verification/i.test(
        summary.error,
      )
    ) {
      sections.push(
        "## Summary\n\n_Sign in to generate an AI summary and English translation. The full document is below._",
      );
    } else if (!doc?.text) {
      sections.push(`## Summary\n\n_Summary unavailable: ${summary.error}_`);
    }
  }

  if (translatedBody) {
    sections.push(`## English Translation\n\n${translatedBody}`);
  }

  if (doc) {
    const docHeading =
      translatedBody && lang && lang !== "en" && lang !== "auto"
        ? `## Original Document (${lang.toUpperCase()})`
        : "## Full Document";

    if (doc.loading && !doc.text) {
      sections.push(`${docHeading}\n\n_Loading filing document..._`);
    } else if (doc.text?.trim()) {
      const truncationNote = doc.truncated
        ? "\n\n---\n\n_Document preview truncated at 40,000 characters. Use Open filing for the complete source document._"
        : "";
      sections.push(`${docHeading}\n\n${doc.text.trim()}${truncationNote}`);
    } else if (doc.error) {
      sections.push(
        `${docHeading}\n\n_Document text unavailable (${doc.error}). Use Open filing to view the original source file._`,
      );
    } else {
      sections.push(
        `${docHeading}\n\n_This filing appears to be a scanned image or binary attachment without extractable text. Use Open filing to view the original file._`,
      );
    }
  } else if (sections.length === 0) {
    sections.push(
      "## Summary\n\n_Open the original disclosure document for full details._",
    );
  }

  if (
    input.titleEn?.trim() &&
    input.title.trim() &&
    input.titleEn.trim() !== input.title.trim()
  ) {
    const langTag = lang && lang !== "auto" ? ` (${lang.toUpperCase()})` : "";
    sections.push(`### Original Title${langTag}\n\n${input.title.trim()}`);
  }

  return sections.join("\n\n");
}
