# Troubleshooting: sonda DS18B20 / bus OneWire (Shelly Pro Sensor Addon)

Note di diagnosi per il guasto "failed to read ds18b20 sensor data" (log
firmware `ly_stes_onewire.cpp:162`) sul Shelly Pro 2PM con Shelly Pro Sensor
Addon. Riferimento: variante hardware descritta in
[README.md](README.md#variante-hardware-shelly-pro-sensor-addon).

## Storico

- **13/09/2026**: diagnostica ha mostrato errori ripetuti `failed to read
  ds18b20 sensor data` ogni ~1s, app con solo temperatura interna
  (fallback di `readLocalTemperature()` in `pompa_piscina_pro.js`).
  Un riavvio software (`Shelly.Reboot`) **non ha risolto**. Uno spegnimento
  fisico completo (stacco/attacco alimentazione) **ha risolto**: temperatura
  tornata visibile, nessun errore in diagnostica.

**Perché vale la pena risolverlo nonostante la bassa frequenza**: la
temperatura letta da `temperature:100` alimenta direttamente la logica di
controllo (`evaluatePump`, `estimateWaterTemp`, fasce orarie, antigelo —
vedi CLAUDE.md). Durante un blocco del bus, il fallback su stima
meteo/ultimo valore noto può falsare le decisioni della pompa rispetto alla
temperatura reale dell'acqua. Vale quindi la pena implementare un fix
reale (non solo l'alert) anche se l'evento è raro.

## Setup fisico

Tre sonde DS18B20 collegate insieme sullo stesso bus OneWire dell'addon
(alimentazione VCC/GND/DATA condivise). Solo `temperature:100` è usata dallo
script per la piscina; eventuali `temperature:101`/`102` su ID successivi
(range 100-199, vedi CLAUDE.md).

## Causa

Confermato da fonti multiple (community Shelly, discussioni Tasmota
GitHub, forum Raspberry Pi su OneWire) e dal test fatto in loco: il blocco
**non è nel bus master** (il SoC del Pro 2PM, che infatti si riavvia
regolarmente con `Shelly.Reboot` senza effetto) ma in uno **stato interno
del/dei chip DS18B20** che smette di rispondere ai comandi sul bus. Quello
stato si azzera solo togliendo realmente la tensione VCC alla sonda — un
riavvio software lascia quel rail sempre alimentato, quindi non tocca la
causa.

Con 3 sonde sullo stesso bus condiviso, una singola sonda guasta/mal
collegata (contatto ossidato, infiltrazione d'acqua, cavo lungo senza
pull-up adeguato, topologia a stella invece di daisy-chain) può alterare i
livelli elettrici del bus e far fallire anche le letture delle sonde sane,
non solo la propria — il log a raffica (~1 errore/s continuo) è coerente
con un bus completamente bloccato, non con una singola sonda intermittente.

Verificato sulla documentazione ufficiale Shelly Gen2 addon
(`ProSensorAddon.GetStatus/GetConfig/SetConfig`,
`SensorAddon.AddPeripheral/RemovePeripheral/UpdatePeripheral/GetPeripherals/OneWireScan`,
`AddOn.GetInfo/CheckForUpdate/Update`): **nessun metodo RPC controlla
l'alimentazione VCC delle sonde**. Non esiste quindi un comando software che
replichi fedelmente lo stacco fisico dell'alimentazione.

## Diagnosi rapida se si ripresenta

```bash
# Stato del componente temperatura (100 = sonda piscina)
curl "http://<IP-PRO-2PM>/rpc/Temperature.GetStatus?id=100"

# Scan del bus OneWire: quanti/quali indirizzi risponde
curl -X POST -d '{"id":1,"method":"SensorAddon.OneWireScan"}' http://<IP-PRO-2PM>/rpc
# 0 indirizzi  -> bus elettricamente morto (corto, contatto, o una sonda che tira giù la linea)
# 1-2 indirizzi -> isolato per differenza quale sonda risponde ancora

# Stato generale dell'addon (fw, eventuali update disponibili)
curl "http://<IP-PRO-2PM>/rpc/Shelly.GetStatus" | grep -i -A5 '"sensoraddon'
1. **Interruzione mirata del solo VCC delle sonde tramite il contatto
   `digital_out` nativo dell'addon** (soluzione preferita). Verificato via
   KB ufficiale Shelly: l'uscita `digital_out` dell'addon è un
   **"potential-free solid-state relay output"**, cioè un contatto pulito
   (dry contact) — non fornisce una tensione propria, è solo un
   interruttore comandabile via software (`Switch.Set`, componente
   `switch:10x`) da inserire **in serie** su un filo esterno. Non serve
   quindi una seconda alimentazione: è la **stessa VCC di oggi**, ma
   instradata attraverso questo contatto invece che collegata
   direttamente alle sonde.

   Cablaggio (GND e DATA restano invariati, cambia solo il percorso di VCC):
   ```
   Addon [VCC] -> Addon [IN (digital_out)]
   Addon [OUT (digital_out)] -> VCC sonde DS18B20
   ```
   Compatibilità elettrica verificata (specifiche ufficiali KB Shelly,
   tabella "Output circuits ratings"): VCC dell'addon limitata a **10 mA**
   max in totale; contatto `digital_out` dato per **30V / 300mA**. Il
   contatto non genera/regola tensione propria (è un dry contact: fa
   passare inalterata la tensione applicata a `IN`), quindi non c'è alcun
   problema di compatibilità di livello — la tensione che arriva alle
   sonde resta identica a oggi. La portata del contatto (300mA) è ~30
   volte superiore al massimo che dovrà mai gestire (10mA VCC totali, in
   pratica ~4.5mA reali con 3 sonde DS18B20 a ~1.5mA ciascuna).

   Attivazione peripheral (una tantum, richiede reboot per applicare):
   ```bash
   curl -X POST -d '{"id":1,"method":"SensorAddon.AddPeripheral","params":{"type":"digital_out","attrs":{"cid":150}}}' http://<IP-PRO-2PM>/rpc
   ```

### Trigger dell'interruzione VCC: manuale (A) vs automatico (B)

Una volta cablato il contatto `digital_out` (opzione 1 sopra), il trigger
che apre/richiude il contatto può essere:

**A — Manuale, nessuna modifica allo script.** Quando compare l'errore in
diagnostica, si lanciano due chiamate RPC (o dalla web UI del dispositivo,
pagina dello switch virtuale) senza toccare `pompa_piscina_pro.js`:
```bash
curl -X POST -d '{"id":1,"method":"Switch.Set","params":{"id":150,"on":false}}' http://<IP-PRO-2PM>/rpc
# attendere qualche secondo
curl -X POST -d '{"id":1,"method":"Switch.Set","params":{"id":150,"on":true}}' http://<IP-PRO-2PM>/rpc
```
Richiede che qualcuno controlli la diagnostica/app e agisca da remoto.
Utile come primo test per confermare che il cablaggio risolve davvero il
blocco DS18B20 prima di investire nell'automazione.

**B — Automatico, richiede modifica a `pompa_piscina_pro.js`.** Necessario
per un ripristino senza intervento umano (es. nessuno controlla l'app per
giorni). Modifiche da implementare (mantenendo `test_pro.js` verde, con
mock di `Shelly.call("Switch.Set", ...)`):
1. **Rilevamento**: contare i cicli/minuti consecutivi in cui
   `readLocalTemperature()` cade in fallback.
2. **Trigger**: superata una soglia (es. 10-15 minuti continui), chiamare
   `Switch.Set` per aprire il contatto, attendere via `Timer.set` (mJS è
   single-thread, no `sleep` bloccante), poi richiuderlo.
3. **Cooldown/limite tentativi**: massimo 2-3 tentativi al giorno, per non
   ciclare all'infinito se il guasto è reale (sonda fisicamente rotta);
   oltre il limite resta in fallback silenzioso fino a intervento manuale.
4. **Verifica post-tentativo**: ri-tentare la lettura dopo il power-cycle e
   loggare l'esito.

Percorso consigliato: testare prima con A alla prossima occorrenza per
confermare che il cablaggio risolve il blocco sul hardware reale, poi
passare a B per automatizzare — evita di automatizzare un fix non ancora
verificato sul proprio impianto.

2. **Relè/presa smart remotabile a monte del Pro 2PM** (alternativa più
   pesante, da usare solo se l'opzione 1 non fosse praticabile fisicamente).
   Sezionatore controllabile da app che permette di tagliare e ridare
   tensione a *tutto* il Pro 2PM da remoto, replicando lo stacco fisico
   fatto manualmente. Richiede installazione da elettricista qualificato
   (ambiente piscina/umido, rispetto delle protezioni differenziali
   esistenti) e ferma anche pompa/WiFi/script durante il ciclo. Il Pro 2PM
   non può tagliare la propria alimentazione da sé: il trigger dovrebbe
   arrivare a un secondo dispositivo esterno.

3. **Disabilita/riabilita l'addon via RPC invece del semplice reboot**
   (economico da tentare, esito incerto — non documentato come risolutivo
   per questo specifico blocco, ma non risulta testato in loco):
   ```bash
   curl -X POST -d '{"id":1,"method":"Sys.SetConfig","params":{"config":{"device":{"addon_type":null}}}}' http://<IP-PRO-2PM>/rpc
   # attendere il riavvio, poi:
   curl -X POST -d '{"id":1,"method":"Sys.SetConfig","params":{"config":{"device":{"addon_type":"sensor"}}}}' http://<IP-PRO-2PM>/rpc
   ```

4. **Aggiornamento firmware addon** — Shelly ha introdotto verifica CRC
   sulle letture DS18B20 in versioni più recenti, può ridurre (non
   eliminare) la frequenza del blocco:
   ```bash
   curl -X POST -d '{"id":1,"method":"AddOn.CheckForUpdate"}' http://<IP-PRO-2PM>/rpc
   ```

5. **Alert automatico in app** (mitiga l'impatto, non la causa) —
   aggiungere allo script il conteggio dei minuti consecutivi in fallback
   ed esporlo su un virtual component (es. `text:20x`), così il guasto è
   visibile in app invece di essere scoperto solo controllando la
   diagnostica. Da implementare in `pompa_piscina_pro.js` mantenendo
   `test_pro.js` verde.

## Prossimi passi quando si ripresenta

1. Eseguire la diagnosi rapida sopra (`OneWireScan` + `Temperature.GetStatus`)
   **prima** di staccare l'alimentazione, per capire se è un blocco totale
   del bus o una singola sonda.
2. Provare l'opzione 3 (disabilita/riabilita addon) come primo tentativo
   da remoto.
3. Se non risolve, serve lo stacco mirato del solo VCC delle sonde
   (opzione 1) o, in mancanza di quel cablaggio, lo stacco fisico completo:
   questo conferma la necessità di implementare l'opzione 1 come soluzione
   definitiva.
4. Isolare le 3 sonde a coppie (vedi sopra) per capire se una di loro è
   effettivamente guasta o se è un problema di bus/pull-up con tutte e 3
   collegate insieme.
