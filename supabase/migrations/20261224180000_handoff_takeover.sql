-- A handoff left waiting: 30 minutes after the till closed, anyone on staff but the giver may take it over,
-- with a note for the owner (the owner gets the note as a push).
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_till_op(jsonb)'::regprocedure);
  if position('takeover_note_needed' in d) > 0 then return; end if;
  if position(E'      if not (v_owner or prev.handed_to = v_uid or (prev.handed_to is null and prev.opened_by <> v_uid)) then\n        raise exception ''not_your_handoff'';\n      end if;' in d) = 0 then
    raise exception 'patch staff_till_op failed';
  end if;
  d := replace(d, E'      if not (v_owner or prev.handed_to = v_uid or (prev.handed_to is null and prev.opened_by <> v_uid)) then\n        raise exception ''not_your_handoff'';\n      end if;',
    E'      if not (v_owner or prev.handed_to = v_uid or (prev.handed_to is null and prev.opened_by <> v_uid)\n              or (prev.opened_by <> v_uid and v_at >= prev.closed_at + interval ''30 minutes'')) then\n        raise exception ''not_your_handoff'';\n      end if;\n      if not v_owner and prev.handed_to is not null and prev.handed_to <> v_uid and coalesce(trim(p->>''note''), '''') = '''' then\n        raise exception ''takeover_note_needed'';\n      end if;');
  execute d;
end $$;
