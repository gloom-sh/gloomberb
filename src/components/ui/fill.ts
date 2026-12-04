/**
 * Box props for what sits under a pane's header zone (tabs, query bar, figures) on the desktop and the
 * web: it takes the space left in its column by flex and ends at the pane footer.
 */
export const FILL_REST = { flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0 } as const;
