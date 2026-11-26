-- Sig på feltet: klatreren kan krysse av for vann som siger ut av sprekker eller fra toppen.
-- Kolonnen ble opprettet for hånd i produksjon 26.11.2026; `if not exists` gjør filen trygg å kjøre der.
-- Null = ikke oppgitt. Nettsiden lagrer null når status er vått (sig gir ikke mening da).
alter table public.observasjoner add column if not exists sig boolean;
comment on column public.observasjoner.sig is 'Sig på veggen (vann fra sprekker/toppen) da klatreren var der. Null = ikke oppgitt; alltid null ved vått.';
