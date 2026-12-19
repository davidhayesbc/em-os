import type { LocalDate } from "@emos/api-contract";

export interface DayPlansRepo {
  /** Missing or unreadable plans return null; salvageable plans may need a rewrite. */
  get(localDate: LocalDate): { ids: string[]; needsRepair: boolean } | null;
  set(localDate: LocalDate, ids: string[]): void;
}
