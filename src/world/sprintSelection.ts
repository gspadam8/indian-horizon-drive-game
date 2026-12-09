/**
 * sprintSelection.ts — which sprint road, if any, the player has chosen.
 *
 * The menu (and a `?sprint=<road id>` link, like `?circuit=` for the lap circuits)
 * names a sprint road by its id. This module checks the id against the sprint
 * catalogue (sprint.ts) and returns the road, or null. Unknown ids are rejected, so
 * a mistyped link never builds a road that does not exist.
 *
 * Pure logic, no DOM, so it can be tested in Node.
 */

import { SPRINT_ROADS, type SprintRoad } from './sprint';

/** The sprint road with this id, or null if there is none. */
export function getSprintRoad(id: string | null | undefined): SprintRoad | null {
  if (!id) return null;
  return SPRINT_ROADS.find((r) => r.id === id) ?? null;
}

/**
 * The sprint road asked for in a page's query string (`?sprint=<id>`), or null.
 * `search` is `window.location.search`, or any string in the same form.
 */
export function sprintFromQuery(search: string): SprintRoad | null {
  const params = new URLSearchParams(search);
  return getSprintRoad(params.get('sprint'));
}

/** The ids of every sprint road, in catalogue order. */
export function sprintRoadIds(): string[] {
  return SPRINT_ROADS.map((r) => r.id);
}

/** The sprint road in use this run, or null when the game is on a lap circuit. */
let activeSprint: SprintRoad | null = null;

/** Record the sprint road chosen at start-up (null for a lap circuit). */
export function setActiveSprint(road: SprintRoad | null): void {
  activeSprint = road;
}

/** The sprint road in use, or null. The HUD reads this before the lap catalogue. */
export function getActiveSprint(): SprintRoad | null {
  return activeSprint;
}
