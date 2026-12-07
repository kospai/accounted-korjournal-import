# Färdiga inlägg för #santa-claude på Discord

Eftersom Santa Claude tillåter flera bidrag (ett inlägg per bidrag) kan du skicka in **både** Bygget och Skillen!

---

## Bidrag 1 (Klass: Bygge)

**Accounted Körjournal-importör (CSV, Excel & PDF -> Accounted via MCP)**

Importera en hel månads körjournal från WorkMirror, Lexus Link+, Toyota MyT, Volvo, ABAX m.fl. med automatisk privat/tjänst-filtrering, GPS-klustring för 1-klicks ärendefyllning, mätarställningsvakt, dubblettskydd, bokföring på konto 7331 och automatiskt PDF-underlag på verifikatet.

[Bifoga `docs/demo.mp4` eller skärmbilderna i `docs/`]

Repo: https://github.com/kospai/accounted-korjournal-import

Kom igång (kräver bara Node.js 18+, noll externa paket):
1. `git clone https://github.com/kospai/accounted-korjournal-import && cd accounted-korjournal-import`
2. `npm start` och öppna `http://127.0.0.1:3456`
3. Dra in din CSV/Excel/PDF (eller klicka "Testa med WorkMirror-exempel") och anslut din Accounted API-nyckel.

---

## Bidrag 2 (Klass: Skill)

**Skill: Körjournal-månadsimport (CSV, Excel & PDF till Accounted)**

En instruktionsfil som låter Claude läsa in en hel månads körjournal från WorkMirror eller bilappar, filtrera privatresor, klustra adresser per postnummer för snabb ärendefyllning, kontrollera mätarglapp och dubbletter samt logga och bokföra milersättningen (konto 7331) direkt via Accounted MCP.

Fil: https://github.com/kospai/accounted-korjournal-import/blob/main/skills/korjournal-manadsimport/SKILL.md

Kom igång:
1. Koppla Accounted MCP i Claude (https://www.accounted.se/docs/api/anslut-claude).
2. Installera via `npx skills add kospai/accounted-korjournal-import` eller lägg in `SKILL.md` som projektinstruktion i Claude.
3. Dra in månadens körjournal (CSV, Excel eller PDF) och skriv "Importera min körjournal".
