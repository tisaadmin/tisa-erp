/**
 * An order's accessories & consumables lists: one main list, and add-on lists raised after it is approved for items needed
 * later (each with its own approval, so the approved main list stays as it was).
 * What counts for the project (buying, sending to site, progress): the main list (the approved one, else the latest not
 * sent back) plus every approved add-on list.
 */
type Sheet = { kind: string; status: string; createdAt: Date };

export const isAddon = (s: { kind: string }) => s.kind === 'ADDON';

/** The order's main list: the approved one, else the latest one not sent back. */
export function mainSheet<T extends Sheet>(sheets: T[]): T | undefined {
  const mains = sheets.filter((s) => !isAddon(s)).sort((a, b) => +b.createdAt - +a.createdAt);
  return mains.find((s) => s.status === 'APPROVED') ?? mains.find((s) => s.status !== 'REJECTED');
}

/** The lists that count for the project: the main list and the approved add-on lists. */
export function liveSheets<T extends Sheet>(sheets: T[]): T[] {
  const main = mainSheet(sheets);
  return [...(main ? [main] : []), ...sheets.filter((s) => isAddon(s) && s.status === 'APPROVED').sort((a, b) => +a.createdAt - +b.createdAt)];
}

export const sheetTitle = (s: { kind: string; seq: number; number: string }) => (isAddon(s) ? `${s.number} (add-on list ${s.seq})` : s.number);
