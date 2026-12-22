import { sidebarLabels } from '../../i18n/sidebarLabels';
import type { PinDotColor } from '../../types';

interface GroupOptions {
  runs: readonly string[];
  archivedRunIds?: ReadonlySet<string>;
  showArchivedRuns: boolean;
  hookAuthors?: ReadonlySet<string>;
  hasProjectHooks?: boolean;
  pinnedRuns: Readonly<Record<string, PinDotColor>>;
  runSections?: Readonly<Record<string, string>>;
  workspaceSections?: readonly string[];
  collapsedGroups?: readonly string[];
  runCardKeys: Readonly<Record<string, string>>;
  runUpdatedAt: Readonly<Record<string, number>>;
  today: number;
}

// A language change must not turn a custom section into a duplicate heading.
const reservedSectionNames = new Set(Object.entries(sidebarLabels).flatMap(([label, english]) => [label, english.toLowerCase()]));
export const isReservedSectionName = (name: string) => reservedSectionNames.has(name.trim().toLowerCase());
export const sectionKey = (name: string) => `section:${name}`;

/** Preserve the saved drag order within each group. Calendar days, not 24-hour
 * durations, keep local midnight stable across daylight saving transitions. */
export function groupSidebarRuns({ runs, archivedRunIds, showArchivedRuns, hookAuthors, hasProjectHooks,
  pinnedRuns, runSections = {}, workspaceSections = [], collapsedGroups, runCardKeys, runUpdatedAt, today }: GroupOptions) {
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const buckets: Record<string, string[]> = { '置顶': [], Ambient: [], '今天': [], '昨天': [], '更早': [] };
  const sections = new Map<string, string[]>();
  for (const name of workspaceSections) sections.set(name, []);
  for (const id of runs) {
    // Pinning or archiving temporarily hides a section member, not its destination.
    const section = runSections[id];
    if (section && !sections.has(section)) sections.set(section, []);
    if (Boolean(archivedRunIds?.has(id)) !== showArchivedRuns) continue;
    if (!showArchivedRuns && pinnedRuns[id]) buckets['置顶'].push(id);
    else if (!showArchivedRuns && section) sections.get(section)!.push(id);
    else if (!showArchivedRuns && hookAuthors?.has(id)) buckets.Ambient.push(id);
    else {
      const key = runCardKeys[id] ?? id;
      const updated = runUpdatedAt[id] ?? (key.startsWith('pending-') ? Number(key.slice(8)) : 0);
      buckets[updated >= today ? '今天' : updated >= yesterday.getTime() ? '昨天' : '更早'].push(id);
    }
  }

  // Explicit names are literal, not translation keys. Keep their order stable
  // when a message promotes a card or the user reorders cards within a section.
  const sectionNames = [...sections.keys()].sort((a, b) => a.localeCompare(b));
  const collapsed = new Set(collapsedGroups);
  const groups: { key: string; label: string; isSection: boolean; collapsed: boolean; ids: string[]; start: number }[] = [];
  let start = 0;
  let total = 0;
  function add(label: string, ids: string[], isSection = false) {
    const key = isSection ? sectionKey(label) : showArchivedRuns ? `archive:${label}` : label;
    // Deleting, archiving or pinning the last writer must not strand a live Hook.
    const managerOnly = key === 'Ambient' && !ids.length && hasProjectHooks;
    if (!ids.length && !isSection && !managerOnly) return;
    const folded = !managerOnly && collapsed.has(key);
    // Drag offsets and multi-select refer only to cards currently on screen.
    // Preserve the persisted fold key and literal names of custom sections.
    groups.push({ key, label: key === 'Ambient' ? 'Ambient Hook' : label, isSection, collapsed: folded, ids: folded ? [] : ids, start });
    total += ids.length;
    if (!folded) start += ids.length;
  }
  add('置顶', buckets['置顶']);
  if (!showArchivedRuns) for (const name of sectionNames) add(name, sections.get(name)!, true);
  for (const label of ['Ambient', '今天', '昨天', '更早']) add(label, buckets[label]);
  return { groups, sectionNames, total };
}
