import type { NavItem } from "./html.js";

/** The night page's groups, in reading order: what needs me, what happened, how it compares, the detail. */
export const NIGHT_SECTIONS: readonly NavItem[] = [
  { id: "summary", label: "Summary" },
  { id: "story", label: "Story" },
  { id: "timeline", label: "Timeline" },
  { id: "agents", label: "Agents" },
  { id: "jobs", label: "Jobs" },
  { id: "rules", label: "Rules" },
  { id: "controls", label: "Controls" },
  { id: "changes", label: "Changes" },
];

/** The crew dashboard's groups, in reading order. */
export const CREW_SECTIONS: readonly NavItem[] = [
  { id: "tonight", label: "Tonight" },
  { id: "trends", label: "Trends" },
  { id: "history", label: "History" },
  { id: "rules", label: "Rules" },
  { id: "controls", label: "Controls" },
];
