import { Box, ImageSurface, Text } from "../../ui";
import { colors } from "../../theme/colors";
import { normalizedHttpUrl } from "../../utils/url";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";

export interface RemoteImageProps {
  src: string;
  alt?: string;
  width: number;
  height?: number;
  label?: string;
}

export function RemoteImage({
  src,
  alt = "Image",
  width,
  height = 12,
  label = "image",
}: RemoteImageProps) {
  const language = useAppLanguage();
  const shownAlt = alt === "Image" ? zhOnlyText("Image", language) : alt;
  const shownLabel = label === "image" ? zhOnlyText("Image", language) : label;
  const resolvedWidth = Math.max(12, width);
  const imageUrl = normalizedHttpUrl(src);
  if (!imageUrl) return null;

  return (
    <ImageSurface
      src={imageUrl}
      alt={shownAlt}
      width={resolvedWidth}
      height={Math.max(4, height)}
      objectFit="contain"
    >
      <Box flexDirection="column">
        <Text fg={colors.textDim}>{shownLabel}</Text>
      </Box>
    </ImageSurface>
  );
}
