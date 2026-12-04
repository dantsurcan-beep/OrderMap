================================================================================
                        ORDERMAP TERMINAL — GHID COMPLET
           Lichiditate Multi-Exchange, Microstructură & Whale Tape
================================================================================

Adresă locală în browser: http://127.0.0.1:3840
Active monitorizate:      BTC, ETH, SOL, UNI, PEPE (taste rapide 1–5)
Burse conectate live:     Binance Futures (BN-F), Binance Spot (BN-S), OKX Swap


--------------------------------------------------------------------------------
1. DESCRIEREA APLICAȚIEI ȘI A CELOR 3 PANOURI PRINCIPALE
--------------------------------------------------------------------------------

OrderMap este un terminal local de analiză a fluxului de ordine (Order Flow) și
a lichidității în timp real. Aplicația agregă simultan registrele de ordine
(Order Book), tranzacțiile agresive, rata de finanțare (Funding) și Open Interest
de pe Binance Futures, Binance Spot și OKX Perpetual Swap, oferind o imagine
clară a locului în care sunt poziționați jucătorii mari.

Interfața este împărțită în 3 panouri principale:

  [1] DEPTH LADDER (Panoul din stânga — Registrul de ordine agregat)
      Afișează nivelurile de lichiditate pasivă (ordine Limit):
      - Partea de sus (roșu): ASKS (ordine de vânzare deasupra prețului).
      - Banda centrală: Prețul curent (Mid-Price), Spread-ul, Basis F-S și
        raportul de lichiditate pe primele 5 niveluri (Top 5 Bid / Ask).
      - Partea de jos (verde): BIDS (ordine de cumpărare sub preț).
      - Coloane: PREȚ | DIST % (distanța față de mid) | VOLUM USD | VÂRSTĂ / Δ
        (vechimea nivelului și variația de volum în ultimele 10 secunde).
      - Zidurile majore sunt evidențiate cu galben și simbolul "★".
      - Moduri de afișare: "Nivel" (volumul fiecărui nivel) sau "Cumul."
        (volum cumulat de la preț până la nivelul respectiv).
      - Interacțiuni utile:
        * Hover pe orice rând: arată defalcarea exactă pe burse (BN-F/BN-S/OKX).
        * Click pe preț: fixează o linie de referință (Pin) pe Ladder & Heatmap.
        * Shift + Click pe preț: deschide Notițele și inserează automat valorile
          live ale pieței pentru nivelul respectiv.

  [2] HEATMAP LICHIDITATE (Panoul central — Harta termică istorică)
      Înregistrează 1 snapshot pe secundă al registrului de ordine și desenează
      evoluția lichidității pasive în timp (ultimele 15m / 20m / 30m):
      - Linia galbenă continuă: traiectoria prețului Mid-Price.
      - Zonele luminoase / intense: ziduri mari de lichiditate care atrag
        prețul (efect de magnet) sau acționează ca suport/rezistență.
      - Palete de culori:
        * Thermal: albastru închis -> violet -> portocaliu -> auriu (intensitate).
        * Bid/Ask: verde pentru ordine Bid, roșu pentru Ask, auriu pentru ziduri
          foarte mari.
      - Marcaje automate pe grafic:
        * ◆ SPOOF (romb violet): zid mare retras brusc fără execuție reală.
        * ● ABSORBȚIE (cerc cyan): volum agresiv mare absorbit de un zid pasiv.
      - Hover pe grafic: afișează ora (România), prețul, lichiditatea de la
        acel moment și detaliile marcajelor SPOOF / ABSORBȚIE.

  [3] MICROSTRUCTURĂ LIVE + WHALE TAPE (Panoul din dreapta)
      Împărțit în două zone complementare:
      - Sus — MICROSTRUCTURĂ LIVE: indicatori cantitativi în timp real:
        OBI (±0.5% și ±1.0%), CVD Spot vs Futures (1m, 5m, 15m + grafic
        sparkline pe 15m), Funding Rate (BN-F / OKX + countdown Next FR) și
        Open Interest total cu direcția de evoluție.
      - Jos — WHALE TAPE (USD): fluxul live al ordinelor agresive (Market) de
        valoare mare, agregate pe ferestre de 200ms per bursă și direcție.
        Fiecare balenă primește un nivel de intensitate (N1 – N4), evidențiat
        vizual și semnalizat audio. Butonul "Golește" curăță vizual lista.


