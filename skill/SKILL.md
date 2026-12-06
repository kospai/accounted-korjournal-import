---
name: korjournal-manadsimport
description: Importera en hel månads körjournal (CSV, Excel eller PDF) från WorkMirror, Lexus Link+, Toyota MyT, Volvo, ABAX m.fl. direkt till Accounted via MCP, med Skatteverket-kontroll, dubblettskydd, bokföring av milersättning (konto 7331) och PDF-underlag.
---

# Körjournal: Månadsimport till Accounted

Importera en hel månads resor från exporterade körjournalsfiler (CSV, Excel `.xlsx` eller PDF) in i Accounteds körjournal, kontrollera Skatteverkets krav, bokför skattefri milersättning och bifoga underlaget på verifikatet.

## När denna skill ska användas

- Användaren laddar upp eller klistrar in en körjournal (CSV, Excel eller PDF) från t.ex. **WorkMirror**, **Lexus Link+**, **Toyota MyT**, **Volvo Cars**, **ABAX**, **Triplog** eller en egen tabell.
- Användaren säger t.ex. *"Importera min körjournal för november"*, *"Lägg in månadens resor i Accounted"* eller *"Bokför milersättning från denna fil"*.

## Viktigt: Hitta körjournalsverktygen först

Körjournalsverktygen i Accounteds MCP ligger under sökkatalogen (`catalogVisibility: 'search'`). Innan du börjar, anropa alltid:

1. `accounted_search_tools({ query: "mileage" })` så att följande verktyg laddas:
   - `accounted_list_mileage_trips`
   - `accounted_log_mileage_trip`
   - `accounted_book_mileage_period`
2. Hämta även anställda vid behov via `accounted_list_employees({ active_only: true })` om filen har en kolumn för förare (`Driver` / `Förare`).

## Arbetsflöde (följ stegen i ordning)

### Steg 1: Läs och normalisera filen

Extrahera alla resor från den bifogade filen (CSV, Excel eller PDF):
- **Datum (`trip_date`):** Konvertera alltid till ISO-format `YYYY-MM-DD`.
- **Tjänst vs Privat:** Filtrera bort rader markerade som `Private`, `Privat`, `Personal` eller `Pendling` som standard. Redovisa hur många privatresor som filtrerades bort så användaren kan korrigera om något blivit felmärkt.
- **Sträcka (`distance_km`):** Om kolumnen anges i **mil**, multiplicera med 10 till km. Avrunda till **1 decimal** (t.ex. `49.6`).
- **Mätarställning (`odometer_start`, `odometer_end`):** Accounted kräver **heltal** och att `odometer_end > odometer_start`. Avrunda flyttal (t.ex. WorkMirrors `57819.8159999`) till närmaste heltal. Om start och slut blir lika på en mycket kort resa, utelämna mätarställning på just den raden.
- **Registreringsnummer (`vehicle_registration`):** Plocka från `Vehicle` / `Regnr`. Obligatoriskt enligt Skatteverket om fordonstypen är förmånsbil (`company_car_fossil` eller `company_car_electric`).
- **Externt ID:** Om filen har ett rese-ID (t.ex. WorkMirror `ID`), spara det i `notes` (t.ex. `WorkMirror #100122`) för säkert dubblettskydd.

### Steg 2: Skatteverket-kontroll och dubblettskydd

