// Testene bruker faste datoer, og lagreObservasjon avviser tider eldre enn 14 dager. Klokka fryses så de ikke går ut på dato.
import { mock } from 'node:test'
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-30T12:00:00Z') })
process.env.SUPABASE_URL = 'https://fake.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'nøkkel'
import { readFileSync } from 'node:fs'
const lagret = JSON.parse(readFileSync(new URL('./varsel_eksempel.json', import.meta.url), 'utf8'))
const kall: { url: string; init: RequestInit }[] = []
let arkivTomt = false
let finnesAllerede = false
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  kall.push({ url, init })
  let body: unknown = []
  if (url.includes('select=felt:data->felt')) body = [{ felt: lagret.felt }] // hentFelt: bare felt-delen
  else if (url.includes('varsel_siste')) body = [{ data: lagret }]
  else if (url.includes('/varsel?')) body = arkivTomt ? [] : [{ status: 'vatt' }] // arkivet sier vått
  if (url.includes('rpc/tidligere_varsel')) body = [{ tid: '2026-10-28T10:00:00Z', status: 'tort', ledetid_timer: 24 }, { tid: '2026-10-28T11:00:00Z', status: 'is', ledetid_timer: 23 }]
  if (url.includes('rpc/treffsikkerhet')) body = { antall: 3, antall_vurdert: 2, andel_riktig: 0.5 }
  if (url.includes('observasjoner?felt')) body = [{ tid: '2026-10-26T10:00:00Z', status: 'tort', predikert_status: 'vatt', riktig: false, kommentar: null, sig: true }]
  if (url.includes('observasjoner?tid=gte.')) body = [
    { felt: 'ekstraveggen', tid: '2026-10-30T08:00:00Z', status: 'is', sig: null },
    { felt: 'ekstraveggen', tid: '2026-10-29T08:00:00Z', status: 'tort', sig: true },
    { felt: 'bymuren', tid: '2026-10-28T08:00:00Z', status: 'fuktig', sig: false },
  ]
  if (url.includes('registrert=gte.')) body = finnesAllerede ? [{ id: 1 }] : [] // dobbeltklikk-sjekken
  if (init.method === 'POST' && url.endsWith('/observasjoner')) return new Response('', { status: 201 })
  return new Response(JSON.stringify(body), { status: 200 })
}) as typeof fetch
const k = await import('../lib/kilde.ts')
const assert = (c: unknown, m: string) => { if (!c) { console.log('FEIL', m); process.exit(1) } else console.log('OK', m) }