--------------------------------------------------------------------------------
2. EXPLICAȚIA INDICATORILOR ȘI INTERPRETAREA PRACTICĂ ÎN TRADING
--------------------------------------------------------------------------------

  • OBI ±0.5% și OBI ±1.0% (Order Book Imbalance)
    Ce măsoară: Dezechilibrul procentual dintre lichiditatea pasivă de cumpărare
    (Bids) și cea de vânzare (Asks) pe o rază de ±0.5% (apropiat de preț,
    reacție rapidă) și ±1.0% (structură mai amplă) față de prețul curent.
    Interpretare practică:
    - OBI puternic pozitiv (verde, ex. +20%...+60%): suport pasiv dominant sub
      preț; scăderile sunt frânate mai ușor.
    - OBI puternic negativ (roșu, ex. -20%...-60%): ofertă pasivă masivă
      deasupra prețului; creșterile întâmpină rezistență.
    - Atenție: OBI extrem fără execuție pe Tape/CVD poate fi manipulat prin
      spoofing. Folosește OBI împreună cu CVD și vârsta zidurilor din Ladder.

  • CVD SPOT vs FUTURES (Cumulative Volume Delta — 1m, 5m, 15m + Sparkline)
    Ce măsoară: Diferența netă dintre cumpărările agresive la piață (Market Buy)
    și vânzările agresive (Market Sell), separată pe piața Spot (linie cyan) și
    piața Futures (linie portocalie).
    Interpretare practică:
    - Spot CVD crește + Futures CVD crește: trend ascendent sănătos, susținut de
      cerere reală (spot) și momentum (futures).
    - Prețul crește doar pe Futures CVD, dar Spot CVD stagnează sau scade:
      mișcare fragilă bazată pe levier, cu risc de retragere / lichidare rapidă.
    - Divergență de absorbție: CVD scade puternic (vânzări agresive masive), dar
      prețul nu mai face minime noi -> cumpărători pasivi mari absorb oferta
      (semnal potențial de revenire / bottom local). Invers pentru top local.

  • FUNDING (BN-F / OKX) și Next FR
    Ce măsoară: Rata periodică plătită între pozițiile Long și Short pe
    contractele Futures perpetue (de regulă la fiecare 8 ore; Next FR arată
    timpul rămas până la următoarea decontare).
    Interpretare practică:
    - Funding pozitiv mare (ex. > +0.03%): piața este supra-încărcată pe Long;
      crește riscul de corecție bruscă (Long Squeeze) dacă momentumul încetinește.
    - Funding negativ (ex. < -0.01%): dominație Short agresivă; dacă prețul
      refuză să scadă sau Spot CVD intră pozitiv, crește riscul de Short Squeeze.
    - Funding aproape de +0.01%: piață echilibrată (neutră).

  • OPEN INTEREST (OI) + săgeată direcție (▲ / ▼)
    Ce măsoară: Valoarea totală în USD a contractelor Futures deschise activ pe
    Binance Futures și OKX (hover pe valoare arată defalcarea BN-F / OKX și
    delta recentă).
    Interpretare practică:
    - Preț ▲ + OI ▲: bani noi intră pe Long -> confirmare de trend ascendent.
    - Preț ▼ + OI ▲: poziții Short noi deschise agresiv -> presiune reală de
      scădere (dar și combustibil pentru un eventual Short Squeeze).
    - Preț ▲ + OI ▼: creștere cauzată de închidere de Short-uri (short covering),
      nu neapărat de cumpărare nouă.
    - Preț ▼ + OI ▼: închidere de Long-uri / lichidări (deleveraging); adesea
      apare spre finalul unei mișcări bruște de scădere.

  • SPOOFING (◆ SPOOF — romb violet pe Heatmap + alertă)
    Ce detectează: Un zid major de lichiditate apărut foarte aproape de preț
    care dispare rapid (retragere mare, implicit >= 70%), în timp ce doar o mică
    parte din el a fost efectiv tranzacționată pe Tape (implicit <= 25%).
    Interpretare practică:
    - Spoofing-ul este o tactică prin care jucătorii mari afișează ordine false
      pentru a induce frică sau FOMO și a împinge prețul în direcția dorită.
    - Un zid fals pe BID retras brusc poate semnala intenție de vânzare reală
      (sau lipsă de suport real). Un zid fals pe ASK retras brusc indică lipsă
      de rezistență reală deasupra.

  • ABSORBȚIE (● ABSORBȚIE — cerc cyan pe Heatmap + alertă)
    Ce detectează: Un volum mare de ordine agresive (Market) lovește un nivel de
    preț (multiplu față de lichiditatea inițial vizibilă — ex. 2.5x), dar zidul
    pasiv rezistă / se reîncarcă (comportament tip Iceberg) fără să cedeze.
    Interpretare practică:
    - Absorbție pe BID (vânzări agresive oprite de cumpărători pasivi): semnal
      puternic de suport instituțional și posibilă inversare în sus.
    - Absorbție pe ASK (cumpărări agresive oprite de vânzători pasivi): semnal
      puternic de rezistență instituțională și posibilă respingere în jos.
    - Este unul dintre cele mai valoroase semnale de Order Flow atunci când
      apare în zone cheie de suport/rezistență.

  • BASIS F-S (Diferența Binance Futures minus Binance Spot)
    Ce măsoară: Prima (premium) sau discount-ul cu care se tranzacționează
    contractul Futures față de piața Spot (afișat în USD și în procent %).
    Interpretare practică:
    - Basis pozitiv în creștere (Futures > Spot): speculatorii pe levier plătesc
      primă pentru a intra Long (sentiment bullish, dar risc de supraîncălzire
      dacă devine extrem).
    - Basis negativ (Futures < Spot — backwardation): presiune mare de vânzare
      pe Futures sau panică pe derivate; dacă Spot-ul cumpără agresiv în timp ce
      Futures este pe discount, apar frecvent reveniri rapide (squeeze).


