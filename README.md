# Accounted Körjournal-importör

Ladda upp en hel månads körjournal (**CSV**, **Excel `.xlsx`** eller **PDF**) från WorkMirror, Lexus Link+, Toyota MyT, Volvo Cars, ABAX, Triplog eller egen mall, granska och snabbfyll ärenden per postområde, och importera + bokför allt direkt i **Accounted** via MCP.

Byggd för **Santa Claude 2026** (öppen källkod under MIT-licens).

![Körjournal-importör snabbfyllning och Skatteverket-kontroll](./docs/02-snabbfyll.png)

## Kom igång på 3 rader

Kräver endast **Node.js 18+** (inga externa npm-paket behövs!):

```bash
git clone https://github.com/kospai/accounted-korjournal-import.git
cd accounted-korjournal-import
npm start
```

Öppna `http://127.0.0.1:3456` i webbläsaren. Klicka på **"Testa med WorkMirror-exempel"** för att prova direkt, eller anslut din Accounted API-nyckel (`Inställningar -> API`).

## Vad verktyget löser

Accounteds inbyggda körjournal tar idag bara en resa i taget manuellt. Med Körjournal-importören kan du importera en hel månad på under 30 sekunder:

- **CSV, Excel (`.xlsx`) och PDF utan externa beroenden:** Inbyggd parser för komma/semikolon-CSV, komprimerade `.xlsx`-arbetsböcker och PDF-körjournaler (använder automatiskt `pdftotext` om det finns installerat, annars ren Node.js-parser).
- **Färdiga profiler + egen kolumnmappning:** Känner igen **WorkMirror**, **Lexus Link+ / Toyota MyT**, **Volvo Cars**, **ABAX / Triplog** och generiska svenska/engelska mallar.
- **Tjänst vs Privat automatiskt:** Privatresor filtreras bort direkt men kan bockas i om något blivit felklassat.
- **Snabbfyll per postområde (GPS-klustring):** Om 12 resor går till tre närliggande gator i t.ex. `75320 Uppsala` (inklusive hemresor) grupperas de i ett kort. Fyll i *Ärende* och *Besökt kund* en gång så uppdateras alla 12 resorna och regeln sparas i webbläsaren till nästa månad.
- **Skatteverket-kontroll & mätarställningsvakt:**
  - Rundar mätarställningar till heltal (Accounteds schema-krav) och sträcka till 1 decimal
  - Flaggar GPS-glapp och bakåthopp i mätarställningskedjan
  - Kontrollerar att ärende finns på varje resa och att regnr finns för förmånsbil
  - Räknar skattefri milersättning exakt enligt schablon (`25 kr/mil` egen bil, `12 kr/mil` förmånsbil bensin/diesel, `9,50 kr/mil` förmånsbil el)
- **Dubblettskydd mot Accounted:** Läser befintliga resor via `accounted_list_mileage_trips` och sparar externt rese-ID i anteckningen så samma månad inte importeras dubbelt.
- **Hela kedjan till bokfört verifikat + 7-årsunderlag:**
  - Importerar alla valda resor via `accounted_log_mileage_trip` (+ automatiskt godkännande via `accounted_approve_pending_operation`)
  - Valfritt bokför perioden som ett verifikat (`7331` mot `2820`, `2893` eller `1930`) via `accounted_book_mileage_period`
  - Bifogar original-PDF:en (eller genererar en komplett Skatteverket-PDF om källan var CSV/Excel) och kopplar den till verifikatet via `accounted_upload_document` + `accounted_link_document_to_voucher`.

## API-nyckel och säkerhet

- Servern lyssnar bara lokalt på `127.0.0.1:3456`.
- Din `gnubok_sk_...`-nyckel skickas enbart till Accounteds MCP-endpoint (`https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted`) och sparas aldrig på disk.
- Stöder **Demo-läge** och Accounteds **Testnycklar (`gnubok_sk_test_...`)** för helt säker testkörning.
- Rekommenderade API-nyckel-scopes: `payroll:read`, `payroll:write`, `pending_operations:approve`, samt `bookkeeping:write` och `documents:write` om du vill bokföra och bifoga PDF direkt.

## Skärmbilder och demo

- **Demovideo (25 sek):** [`docs/demo.mp4`](./docs/demo.mp4)
- **Bokföring och PDF-underlag direkt i dialogen:**

![Import och bokföring av milersättning på konto 7331](./docs/03-bokford.png)

## Bonus: Fristående Claude Skill

I [`skills/korjournal-manadsimport/SKILL.md`](./skills/korjournal-manadsimport/SKILL.md) finns även en fristående instruktionsfil (noll kod) som du kan ge direkt till Claude med Accounted MCP-koppling eller installera via `npx skills add kospai/accounted-korjournal-import`.

## Tester

```bash
npm test
```

## Licens

MIT. Se [LICENSE](./LICENSE).
