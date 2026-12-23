"use client";

import type { OptionGroup } from "@/lib/types";
import { cx } from "@/components/ui";

/** Choice chips for an item's option groups (sugar, spicy...). Shared by staff and customer sheets. */
export function ChoicePicker({ groups, sel, onChange, n }: { groups: OptionGroup[]; sel: Record<string, string>; onChange: (s: Record<string, string>) => void; n: (x: { name_ar: string; name_en: string }) => string }) {
  return (
    <>
      {groups.map((g) => (
        <fieldset key={g.id} className="grid gap-2">
          <legend className="font-semibold mb-1">{n(g)}</legend>
          <div className="flex flex-wrap gap-2">
            {g.choices.map((c) => (
              <button key={c.id} type="button" data-choice={`${g.id}:${c.id}`} onClick={() => onChange({ ...sel, [g.id]: c.id })}
                className={cx("h-11 px-4 rounded-[2px] border-2 font-semibold", sel[g.id] === c.id ? "bg-strong text-bg border-strong" : "bg-surface border-line")}>
                {n(c)}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
    </>
  );
}

export const selOf = (opts: { group_id: string; choice_id: string }[]) => Object.fromEntries(opts.map((o) => [o.group_id, o.choice_id]));
export const selList = (groups: OptionGroup[], sel: Record<string, string>) => groups.filter((g) => sel[g.id]).map((g) => ({ group_id: g.id, choice_id: sel[g.id] }));
