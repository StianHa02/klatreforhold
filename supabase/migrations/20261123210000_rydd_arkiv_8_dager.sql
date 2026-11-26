-- Kortere fullt vindu i databasen: 8 dager i stedet for 30, og daglig rydding i stedet for ukentlig.
-- Med 25 felt skriver timesjobben ca. 30 000 rader (ca. 6,6 MB) til varsel per døgn, tre ganger anslaget da
-- 30 dager ble valgt. Et fullt 30-dagersvindu er da ca. 200 MB alene, og gratisnivået (500 MB) nås på ett år.
-- Ingen trenger alle ledetider så lenge i databasen: nettsiden leser sju døgn (tidligere_varsel bruker ledetid
-- 24, som beholdes), verify.py og treningen bruker ledetidene som beholdes og radene rundt observasjoner,
-- og alle ledetider ligger i Parquet-arkivet fra natten etter (målt 23.11.2026: 621 750 rader i varsel,
-- hvorav 344 387 tynnbare eldre enn 8 dager, dvs. ca. 85 MB med stasjon_varsel; stabilt nivå ca. 145 MB lavere).
-- Regelen er uendret: bare standardverdien for p_dager og kjøreplanen. Sletter fortsatt bare døgn med kvittering.
begin;

create or replace function public.rydd_arkiv(p_dager integer default 8)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  grense timestamptz := now() - make_interval(days => p_dager);
  n_varsel bigint;
  n_stasjon bigint;
  n_tilstand bigint;
begin
  delete from public.varsel v
  where v.generert < grense
    and v.ledetid_timer not in (0, 3, 6, 12, 24, 48)
    and exists (
      select 1 from public.arkiv_eksport e
      where e.tabell = 'varsel' and e.dato = (v.generert at time zone 'UTC')::date)
    and not exists (
      select 1 from public.observasjoner o
      where o.felt = v.felt and o.kilde not in ('dev', 'test')
        and v.tid between o.tid - interval '3 hours' and o.tid + interval '3 hours');
  get diagnostics n_varsel = row_count;

  delete from public.stasjon_varsel s
  where s.generert < grense and s.ledetid_timer not in (0, 3, 6, 12, 24, 48)
    and exists (
      select 1 from public.arkiv_eksport e
      where e.tabell = 'stasjon_varsel' and e.dato = (s.generert at time zone 'UTC')::date);
  get diagnostics n_stasjon = row_count;

  delete from public.modelltilstand m
  where m.tid < now() - interval '30 days'
     or (m.tid < now() - interval '2 days' and extract(hour from m.tid at time zone 'UTC') <> 0);
  get diagnostics n_tilstand = row_count;

  return jsonb_build_object('varsel', n_varsel, 'stasjon_varsel', n_stasjon, 'modelltilstand', n_tilstand);
end;
$$;
revoke execute on function public.rydd_arkiv(integer) from public, anon, authenticated;
grant execute on function public.rydd_arkiv(integer) to service_role;

-- Daglig 04:00 UTC, etter arkiveksporten på Pi-en (03:37 norsk tid). Samme navn på nytt oppdaterer jobben.
select cron.schedule('rydd-arkiv', '0 4 * * *', 'select public.rydd_arkiv()');

notify pgrst, 'reload schema';
commit;
