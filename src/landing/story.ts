// Shared scroll marks for the hero pour and the room section after it.
export const STORY = {
  pourEnd: 0.34,
  dockStart: 0.36,
  dockEnd: 0.5,
  meet: 0.5,
  work: 0.68,
  teach: 0.84,
} as const;

export const BEATS = [
  { kicker: "l.t1", title: "l.s1", body: "l.s1b" },
  { kicker: "l.t2", title: "l.s2", body: "l.s2b" },
  { kicker: "l.t3", title: "l.s3", body: "l.s3b" },
  { kicker: "l.t4", title: "l.s4", body: "l.s4b" },
] as const;

export function beatIndex(progress: number) {
  if (progress < STORY.meet) return 0;
  if (progress < STORY.work) return 1;
  if (progress < STORY.teach) return 2;
  return 3;
}