--------------------------------------------------------------------------------
3. EXPLICAȚIA BUTOANELOR DIN BARA DE SUS ȘI A FUNCȚIEI MAXIMIZE / MINIMIZE
--------------------------------------------------------------------------------

Bara superioară (Header) conține toate comenzile principale ale terminalului:

  • Selectoare Simbol (BTC, ETH, SOL, UNI, PEPE) — Taste rapide: 1, 2, 3, 4, 5
    Schimbă instant activul analizat și resetează fluxurile pe noua monedă.

  • Selector Sursă: [Agregat] | [BN-F] | [BN-S] | [OKX]
    - Agregat: combină lichiditatea și fluxul tuturor celor 3 piețe.
    - BN-F: izolează doar Binance Futures USDT-M.
    - BN-S: izolează doar Binance Spot.
    - OKX: izolează doar OKX Perpetual Swap.

  • Pas (Pas preț / Tick aggregation)
    Grupează nivelurile din Depth Ladder și Heatmap în trepte de preț (ex. $5,
    $10, $25, $50, $100 pe BTC). Un pas mic oferă detalii fine pentru scalping;
    un pas mai mare evidențiază mai clar zidurile macro de lichiditate.

  • Indicatori Conexiune & Latență (BN-F, BN-S, OKX)
    Bulina verde = conectat live; galben = resincronizare; roșu = deconectat.
    Valorile în ms reprezintă latența fluxului WebSocket.

  • Ceas RO + Sesiune Piață (ASIA / LONDRA / LON/NY / NEW YORK)
    Afișează ora locală a României (Europe/Bucharest) și sesiunea globală activă.

  • ⏸ Pauză / ▶ Reia — Tasta rapidă: Space
    Îngheață temporar actualizarea Depth Ladder-ului și a Whale Tape-ului pentru
    a analiza liniștit o configurație, păstrând conexiunile active în fundal.

  • 🔊 Audio / 🔇 Mut — Tasta rapidă: M
    Activează sau oprește alertele sonore pentru Balene (N1–N4), SPOOF și
    ABSORBȚIE. Suportă sintetizator Web Audio API sau fișierele buy.wav/sell.wav.

  • ⚙ Praguri
    Deschide fereastra de configurare per monedă: prag Zid Major (USD),
    parametrii detectorilor SPOOF și ABSORBȚIE, pragurile N1–N4 pentru Whale
    Tape, modul audio și volumul (plus butoane de test audio). Setările se
    salvează persistent pe disc.

  • ⬇ Export
    Permite descărcarea istoricului de Alerte și Notițe în format CSV (Excel)
    sau JSON complet.

  • 📝 Notițe & Alerte — Tasta rapidă: N
    Deschide panoul lateral cu două tab-uri:
    - Alerte: jurnalul live filtrabil (Toate / SPOOF / ABSORBȚIE / BALENE).
    - Notițe: jurnal personal de trading salvat pe disc, cu buton rapid
      "⚡ Inserare Valori Live" și salvare prin Ctrl+Enter.

  • Funcția MAXIMIZE / MINIMIZE (Iconița din colțul dreapta-sus al fiecărui panou)
    Fiecare dintre cele 3 panouri principale (Depth Ladder, Heatmap Lichiditate
    și Microstructură Live) are în colțul din dreapta-sus o iconiță discretă de
    extindere / restaurare:
    - Primul click: mărește panoul ales pe 100% din zona de lucru (ascunzând
      temporar celelalte două panouri) și redimensionează automat graficele
      canvas (Heatmap / CVD Sparkline) la rezoluție clară, fără deformare.
    - Al doilea click (sau apăsarea tastei Esc): revine instant la layout-ul
      standard cu 3 coloane și redesenează automat toate panourile.

  Rezumat scurtături tastatură:
    1–5          -> Schimbă simbolul (BTC, ETH, SOL, UNI, PEPE)
    Space        -> Pauză / Reluare
    M            -> Audio On / Off
    N            -> Deschide / Închide panoul Notițe & Alerte
    Esc          -> Închide fereastra activă sau restaurează panoul maximizat
    Click preț   -> Fixează / șterge linie de referință (Pin)
    Shift+Click  -> Adaugă notă rapidă cu valorile live la acel preț


