import type { RankedItem } from "../ranking/index.js";
import type { Block } from "./free-blocks.js";

export interface DayPlan {
  freeBlocks: Block[];
  placements: { commitmentId: string; blockIndex: number; start: string; end: string }[];
  unplaced: string[];
}

export function plan(i: {
  blocks: Block[];
  items: RankedItem[];
  effortOf: (commitmentId: string) => number;
}): DayPlan {
  // Block.minutes is rounded for display; placement capacity uses exact endpoints.
  const windows = i.blocks.map((b) => ({ cursor: Date.parse(b.start), end: Date.parse(b.end) }));
  const placements: DayPlan["placements"] = [];
  const unplaced: string[] = [];

  for (const item of i.items) {
    const effort = i.effortOf(item.commitmentId);
    if (!Number.isFinite(effort) || effort <= 0) {
      unplaced.push(item.commitmentId);
      continue;
    }

    const duration = effort * 60000;
    const index = windows.findIndex(({ cursor, end }) => cursor + duration <= end);
    const window = windows[index];
    if (!window) {
      unplaced.push(item.commitmentId);
      continue;
    }
    const start = window.cursor;
    const end = start + duration;
    placements.push({
      commitmentId: item.commitmentId,
      blockIndex: index,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    });
    window.cursor = end;
  }

  return { freeBlocks: i.blocks, placements, unplaced };
}
