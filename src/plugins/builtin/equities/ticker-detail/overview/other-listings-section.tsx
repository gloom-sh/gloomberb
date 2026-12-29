import { useEffect, useState } from "react";
import { ActionRow, PaneLinkMenu, SectionHeading } from "../../../../../components";
import { t, tf } from "../../../../../i18n";
import { Box } from "../../../../../ui";
import { FundamentalsGrid } from "./components";
import {
  DEFAULT_VISIBLE_OTHER_LISTINGS,
  otherListingsToStatFields,
  type OtherListingItem,
} from "./other-listings";

/**
 * DES Overview section listing the company's other verified trading lines
 * (home line, dual listings, ADRs/GDRs, Frankfurt/European lines, CEDEARs),
 * each clickable to open that listing's DES.
 */
export function OtherListingsSection({
  items,
  currentKey,
  width,
  onOpenListing,
  hideTitle,
}: {
  items: readonly OtherListingItem[];
  /** Resets the expanded fold when the pane moves to another listing. */
  currentKey: string;
  width: number;
  onOpenListing?: (ticker: string) => void;
  hideTitle?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [currentKey]);

  if (items.length === 0) return null;

  const foldable = items.length > DEFAULT_VISIBLE_OTHER_LISTINGS;
  const visible = foldable && !expanded ? items.slice(0, DEFAULT_VISIBLE_OTHER_LISTINGS) : items;
  const fields = otherListingsToStatFields(visible);

  return (
    <Box flexDirection="column">
      {!hideTitle && <SectionHeading title={t("Other Listings")} />}
      <PaneLinkMenu>
        <FundamentalsGrid fields={fields} width={width} columnGap={4} onOpenListing={onOpenListing} />
        {foldable && (
          <ActionRow
            label={expanded
              ? t("Show fewer listings")
              : tf("Show all {count} other listings", { count: items.length })}
            onPress={() => setExpanded((prev) => !prev)}
          />
        )}
      </PaneLinkMenu>
    </Box>
  );
}
