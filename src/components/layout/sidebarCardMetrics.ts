// Shared by CSS, workspace card animations and conversation list virtualization.
// Use the same SVG viewport for the Add icons and static conversation dots
// so browser pixel rounding preserves their common vertical axis.
export const SIDEBAR_ICON_SIZE = 17;
export const CARD_HEIGHT = 31;
export const CARD_GAP = 2;
// Both cards and folded headings already contribute 2px below their box.
export const GROUP_MARGIN = 8 - CARD_GAP;