assert(k.brukerSupabase, 'supabase-modus')
const v = await k.hentVarsel('ekstraveggen', '2026-10-26T14:20:00+01:00')
assert(v && v.timer[0].tid === '2026-10-26T15:00:00+01:00', `første time er 15:00 (fikk ${v?.timer[0].tid})`)
assert(v!.siste_timer.length === 12 && v!.siste_timer[11].tid === '2026-10-26T14:00:00+01:00', 'siste 12 timer slutter 14:00')
assert(v!.sammendrag.status_na === v!.timer[0].status, 'sammendrag følger første time')
assert(v!.utdatert === false, 'ikke utdatert 2 t etter generering')
const gammel = await k.hentVarsel('ekstraveggen', '2026-10-26T20:00:00+01:00')
assert(gammel!.utdatert === true, 'utdatert etter 3+ timer')
// Modellens «is» vises som vått, og timen merkes så dagboksen kan si «is/snø»
assert(k.tilVisning('is') === 'vatt' && k.tilVisning('tort') === 'tort' && k.tilVisning('fuktig') === 'fuktig', 'is blir vått')
const isTime = { ...lagret.timer[0], status: 'is', status_tekst: 'Is/snø' }
const iset = k.vinduFraNa({ ...lagret, timer: [isTime, ...lagret.timer.slice(1)] }, new Date(Date.parse(isTime.tid) - 1800e3))
assert(iset.timer[0].status === 'vatt' && iset.timer[0].status_tekst === 'Vått' && iset.timer[0].is_sno === true, 'istime vises som vått')
assert(iset.sammendrag.status_na === 'vatt', 'sammendraget sier vått når modellen sier is')
const felt = await k.hentFelt()
assert(felt?.[0].slug === 'ekstraveggen', 'felt fra varsel_siste')
const obs = await k.hentObservasjoner('ekstraveggen')
assert(obs?.antall === 3 && obs.observasjoner[0].riktig === 0, 'observasjoner + treffsikkerhet')
assert(obs!.observasjoner[0].sig === true, 'sig leses fra observasjonen')
const [st, svar] = await k.lagreObservasjon('ekstraveggen', { status: 'tort', predikert_status: 'vatt', kommentar: '  helt\n tørt ', sig: true })
const post = kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!
const rad = JSON.parse(post.init.body as string)
assert(st === 201 && rad.riktig === false && rad.kommentar === 'helt tørt' && rad.felt === 'ekstraveggen', 'lagrer observasjon')
assert(rad.sig === true, 'sig lagres ved tørt')
assert((post.init.headers as Record<string, string>).Authorization === 'Bearer nøkkel', 'service-nøkkel i header')
// sig gir ikke mening når veggen er våt, og uten avkryssing lagres null (ikke false)
kall.length = 0
await k.lagreObservasjon('ekstraveggen', { status: 'vatt', sig: true })
const radVatt = JSON.parse(kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!.init.body as string)
assert(radVatt.sig === null, 'sig nulles ved vått')
kall.length = 0
await k.lagreObservasjon('ekstraveggen', { status: 'fuktig' })
const radUtenSig = JSON.parse(kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!.init.body as string)
assert(radUtenSig.sig === null, 'sig er null når den ikke er oppgitt')
assert(k.tilSig(1) === true && k.tilSig('0') === false && k.tilSig('') === null && k.tilSig(undefined) === null, 'sig fra Python-API-et (1/0/tom)')
const [s2] = await k.lagreObservasjon('ekstraveggen', { status: 'gjørme' })
assert(s2 === 422, 'avviser ugyldig status')
const [s3] = await k.lagreObservasjon('ekstraveggen', { status: 'tort', tid: '2030-01-01T00:00:00Z' })
assert(s3 === 422, 'avviser framtid')
const [s4] = await k.lagreObservasjon('ukjent', { status: 'tort' })
assert(s4 === 404, 'avviser ukjent felt')

// tid uten tidssone tolkes som norsk tid (vinter UTC+1, sommer UTC+2)
assert(k.tolkTid('2026-10-27T14:30:00').toISOString() === '2026-10-27T13:30:00.000Z', 'vintertid')
assert(k.tolkTid('2026-07-15T14:30:00').toISOString() === '2026-07-15T12:30:00.000Z', 'sommertid')
assert(k.tolkTid('2026-07-15T14:30:00Z').toISOString() === '2026-07-15T14:30:00.000Z', 'eksplisitt UTC beholdes')
assert(Number.isNaN(k.tolkTid('i går').getTime()), 'tull gir ugyldig dato')

// predikert status hentes fra arkivet, ikke fra klienten
kall.length = 0
const [s5, svar5] = await k.lagreObservasjon('ekstraveggen', { status: 'tort', tid: new Date(Date.now() - 3 * 3600e3).toISOString(), predikert_status: 'tort' })
const arkivKall = kall.find((c) => c.url.includes('/varsel?'))
const rad5 = JSON.parse(kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!.init.body as string)
assert(s5 === 201 && arkivKall && rad5.predikert_status === 'vatt' && rad5.riktig === false, 'arkivet vinner over klienten')

