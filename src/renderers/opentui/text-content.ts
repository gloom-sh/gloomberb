import { RGBA, StyledText as OpenTuiStyledText, TextAttributes as OpenTuiTextAttributes } from "@opentui/core";
import type { ReactNode } from "react";
import { TextAttributes, type TextProps } from "../../ui/host";
import { withoutControlCharacters } from "../../utils/untrusted-text";

export function mapTextAttributes(appAttributes: number | undefined, props?: TextProps): number | undefined {
  const flags = typeof appAttributes === "number" ? appAttributes : 0;
  let attributes = 0;
  if (flags & TextAttributes.BOLD || props?.bold) attributes |= OpenTuiTextAttributes.BOLD;
  if (flags & TextAttributes.UNDERLINE || props?.underline) attributes |= OpenTuiTextAttributes.UNDERLINE;
  if (flags & TextAttributes.INVERSE || props?.inverse) attributes |= OpenTuiTextAttributes.INVERSE;
  if (flags & TextAttributes.DIM || props?.dim) attributes |= OpenTuiTextAttributes.DIM;
  if (flags & TextAttributes.ITALIC || props?.italic) attributes |= OpenTuiTextAttributes.ITALIC;
  if (flags & TextAttributes.STRIKETHROUGH || props?.strikethrough) attributes |= OpenTuiTextAttributes.STRIKETHROUGH;
  return attributes || undefined;
}

function mapColor(color: unknown): unknown {
  return typeof color === "string" ? RGBA.fromHex(color) : color;
}

/**
 * Every string drawn in the terminal goes through here: a chat message, a
 * name, a headline or a share reaches the screen as the text it is, without
 * control characters (withoutControlCharacters). Colour and weight come from
 * styled chunks, so no text needs an escape sequence of its own.
 */
export function mapTextContent(content: unknown): unknown {
  if (!content) return content;
  if (typeof content === "string") return withoutControlCharacters(content);
  if (
    typeof content === "object"
    && Array.isArray((content as { chunks?: unknown }).chunks)
  ) {
    return new OpenTuiStyledText((content as { chunks: Array<Record<string, unknown>> }).chunks.map((chunk) => ({
      ...chunk,
      text: typeof chunk.text === "string" ? withoutControlCharacters(chunk.text) : chunk.text,
      fg: mapColor(chunk.fg),
      bg: mapColor(chunk.bg),
      attributes: mapTextAttributes(chunk.attributes as number | undefined),
    })) as any);
  }
  return content;
}

/** The text children of a text element, as mapTextContent draws a string. Elements in them map their own. */
export function plainTextChildren(children: ReactNode): ReactNode {
  if (typeof children === "string") return withoutControlCharacters(children);
  if (!Array.isArray(children)) return children;
  let plain: ReactNode[] | null = null;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index] as ReactNode;
    const mapped = plainTextChildren(child);
    if (mapped === child) continue;
    plain ??= [...children];
    plain[index] = mapped;
  }
  return plain ?? children;
}