1. **Dubblettkontroll:** Anropa `accounted_list_mileage_trips({ from, to })` för periodens första till sista datum. Jämför befintliga resor mot filen (på rese-ID i `notes` eller samma datum + sträcka + startadress). Markera träffar som dubbletter och importera dem inte igen.
2. **Mätarställningsvakt:** Sortera alla resor (inklusive privata) kronologiskt per fordon. Om `odometer_start` på en resa hoppar bakåt (> 2 km) eller framåt (> 5 km) jämfört med föregående resas `odometer_end`, flagga det tydligt för användaren som ett GPS-glapp.
3. **Saknade fält (klustra frågorna!):**
   - Många GPS-system exporterar resor utan `Ärende` (`purpose`), men Skatteverket och Accounted kräver ärende på varje tjänsteresa.
   - **Gruppera destinationer efter postnummer och ort** (t.ex. om flera gator i `75320 Uppsala` förekommer 12 gånger inklusive hemresor, fråga **en gång** om ärende och besökt kund/plats för hela gruppen istället för att fråga om varje rad separat!).
   - Fråga samtidigt (i samma korta meddelande) om:
     1. **Fordonstyp** om den inte framgår: `own_car` (egen bil, 25 kr/mil), `company_car_fossil` (förmånsbil bensin/diesel, 12 kr/mil) eller `company_car_electric` (förmånsbil el, 9,50 kr/mil).
     2. **Anställd** om flera finns i bolaget (för motpart på verifikatet enligt BFL 5 kap 6-7 §).
     3. **Ärende & besökt kund/plats** för varje destinationsgrupp som saknar det.

### Steg 3: Visa kontrolltabell innan du skriver något

Presentera alltid en tydlig sammanfattning innan du stagar resor:
- Antal tjänsteresor som importeras (och hur många privata / dubbletter som hoppas över)
- Period (`from` till `to`), fordonstyp, regnr och eventuell anställd
- Eventuella mätarställningsvarningar
- Total sträcka i km och mil samt beräknad skattefri milersättning (`Math.round(totalMil * schablon * 100) / 100` kr)
- Be användaren svara t.ex. *"Ja, importera"* (och om de även vill bokföra perioden direkt efteråt samt mot vilket motkonto: `2820` skuld till anställda, `2893` skuld till aktieägare, eller `1930` redan utbetald från företagskonto).

### Steg 4: Importera resorna till Accounted

När användaren har bekräftat:
1. Anropa `accounted_log_mileage_trip` för varje godkänd tjänsteresa (en per etapp, med exakta mätarställningar och `notes` med externt ID).
2. Godkänn varje stagad resa direkt med `accounted_approve_pending_operation({ operation_id })` eftersom användaren nyss gav sitt uttryckliga godkännande i chatten (om API-nyckeln saknar `pending_operations:approve`, meddela användaren att resorna ligger redo under `/pending` i Accounted).
3. Håll användaren uppdaterad i klump vid större månader (t.ex. *"15 av 22 resor inlagda..."*).

### Steg 5: Valfritt - Bokför perioden och bifoga underlag

Om användaren vill bokföra månadens milersättning direkt:
1. Kontrollera att perioden inte spänner över ett årsskifte (schablonbeloppen gäller per kalenderår; dela annars upp per år).
2. Anropa `accounted_book_mileage_period({ from, to, entry_date, counter_account, employee_id })`.
3. Visa förhandsgranskningen (debet `7331`, kredit valt motkonto, exakt belopp och antal resor) och påminn om att bokförda verifikat inte kan raderas (BFL 5 kap 5 §).
4. Efter användarens bekräftelse, godkänn med `accounted_approve_pending_operation({ operation_id, confirmed: true })`.
5. **Bilaga (7 års arkivering):** Om originalfilen var en PDF, ladda upp den via `accounted_upload_document` och koppla den till det skapade verifikatet via `accounted_link_document_to_voucher` (+ godkänn). Om originalfilen var CSV/Excel, tipsa om att exportera en PDF-utskrift eller använda Accounted Körjournal-importören för att bifoga en körjournal-PDF på verifikatet.

## Regler du aldrig får bryta

- Hitta aldrig på ärende eller besökt kund utan användarens godkännande.
- Importera aldrig privatresor eller arbetsresor (hem till fast tjänsteställe) som skattefri milersättning.
- Räkna alltid milersättning på summan av mil per fordonstyp, avrundat till hela ören.
- Bokför aldrig ett verifikat utan att användaren först sett sammanfattningen och godkänt.