// dobbeltklikk: samme felt, tid og status rett etter hverandre gir ikke ny rad
finnesAllerede = true
kall.length = 0
const [sDup, svarDup] = await k.lagreObservasjon('ekstraveggen', { status: 'tort', tid: '2026-10-26T14:30:00' })
const dupSjekk = kall.find((c) => c.url.includes('registrert=gte.'))
assert(sDup === 200 && (svarDup as { duplikat?: boolean }).duplikat === true, 'dobbeltklikk gir 200 og duplikat')
assert(!kall.some((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner')), 'dobbeltklikk lagres ikke')
assert(dupSjekk!.url.includes('status=eq.tort') && dupSjekk!.url.includes('tid=eq.2026-10-26T13%3A30%3A00.000Z'), 'sjekker samme felt, tid og status')
finnesAllerede = false
assert(arkivKall!.url.includes('generert=lte.') && /tid=eq\.\d{4}-\d\d-\d\dT\d\d%3A00%3A00\.000Z/.test(arkivKall!.url), 'slår opp riktig time i arkivet')

// lokalt merkes observasjoner som dev
process.env.KLATREFORHOLD_KILDE = 'dev'
kall.length = 0
await k.lagreObservasjon('ekstraveggen', { status: 'tort', kilde: 'web' })
const rad6 = JSON.parse(kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!.init.body as string)
assert(rad6.kilde === 'dev', 'dev-merking fra miljøet')

// før arkivet startet: bruk siste varsels anslag for timen
arkivTomt = true
kall.length = 0
const time = lagret.siste_timer[3] // en time i siste_timer i eksempelvarselet
const midtITimen = new Date(Date.parse(time.tid) - 30 * 60e3).toISOString()
const [s7] = await k.lagreObservasjon('ekstraveggen', { status: 'tort', tid: midtITimen })
const rad7 = JSON.parse(kall.find((c) => c.init.method === 'POST' && c.url.endsWith('/observasjoner'))!.init.body as string)
assert(s7 === 201 && rad7.predikert_status === time.status, `reserve fra varsel_siste (${rad7.predikert_status} = ${time.status})`)
arkivTomt = false

// historikk: alle timer før nå, mens siste_timer fortsatt er kuttet til 12
const vh = await k.hentVarsel('ekstraveggen', '2026-10-26T14:20:00+01:00')
const forNa = [...lagret.siste_timer, ...lagret.timer].filter((t: { tid: string }) => Date.parse(t.tid) < Date.parse('2026-10-26T15:00:00+01:00'))
assert(vh!.historikk!.length === forNa.length && vh!.historikk!.at(-1)!.tid === '2026-10-26T14:00:00+01:00', `historikk har alle ${forNa.length} timer før nå`)
const etterNa = [...lagret.siste_timer, ...lagret.timer].filter((t: { tid: string }) => Date.parse(t.tid) >= Date.parse('2026-10-26T15:00:00+01:00'))
assert(vh!.framover!.length === etterNa.length && vh!.timer.length === Math.min(25, etterNa.length), 'framover har alle timer fra nå, timer bare neste døgn')

// varslet dagen før: utvalget gjøres i databasen, is vises som vått
kall.length = 0
const tidligere = await k.hentTidligereVarsel('ekstraveggen', new Date('2026-10-22T00:00:00Z'), new Date('2026-10-29T00:00:00Z'))
const rpc = kall.find((c) => c.url.endsWith('/rpc/tidligere_varsel'))
assert(rpc?.init.method === 'POST' && rpc.init.body === JSON.stringify({ p_felt: 'ekstraveggen', p_fra: '2026-10-22T00:00:00.000Z', p_til: '2026-10-29T00:00:00.000Z' }), 'spør databasen om én rad per time i vinduet')
assert(tidligere.length === 2 && tidligere[0].status === 'tort' && tidligere[1].status === 'vatt', 'varslet dagen før: is blir vått')
kall.length = 0
await k.hentObservasjoner('ekstraveggen', new Date('2026-10-22T00:00:00Z'))
assert(kall.some((c) => c.url.includes('observasjoner?felt') && c.url.includes('tid=gte.') && !c.url.includes('limit=10&')), 'observasjoner etter en dato')

// siste tilbakemelding per felt til forsiden: nyeste rad vinner, is vises som vått
kall.length = 0
const siste = await k.hentSisteTilbakemeldinger(['ekstraveggen', 'bymuren'], new Date('2026-10-27T12:00:00Z'))
assert(kall.length === 1 && kall[0].url.includes('tid=gte.2026-10-27T12%3A00%3A00.000Z') && kall[0].url.includes('order=tid.desc'), 'én spørring, filtrert på tid')
assert(siste.ekstraveggen?.status === 'vatt' && siste.ekstraveggen.tid === '2026-10-30T08:00:00Z' && siste.bymuren?.sig === false, 'nyeste per felt')