--------------------------------------------------------------------------------
4. CONTROLUL APLICAȚIEI PRIN PM2 (DIN CMD / TERMINAL)
--------------------------------------------------------------------------------

Serverul OrderMap rulează în fundal gestionat de PM2 sub numele "ordermap".
Deschide Command Prompt (CMD) sau PowerShell și folosește comenzile de mai jos:

  1) pm2 resurrect
     Pornește daemon-ul PM2 și repornește automat serverul OrderMap (și orice
     altă aplicație salvată anterior prin pm2 save). Folosește această comandă
     după o repornire a PC-ului sau după ce ai rulat pm2 kill.

  2) pm2 kill
     Oprește complet serverul OrderMap ȘI procesul de fundal PM2. După această
     comandă consumul de RAM și CPU este ZERO. Pentru a reporni ulterior
     aplicația, rulează simplu: pm2 resurrect

  3) pm2 list
     Afișează tabelul cu toate procesele gestionate de PM2: statusul aplicației
     (online / stopped / errored), timpul de funcționare (uptime), numărul de
     restartări, consumul de CPU și memoria RAM utilizată.

  4) pm2 restart ordermap
     Repornește rapid serverul OrderMap. Este comanda recomandată imediat după
     ce s-au făcut modificări în cod sau în fișierele aplicației, pentru a
     reîncărca curat procesul Node.js.

  5) pm2 stop ordermap  /  pm2 start ordermap
     - pm2 stop ordermap: oprește doar aplicația OrderMap, lăsând PM2 activ.
     - pm2 start ordermap: pornește din nou aplicația OrderMap din lista PM2.

  6) pm2 logs ordermap
     Afișează în timp real logurile serverului și eventualele erori (reconectări
     WebSocket, starea conexiunilor la burse, erori de sistem). Apasă Ctrl+C
     pentru a ieși din vizualizarea live (serverul continuă să ruleze).

  7) pm2 monit
     Deschide panoul interactiv live de monitorizare direct în terminal, cu
     grafice în timp real pentru CPU, RAM și loguri. Apasă Ctrl+C sau Q pentru
     a ieși.

  8) pm2 save
     Salvează pe disc lista curentă de aplicații active din PM2. Rulează această
     comandă după ce adaugi sau modifici procese în PM2, astfel încât comanda
     viitoare "pm2 resurrect" să le repornească exact în aceeași stare.

Flux uzual recomandat zilnic:
  - Când începi sesiunea de trading:  pm2 resurrect  (apoi deschizi http://127.0.0.1:3840)
  - Când termini sesiunea (0 consum): pm2 kill

================================================================================
