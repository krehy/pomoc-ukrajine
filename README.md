# Web „Pomoc vojákům na Ukrajině“

Statický web + malý Cloudflare Worker, který čte veřejnou stránku transparentního
účtu KB 115246668/0100 a vrací pohyby jako JSON na adrese `/api/ucet`.

## Jak se data aktualizují
1. Platba dorazí na účet. KB ji na transparentní stránce ukáže **nejpozději do 15 minut**
   (uvádí to KB na stránce o transparentních účtech).
2. Worker si stránku KB stahuje sám **každých 5 minut** (cron) a ukládá ji do KV, takže web se načte hned.
3. Celkem: nová platba je na webu obvykle **do 20 minut**. Platby z jiných bank můžou trvat
   déle podle toho, kdy je banka odešle (mezibankovní platby jdou v dávkách nebo okamžitě).

## Poznámky k výdajům (co se koupilo)
Jirka je zadává na stránce **/sprava** (funguje i z mobilu): přihlásí se heslem, u každé
odchozí platby vyplní nadpis, popis a nahraje fotky nebo účtenky. Uloží se do Cloudflare KV
(binding `DATA`) a na webu se ukážou hned.

Heslo je šifrovaný secret `HESLO` u Workeru (Cloudflare > Workers > ukrajina-pomoc >
Settings > Variables and Secrets). Změna: tam, nebo `npx wrangler secret put HESLO`.
Po 5 špatných pokusech se daná IP adresa na 15 minut zablokuje.

## Další přepínače
- `?ukazka` na konci adresy ukáže web s ukázkovými daty.
- V `public/index.html` nahoře ve skriptu je `CFG` (text zprávy v QR platbě, skrývání čísel účtů dárců).
- Texty („Proč pomáháme“ atd.) jsou přímo v `public/index.html`, ať si je majitel účtu přepíše vlastními slovy.

## Nasazení
`npx wrangler deploy` (potřebuje účet Cloudflare, zdarma). Vlastní doménu lze přidat v Cloudflare.

## Náhledový obrázek pro sdílení
`public/og.png` je vyrenderovaný z `og-card.html` (1200×630), např. `google-chrome --headless=new --window-size=1200,630 --screenshot=public/og.png og-card.html`.

## Fotky
Ilustrační fotky z Unsplash (licence Unsplash, zdarma i bez uvedení autora, autoři jsou uvedeni v patičce).
Načítají se přímo z images.unsplash.com.

## Riziko
KB nemá oficiální API pro transparentní účty. Když KB změní web, stahování se může rozbít –
web pak ukáže hlášku a odkaz na originální výpis na kb.cz.
