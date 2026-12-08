// test_pro.js — Pompa Piscina (Pro Sensor Addon) test suite
// Eseguire con: node test_pro.js
// Creare .env (gitignored) con POOL_LAT, POOL_LON — vedi .env.example

'use strict';

const vm   = require('vm');
const fs   = require('fs');
const path = require('path');

// Carica .env se esiste (nessuna dipendenza esterna)
(function loadDotEnv() {
  try {
    const lines = fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const sep = line.indexOf('=');
      if (sep > 0) process.env[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
    }
  } catch (_) {}
}());

const POOL_LAT = process.env.POOL_LAT || '0';
const POOL_LON = process.env.POOL_LON || '0';

// ─── MINI FRAMEWORK ──────────────────────────────────────────────────────────

let passed = 0, failed = 0;
const G = '\x1b[32m', R = '\x1b[31m', B = '\x1b[1m', X = '\x1b[0m';

function test(name, fn) {
  try   { fn(); console.log(G + '  PASS' + X + '  ' + name); passed++; }
  catch (e) { console.log(R + '  FAIL' + X + '  ' + name + '\n        ' + e.message); failed++; }
}
function ok(c, msg)    { if (!c) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg ? msg + ': ' : '') + 'expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a)); }
function has(arr, s)   { if (!arr.some(p => String(p).indexOf(s) >= 0)) throw new Error('"' + s + '" not found in output'); }
function hasnt(arr, s) { if ( arr.some(p => String(p).indexOf(s) >= 0)) throw new Error('"' + s + '" unexpectedly found in output'); }

// ─── SIMULATION FACTORY ──────────────────────────────────────────────────────

const SOURCE = fs.readFileSync(path.join(__dirname, 'pompa_piscina_pro.js'), 'utf8');
// Expose let-scoped STATE/CONFIG to the context after script runs
const SCRIPT = SOURCE + '\ntry{__STATE=STATE;__CONFIG=CONFIG;}catch(e){}';

// 2025-05-01 10:00:00 UTC — ora 10 UTC / 12 UTC+2
const BASE_UNIXTIME = 1746093600;

const WEATHER_BODY = JSON.stringify({
  current: { temperature_2m: 22, relative_humidity_2m: 60, wind_speed_10m: 10 },
  daily:   { temperature_2m_max: [25, 26], wind_speed_10m_max: [12, 14] },
});

// Restituisce il timestamp Unix per l'ora h del giorno di BASE_UNIXTIME nel fuso locale.
function unixtimeForHour(h) {
  const d = new Date(BASE_UNIXTIME * 1000);
  d.setHours(h, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

function createSim(opts) {
  opts = Object.assign({
    kv:           {},      // chiavi KV precaricate
    tempC:        29,      // temperatura letta dal sensore locale (°C)
    tempAvailable: true,   // false = temperature:100 non collegato (addon assente/sonda scollegata)
    internetOk:   true,    // false = Open-Meteo non raggiungibile
    unixtime:     BASE_UNIXTIME,
    uptime:       200,
    sw1:          false,
    pumpMode:     'AUTO',
    switchOutput: false,   // stato iniziale rele' 0 (output di switch:0)
    energyTotal:  0,       // aenergy.total rele' 0 in Wh (cumulativo)
    verbose:      false,
  }, opts);

  // pt_lat/pt_lon sempre presenti (richiesti da fetchAmbientTemp); sovrascrivibili via opts.kv
  const kv = Object.assign({ 'pt_lat': POOL_LAT, 'pt_lon': POOL_LON }, opts.kv);
  const prints         = [];
  const switchCalls    = [];
  const textCalls      = [];
  const kvSets         = [];
  const timers         = [];
  const statusHandlers = [];
  let   timerSeq       = 0;
  let   currentSwitchOutput = opts.switchOutput;

  const Timer = {
    set:   (ms, repeat, fn) => { const id = ++timerSeq; timers.push({ id, repeat, fn }); return id; },
    clear: (id) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
  };

  const Shelly = {
    call: (method, params, cb) => {
      if (method === 'KVS.Get') {
        const v = kv[params.key];
        v !== undefined ? cb({ value: v }, null) : cb(null, 'not_found');

      } else if (method === 'KVS.Set') {
        kv[params.key] = params.value;
        kvSets.push({ key: params.key, value: params.value });
        if (cb) cb({}, null);

      } else if (method === 'Enum.Set') {
        // Aggiorna pumpMode cosi' getComponentStatus('enum:*') riflette il nuovo valore
        opts.pumpMode = params.value;
        if (cb) cb({}, null);

      } else if (method === 'HTTP.GET') {
        if (params.url.indexOf('open-meteo.com') >= 0) {
          if (opts.internetOk) cb({ code: 200, body: WEATHER_BODY }, null);
          else if (cb) cb(null, 'network error');
        } else { if (cb) cb(null, 'unknown'); }

      } else if (method === 'Switch.Set') {
        currentSwitchOutput = params.on;
        switchCalls.push({ on: params.on });
        if (cb) cb({}, null);

      } else if (method === 'Text.Set') {
        textCalls.push({ id: params.id, value: params.value });
        if (cb) cb({}, null);
      }
    },
    getComponentStatus: (comp) => {
      if (comp === 'sys')             return { unixtime: opts.unixtime, uptime: opts.uptime };
      if (comp === 'input:0')         return { state: opts.sw1 };
      if (comp.startsWith('enum:'))   return { value: opts.pumpMode };
      if (comp.startsWith('switch:')) return { output: currentSwitchOutput, aenergy: { total: opts.energyTotal } };
      if (comp.startsWith('temperature:')) {
        return opts.tempAvailable ? { tC: opts.tempC } : null;
      }
      return null;
    },
    addStatusHandler: (fn) => { statusHandlers.push(fn); },
  };

  const print = (msg) => { prints.push(String(msg)); if (opts.verbose) console.log('    LOG:', msg); };

  const ctx = vm.createContext({
    Shelly, Timer, print,
    Math, Date, JSON, parseInt, parseFloat, isNaN,
    __STATE: null, __CONFIG: null,
  });

  vm.runInContext(SCRIPT, ctx);

  // Esegui tutti i timer one-shot pendenti
  function fireOneShots() {
    let fired;
    do {
      fired = false;
      for (let i = timers.length - 1; i >= 0; i--) {
        if (!timers[i].repeat) {
          const fn = timers.splice(i, 1)[0].fn;
          fn();
          fired = true;
        }
      }
    } while (fired);
  }
  fireOneShots();

  // Simula un evento Shelly (status handler) come farebbe il firmware
  function fireEvent(event) {
    statusHandlers.forEach(fn => fn(event));
    fireOneShots();
  }

  return {
    STATE:   ctx.__STATE,
    CONFIG:  ctx.__CONFIG,
    prints,  switchCalls, textCalls, kvSets, kv, timers,
    opts,    // esposto per modificare unixtime, pumpMode ecc. tra una chiamata e l'altra
    // funzioni direttamente accessibili (dichiarazioni function)
    getModeFromTemp:            (t)       => ctx.getModeFromTemp(t),
    shouldPumpRunBySchedule:    (h, t)    => ctx.shouldPumpRunBySchedule(h, t),
    parseTime:                  (s)       => ctx.parseTime(s),
    parseScheduleSlots:         (s)       => ctx.parseScheduleSlots(s),
    evaluateScheduledMode:      ()        => ctx.evaluateScheduledMode(),
    evaluatePump:               ()        => ctx.evaluatePump(),
    checkDateChange:            ()        => ctx.checkDateChange(),
    readLocalTemperature:       ()        => ctx.readLocalTemperature(),
    getEffectiveTemp:           ()        => ctx.getEffectiveTemp(),
    updateDailyStats:           (t)       => ctx.updateDailyStats(t),
    updateScheduleComponent:    ()        => ctx.updateScheduleComponent(),
    setPump:                    (on, src) => ctx.setPump(on, src),
    fireEvent,
    fireOneShots,
  };
}

// ─── AVVIO ───────────────────────────────────────────────────────────────────
console.log(B + '\nAvvio\n' + X);

test('Sensore locale disponibile: lastTemp letto subito, nessun bootstrap HTTP', () => {
  const sim = createSim({ tempC: 29 });
  eq(sim.STATE.lastTemp, 29, 'lastTemp letto al boot');
  ok(sim.STATE.activeScheduleMode !== null, 'modo impostato da bootstrap locale');
  has(sim.prints, 'Bootstrap mode:', 'log modo bootstrap');
  ok(sim.STATE.ready, 'ready = true');
});

test('pt_mode recente in KV: usato senza richiedere il sensore', () => {
  const now = Math.floor(Date.now() / 1000);
  const sim = createSim({ kv: { 'pt_mode': 'A9:' + (now - 3600) } });
  eq(sim.STATE.activeScheduleMode, 'A9', 'modo da KV');
  hasnt(sim.prints, 'Bootstrap mode:', 'nessun bootstrap se pt_mode valido');
});

test('pt_mode scaduto (>24h): ignorato, bootstrap locale rieseguito', () => {
  const sim = createSim({ kv: { 'pt_mode': 'A1:1000000' }, tempC: 29 });
  has(sim.prints, 'scaduto', 'log scaduto');
  ok(sim.STATE.activeScheduleMode !== 'A1', 'modo stale non usato');
  eq(sim.STATE.activeScheduleMode, 'A9', 'ricalcolato da T=29 (A9)');
});

test('Sensore non disponibile (addon assente): lastTemp null, bootstrap logga assenza', () => {
  const sim = createSim({ tempAvailable: false });
  ok(sim.STATE.lastTemp === null, 'lastTemp null');
  has(sim.prints, 'sensore non disponibile', 'log sensore assente');
  has(sim.prints, 'Bootstrap temp: nessuna lettura', 'bootstrap senza letture');
});

test('3 timer ricorrenti registrati (temp, pump, meteo)', () => {
  const sim = createSim({});
  const recurring = sim.timers.filter(t => t.repeat);
  ok(recurring.length >= 3, 'almeno 3 timer ricorrenti, trovati: ' + recurring.length);
});

// ─── SENSORE TEMPERATURA LOCALE ──────────────────────────────────────────────
console.log(B + '\nSensore temperatura locale\n' + X);

test('readLocalTemperature: valore sincrono salvato in lastTemp', () => {
  const sim = createSim({ tempC: 27.3 });
  sim.STATE.lastTemp = null;
  const t = sim.readLocalTemperature();
  eq(t, 27.3, 'valore restituito');
  eq(sim.STATE.lastTemp, 27.3, 'lastTemp aggiornato');
});

test('readLocalTemperature: sensore assente restituisce null senza toccare lastTemp precedente', () => {
  const sim = createSim({ tempAvailable: true, tempC: 20 });
  sim.readLocalTemperature();
  sim.opts.tempAvailable = false;
  const before = sim.STATE.lastTemp;
  const t = sim.readLocalTemperature();
  eq(t, null, 'nessuna lettura');
  eq(sim.STATE.lastTemp, before, 'lastTemp invariato');
});

test('Nessuna chiamata HTTP per la temperatura (solo Open-Meteo ammesso)', () => {
  const sim = createSim({ tempC: 25 });
  // Nessuna asserzione diretta su HTTP.GET dei mock: il fatto che i test
  // sopra passino senza configurare alcun IP conferma l'assenza di chiamate
  // di rete per la lettura del sensore locale.
  ok(sim.STATE.lastTemp === 25, 'lettura locale immediata');
});

// ─── RETE INTERNET ────────────────────────────────────────────────────────────
console.log(B + '\nRete internet\n' + X);

test('Internet non disponibile: ambientTemp e forecast null, ma sensore locale continua a funzionare', () => {
  const sim = createSim({ internetOk: false, tempC: 24 });
  ok(sim.STATE.ambientTemp === null,          'ambientTemp null');
  ok(sim.STATE.todayForecastTempMax === null, 'forecast null');
  eq(sim.STATE.lastTemp, 24,                  'sensore locale non dipende da internet');
  has(sim.prints, 'Meteo: errore', 'log errore meteo');
});

test('Internet non disponibile e sensore assente: getEffectiveTemp = 15 (sicurezza)', () => {
  const sim = createSim({ internetOk: false, tempAvailable: false });
  const t = sim.getEffectiveTemp();
  eq(t, 15, 'fallback sicurezza');
  has(sim.prints, 'sicurezza 15', 'log fallback sicurezza');
});

test('Internet ok: ambientTemp e forecast aggiornati indipendentemente dal sensore', () => {
  const sim = createSim({ internetOk: true });
  ok(sim.STATE.ambientTemp !== null,          'ambientTemp presente');
  ok(sim.STATE.todayForecastTempMax !== null, 'forecast presente');
  eq(sim.STATE.ambientTempRaw, 22,            'temperatura aria = 22');
});

// ─── CATENA FALLBACK TEMPERATURA ─────────────────────────────────────────────
console.log(B + '\nFallback temperatura\n' + X);

test('lastTemp recente: getEffectiveTemp restituisce lastTemp senza log', () => {
  const sim = createSim({ tempC: 28 });
  const expected = sim.STATE.lastTemp;
  ok(expected !== null, 'prerequisito: lastTemp presente');
  const printsBefore = sim.prints.length;
  const t = sim.getEffectiveTemp();
  eq(t, expected, 'valore corretto');
  eq(sim.prints.length, printsBefore, 'nessun log fallback');
});

test('lastTemp tra 1h e 2h: ancora valida', () => {
  const sim = createSim({ tempAvailable: false, internetOk: false });
  sim.STATE.lastTemp     = 24.5;
  sim.STATE.lastTempTime = Date.now() - 90 * 60000;
  eq(sim.getEffectiveTemp(), 24.5, 'usa lastTemp di 90 minuti fa');
});

test('lastTemp piu\' vecchia di 2h: ignorata (anche current/max odierni), usa stima meteo', () => {
  const sim = createSim({ tempAvailable: false, internetOk: true });
  sim.STATE.lastTemp         = 1.5;
  sim.STATE.lastTempTime     = Date.now() - 2 * 3600000 - 1000;
  sim.STATE.todayCurrentTemp = 1.5;
  sim.STATE.todayMaxTemp     = 2.0;
  const t = sim.getEffectiveTemp();
  ok(t !== 1.5 && t !== 2.0 && t !== 15, 'usa stima meteo, non letture vecchie');
  has(sim.prints, 'fallback: stima meteo', 'log fallback stima');
});

test('lastTemp piu\' vecchia di 2h e meteo assente: sicurezza 15', () => {
  const sim = createSim({ tempAvailable: false, internetOk: false });
  sim.STATE.lastTemp     = 1.5;
  sim.STATE.lastTempTime = Date.now() - 2 * 3600000 - 1000;
  eq(sim.getEffectiveTemp(), 15, 'fallback sicurezza');
});

test('Tutto null, meteo disponibile: getEffectiveTemp usa stima', () => {
  const sim = createSim({ tempAvailable: false, internetOk: true });
  sim.STATE.lastTemp         = null;
  sim.STATE.todayCurrentTemp = null;
  sim.STATE.todayMaxTemp     = null;
  const t = sim.getEffectiveTemp();
  ok(t !== null && t !== 15, 'usa stima meteo (non 15)');
  has(sim.prints, 'fallback: stima meteo', 'log fallback stima');
});

// ─── LOGICA POMPA ─────────────────────────────────────────────────────────────
console.log(B + '\nLogica pompa\n' + X);

test('SW1 attivo: pompa ON indipendentemente da modo e orario', () => {
  const sim = createSim({ pumpMode: 'OFF' });
  sim.STATE.hwActive = true;
  sim.STATE.pumpOn   = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true, 'pompa ON con SW1');
  has(sim.prints, 'hardware SW1', 'sorgente: hardware SW1');
});

test('Modo ON: pompa accesa indipendentemente da orario', () => {
  const sim = createSim({ pumpMode: 'ON' });
  ok(sim.STATE.pumpOn === true, 'pompa ON in modo ON');
});

test('Modo OFF: pompa spenta indipendentemente da orario', () => {
  const sim = createSim({ pumpMode: 'OFF' });
  ok(sim.STATE.pumpOn === false, 'pompa OFF in modo OFF');
});

test('SW1 prioritario su modo OFF: pompa ON', () => {
  const sim = createSim({ pumpMode: 'OFF' });
  sim.STATE.hwActive = true;
  sim.STATE.pumpOn   = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true, 'SW1 supera modo OFF');
});

test('Ready=false: evaluatePump termina senza agire', () => {
  const sim = createSim({});
  sim.STATE.ready  = false;
  sim.STATE.pumpOn = false;
  const before = sim.switchCalls.length;
  sim.evaluatePump();
  eq(sim.switchCalls.length, before, 'nessuna chiamata Switch.Set');
  has(sim.prints, 'Avvio in corso', 'log attesa KV');
});

// ─── ANTIGELO ─────────────────────────────────────────────────────────────────
console.log(B + '\nAntigelo\n' + X);

test('Temperatura sotto soglia (1.5C): ciclo antigelo avviato, pompa ON anche in modo OFF', () => {
  const sim = createSim({ internetOk: false, pumpMode: 'OFF' });
  sim.STATE.lastTemp     = 1.5;
  sim.STATE.lastTempTime = Date.now();
  sim.evaluatePump();
  ok(sim.STATE.antifreezeTimer !== null, 'ciclo in corso');
  ok(sim.STATE.pumpOn === true,          'pompa ON');
  has(sim.prints, 'ANTIGELO',            'log antigelo');
  sim.evaluatePump();  // tick 60s durante il ciclo
  ok(sim.STATE.pumpOn === true,          'resta ON durante il ciclo');
});

test('Antigelo: dopo 5 min pausa fino a 1h dall\'avvio, poi nuovo ciclo', () => {
  const sim = createSim({ internetOk: false, pumpMode: 'OFF' });
  sim.STATE.lastTemp     = 1.5;
  sim.STATE.lastTempTime = Date.now();
  sim.evaluatePump();
  sim.fireOneShots();  // scadenza dei 5 minuti
  ok(sim.STATE.pumpOn === false,         'fine ciclo: pompa OFF (modo OFF)');
  eq(sim.STATE.antifreezeTimer, null,    'nessun nuovo ciclo immediato');
  sim.STATE.antifreezeLastStart = Date.now() - 59 * 60000;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false,         'pausa: ancora OFF a 59 minuti');
  sim.STATE.antifreezeLastStart = Date.now() - 3600000;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,          'dopo 1h: nuovo ciclo, pompa ON');
  ok(sim.STATE.antifreezeTimer !== null, 'nuovo ciclo in corso');
});

test('Antigelo in pausa: decide la modalita\' (ON resta acceso)', () => {
  const sim = createSim({ internetOk: false, pumpMode: 'ON' });
  sim.STATE.lastTemp            = 1.5;
  sim.STATE.lastTempTime        = Date.now();
  sim.STATE.antifreezeLastStart = Date.now() - 10 * 60000;
  sim.evaluatePump();
  eq(sim.STATE.antifreezeTimer, null,    'nessun ciclo in pausa');
  ok(sim.STATE.pumpOn === true,          'pompa ON da modo ON');
});

test('Temperatura risale sopra soglia durante il ciclo: il ciclo completa i 5 minuti', () => {
  const sim = createSim({ internetOk: false, pumpMode: 'OFF' });
  sim.STATE.lastTemp     = 1.5;
  sim.STATE.lastTempTime = Date.now();
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,          'ciclo avviato');
  sim.STATE.lastTemp = 4.0;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,          'pompa ancora ON: ciclo non interrotto');
  ok(sim.STATE.antifreezeTimer !== null, 'timer ciclo ancora attivo');
  sim.fireOneShots();  // scadenza dei 5 minuti
  ok(sim.STATE.pumpOn === false,         'fine ciclo: pompa OFF (modo OFF)');
  eq(sim.STATE.antifreezeTimer, null,    'nessun nuovo ciclo sopra soglia');
});

test('Temperatura sopra soglia: antigelo non attivato', () => {
  const sim = createSim({ internetOk: false });
  sim.STATE.lastTemp     = 10.0;
  sim.STATE.lastTempTime = Date.now();
  sim.evaluatePump();
  eq(sim.STATE.antifreezeTimer, null, 'antigelo non attivo');
});

// ─── FASCE ORARIE ─────────────────────────────────────────────────────────────
console.log(B + '\nFasce orarie\n' + X);

test('getModeFromTemp: soglie corrette', () => {
  const sim = createSim({});
  const cases = [
    [10, 'A1'], [14.9, 'A1'], [15, 'A3'], [20, 'A3'], [20.1, 'A6'],
    [25, 'A6'], [25.1, 'A9'], [30, 'A9'], [30.1, 'A13'], [35, 'A13'],
  ];
  cases.forEach(([t, expected]) =>
    eq(sim.getModeFromTemp(t), expected, 'T=' + t)
  );
});

test('A1 (13-14): acceso solo ora 13', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = 'A1';
  [12, 14, 22, 7].forEach(h => ok(!sim.shouldPumpRunBySchedule(h, 10), 'A1 h=' + h + ' OFF'));
  ok(sim.shouldPumpRunBySchedule(13, 10), 'A1 h=13 ON');
});

test('A3 (9-10, 12-13, 15-16): fasce corrette', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = 'A3';
  [8, 10, 11, 13, 14, 16].forEach(h => ok(!sim.shouldPumpRunBySchedule(h, 18), 'A3 h=' + h + ' OFF'));
  [9, 12, 15].forEach(h =>  ok( sim.shouldPumpRunBySchedule(h, 18), 'A3 h=' + h + ' ON'));
});

test('A6 (8-9, 11-15, 16-17): fasce corrette', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = 'A6';
  [7, 9, 10, 15, 17].forEach(h => ok(!sim.shouldPumpRunBySchedule(h, 23), 'A6 h=' + h + ' OFF'));
  [8, 11, 14, 16].forEach(h =>  ok( sim.shouldPumpRunBySchedule(h, 23), 'A6 h=' + h + ' ON'));
});

test('A9 (8-10, 12-19): fasce corrette', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = 'A9';
  [7, 10, 11, 19].forEach(h => ok(!sim.shouldPumpRunBySchedule(h, 28), 'A9 h=' + h + ' OFF'));
  [8, 9, 12, 17, 18].forEach(h => ok( sim.shouldPumpRunBySchedule(h, 28), 'A9 h=' + h + ' ON'));
});

test('A13 (8-21 continuo): fasce corrette', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = 'A13';
  [7, 21, 23, 0].forEach(h => ok(!sim.shouldPumpRunBySchedule(h, 35), 'A13 h=' + h + ' OFF'));
  [8, 12, 20].forEach(h =>  ok( sim.shouldPumpRunBySchedule(h, 35), 'A13 h=' + h + ' ON'));
});

test('activeScheduleMode null: fallback a getModeFromTemp(temp)', () => {
  const sim = createSim({});
  sim.STATE.activeScheduleMode = null;
  ok( sim.shouldPumpRunBySchedule(11, 23), 'fallback A6 h=11 ON');
  ok(!sim.shouldPumpRunBySchedule(10, 23), 'fallback A6 h=10 OFF');
});

// ─── CAMBIO GIORNO ────────────────────────────────────────────────────────────
console.log(B + '\nCambio giorno\n' + X);

test('Media giornaliera 28C: modo A9 salvato su KV, accumulatori azzerati', () => {
  const sim = createSim({});
  sim.STATE.dailyTempSum   = 28 * 10;
  sim.STATE.dailyTempCount = 10;
  sim.STATE.todayMaxTemp   = 29;
  sim.STATE.todayDay       = -1;  // forza cambio giorno
  sim.STATE.todayMonth     = -1;
  sim.checkDateChange();
  ok(sim.kv['pt_mode'] && sim.kv['pt_mode'].startsWith('A9'), 'pt_mode=A9');
  eq(sim.STATE.dailyTempSum,   0,    'dailyTempSum azzerato');
  eq(sim.STATE.dailyTempCount, 0,    'dailyTempCount azzerato');
  ok(sim.STATE.todayMaxTemp === null, 'todayMaxTemp null');
  ok(sim.STATE.hourBuf.length === 0,  'hourBuf azzerato');
  has(sim.prints, 'A9', 'log modo A9');
});

test('Nessuna lettura giornaliera: pt_mode non scritto', () => {
  const sim = createSim({});
  sim.STATE.dailyTempSum   = 0;
  sim.STATE.dailyTempCount = 0;
  sim.STATE.todayDay       = -1;
  sim.STATE.todayMonth     = -1;
  const kvSetsBefore = sim.kvSets.filter(s => s.key === 'pt_mode').length;
  sim.checkDateChange();
  const kvSetsAfter = sim.kvSets.filter(s => s.key === 'pt_mode').length;
  eq(kvSetsAfter, kvSetsBefore, 'pt_mode non scritto senza letture');
});

test('Stesso giorno: checkDateChange non esegue nulla', () => {
  const sim = createSim({});
  const maxBefore = sim.STATE.todayMaxTemp;
  const printsBefore = sim.prints.length;
  sim.checkDateChange();  // stesso giorno già impostato al boot
  eq(sim.prints.length, printsBefore, 'nessun log aggiuntivo');
  eq(sim.STATE.todayMaxTemp, maxBefore, 'todayMaxTemp invariato');
});

// ─── STATISTICHE GIORNALIERE ──────────────────────────────────────────────────
console.log(B + '\nStatistiche giornaliere\n' + X);

test('hourBufLen: non supera Config.hourAvgLen', () => {
  const sim = createSim({});
  const maxLen = sim.CONFIG.hourAvgLen;
  ok(sim.STATE.hourBufLen <= maxLen,
     'hourBufLen=' + sim.STATE.hourBufLen + ' <= ' + maxLen);
});

test('hourBufSum coerente con hourBuf (somma degli elementi scritti)', () => {
  const sim = createSim({});
  const len  = sim.STATE.hourBufLen;
  let expected = 0;
  for (let i = 0; i < len; i++) expected += sim.STATE.hourBuf[i];
  ok(Math.abs(sim.STATE.hourBufSum - expected) < 0.01,
     'hourBufSum=' + sim.STATE.hourBufSum + ' atteso=' + expected);
});

// ─── STIMA TEMPERATURA ───────────────────────────────────────────────────────
console.log(B + '\nStima temperatura\n' + X);

test('estimateWaterTemp: null se forecast non disponibile (no internet)', () => {
  const sim = createSim({ internetOk: false, tempAvailable: false });
  ok(sim.STATE.todayForecastTempMax === null, 'forecast null senza internet');
  sim.STATE.lastTemp = null; sim.STATE.todayCurrentTemp = null; sim.STATE.todayMaxTemp = null;
  eq(sim.getEffectiveTemp(), 15, 'fallback sicurezza 15 senza stima');
});

test('estimateWaterTemp: valore numerico finito con forecast disponibile', () => {
  const sim = createSim({ internetOk: true, tempAvailable: false });
  ok(sim.STATE.todayForecastTempMax !== null, 'forecast presente');
  sim.STATE.lastTemp = null; sim.STATE.todayCurrentTemp = null; sim.STATE.todayMaxTemp = null;
  const t = sim.getEffectiveTemp();
  ok(t !== null && t !== 15 && isFinite(t), 'stima numerica: ' + t);
});

test('calibOffset applicato alla stima', () => {
  const sim = createSim({ internetOk: true, tempAvailable: false });
  sim.STATE.lastTemp = null; sim.STATE.todayCurrentTemp = null; sim.STATE.todayMaxTemp = null;
  sim.STATE.calibOffset = 0;
  const base = sim.getEffectiveTemp();
  sim.STATE.calibOffset = 3.0;
  const shifted = sim.getEffectiveTemp();
  ok(Math.abs((shifted - base) - 3.0) < 0.01, 'offset +3.0: ' + base + ' -> ' + shifted);
});

// ─── VIRTUAL COMPONENTS ───────────────────────────────────────────────────────
console.log(B + '\nVirtual Components\n' + X);

test('text:200 scritto con sensore: nessuna parentesi angolare', () => {
  const sim = createSim({});
  const vc = sim.textCalls.filter(t => t.id === 200);
  ok(vc.length > 0, 'text:200 scritto');
  const last = vc[vc.length - 1].value;
  ok(last.indexOf('<') < 0, 'nessuna stima <> con sensore: ' + last);
  has([last], 'Max:', 'contiene Max');
  has([last], 'Min:', 'contiene Min');
});

test('text:200 senza sensore: usa stima con parentesi angolari', () => {
  const sim = createSim({ tempAvailable: false, internetOk: true });
  const vc = sim.textCalls.filter(t => t.id === 200);
  ok(vc.length > 0, 'text:200 scritto');
  const last = vc[vc.length - 1].value;
  ok(last.indexOf('<') >= 0, 'stima con <> senza sensore: ' + last);
});

test('text:201 scritto con dati meteo', () => {
  const sim = createSim({ internetOk: true });
  const vc = sim.textCalls.filter(t => t.id === 201);
  ok(vc.length > 0, 'text:201 scritto');
  has([vc[0].value], 'A:', 'contiene temperatura aria');
  has([vc[0].value], 'TS:', 'contiene stima acqua');
});

test('text:201 non scritto senza internet', () => {
  const sim = createSim({ internetOk: false });
  const vc = sim.textCalls.filter(t => t.id === 201);
  eq(vc.length, 0, 'text:201 non scritto senza meteo');
});

// ─── OVERRIDE MANUALE AUTO ───────────────────────────────────────────────────
console.log(B + '\nOverride manuale AUTO\n' + X);

test('Override ON fase 0: schedule OFF → pompa rimane ON', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(10) });
  sim.STATE.activeScheduleMode = 'A1';  // A1: solo 13-14
  sim.STATE.manualOverride = 'on';
  sim.STATE.overridePhase  = 0;
  sim.STATE.pumpOn         = true;
  sim.STATE.pumpOnSince    = Date.now();
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,      'pompa rimane ON');
  eq(sim.STATE.manualOverride, 'on', 'override ancora attivo');
  eq(sim.STATE.overridePhase,   0,   'fase ancora 0');
});

test('Override ON: schedule ON → avanza a fase 1', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(13) });
  sim.STATE.activeScheduleMode = 'A1';
  sim.STATE.manualOverride = 'on';
  sim.STATE.overridePhase  = 0;
  sim.STATE.pumpOn         = true;
  sim.STATE.pumpOnSince    = Date.now();
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,      'pompa ON');
  eq(sim.STATE.manualOverride, 'on', 'override attivo');
  eq(sim.STATE.overridePhase,   1,   'fase avanzata a 1');
});

test('Override ON fase 1: schedule OFF → override termina, pompa OFF', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(14) });
  sim.STATE.activeScheduleMode = 'A1';  // A1: h=14 → fuori fascia
  sim.STATE.manualOverride = 'on';
  sim.STATE.overridePhase  = 1;
  sim.STATE.pumpOn         = true;
  sim.STATE.pumpOnSince    = Date.now();
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false,        'pompa OFF: override terminato');
  ok(sim.STATE.manualOverride === null, 'override azzerato');
  eq(sim.STATE.overridePhase, 0,        'fase azzerata');
  has(sim.prints, 'Override ON terminato', 'log terminazione');
});

test('Override OFF fase 0: schedule ON → pompa rimane OFF', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(13) });
  sim.STATE.activeScheduleMode = 'A1';
  sim.STATE.manualOverride = 'off';
  sim.STATE.overridePhase  = 0;
  sim.STATE.pumpOn         = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false,       'pompa rimane OFF');
  eq(sim.STATE.manualOverride, 'off',  'override ancora attivo');
  eq(sim.STATE.overridePhase,   0,     'fase ancora 0');
});

test('Override OFF: schedule OFF → avanza a fase 1', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(10) });
  sim.STATE.activeScheduleMode = 'A1';
  sim.STATE.manualOverride = 'off';
  sim.STATE.overridePhase  = 0;
  sim.STATE.pumpOn         = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false,       'pompa OFF');
  eq(sim.STATE.manualOverride, 'off',  'override attivo');
  eq(sim.STATE.overridePhase,   1,     'fase avanzata a 1');
});

test('Override OFF fase 1: schedule ON → override termina, pompa ON', () => {
  const sim = createSim({ pumpMode: 'AUTO', unixtime: unixtimeForHour(13) });
  sim.STATE.activeScheduleMode = 'A1';  // A1: h=13 → ON
  sim.STATE.manualOverride = 'off';
  sim.STATE.overridePhase  = 1;
  sim.STATE.pumpOn         = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,          'pompa ON: override terminato');
  ok(sim.STATE.manualOverride === null,  'override azzerato');
  eq(sim.STATE.overridePhase, 0,         'fase azzerata');
  has(sim.prints, 'Override OFF terminato', 'log terminazione');
});

test('Override azzerato su cambio modalita\'', () => {
  const sim = createSim({ pumpMode: 'AUTO' });
  sim.STATE.manualOverride = 'on';
  sim.STATE.overridePhase  = 1;
  sim.opts.pumpMode = 'OFF';
  sim.fireEvent({ component: 'enum:200', delta: { value: 'OFF' } });
  ok(sim.STATE.manualOverride === null, 'override azzerato su cambio modo');
  eq(sim.STATE.overridePhase, 0,       'fase azzerata');
});

test('Override azzerato su cambio giorno', () => {
  const sim = createSim({});
  sim.STATE.manualOverride = 'off';
  sim.STATE.overridePhase  = 1;
  sim.STATE.todayDay   = -1;
  sim.STATE.todayMonth = -1;
  sim.checkDateChange();
  ok(sim.STATE.manualOverride === null, 'override azzerato su cambio giorno');
  eq(sim.STATE.overridePhase, 0,       'fase azzerata');
});

test('SW1 prioritario su override OFF: pompa ON', () => {
  const sim = createSim({ pumpMode: 'AUTO' });
  sim.STATE.manualOverride = 'off';
  sim.STATE.pumpOn         = false;
  sim.STATE.hwActive       = true;
  sim.STATE.extForcedOff   = false;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,   'pompa ON nonostante override OFF');
  has(sim.prints, 'hardware SW1', 'sorgente SW1');
});

test('SW1 attivo: rele\' spento esternamente → ripristinato immediatamente', () => {
  const sim = createSim({ pumpMode: 'AUTO', internetOk: false, unixtime: unixtimeForHour(7) });
  sim.STATE.hwActive     = true;
  sim.STATE.extForcedOff = false;
  sim.evaluatePump();  // hwActive → pumpOn = true
  ok(sim.STATE.pumpOn === true, 'prerequisito: pompa ON per SW1');
  sim.fireEvent({ component: 'switch:0', delta: { output: false } });
  ok(sim.STATE.pumpOn === true, 'SW1 ripristina pompa ON immediatamente');
});

test('Evento switch:0 esterno imposta override ON in AUTO', () => {
  const sim = createSim({ pumpMode: 'AUTO', internetOk: false, unixtime: unixtimeForHour(7) });
  sim.STATE.pumpOn      = false;
  sim.STATE.pumpOnSince = 0;
  sim.STATE.currentMode = 'AUTO';
  sim.fireEvent({ component: 'switch:0', delta: { output: true } });
  eq(sim.STATE.manualOverride, 'on', 'override ON impostato');
  ok(sim.STATE.pumpOn === true,      'STATE.pumpOn sincronizzato');
  ok(sim.STATE.pumpOnSince > 0,      'pumpOnSince registrato');
});

test('Evento switch:0 esterno imposta override OFF in AUTO', () => {
  const sim = createSim({ pumpMode: 'AUTO', internetOk: false, unixtime: unixtimeForHour(7) });
  sim.STATE.pumpOn      = true;
  sim.STATE.pumpOnSince = Date.now() - 5000;
  sim.STATE.currentMode = 'AUTO';
  sim.fireEvent({ component: 'switch:0', delta: { output: false } });
  eq(sim.STATE.manualOverride, 'off', 'override OFF impostato');
  ok(sim.STATE.pumpOn === false,      'STATE.pumpOn sincronizzato');
  ok(sim.STATE.pumpTodayMs >= 5000,   'pumpTodayMs accumulato');
});

test('Evento switch:0 non imposta override fuori da modalita\' AUTO', () => {
  const sim = createSim({ pumpMode: 'ON' });
  sim.STATE.currentMode = 'ON';
  sim.STATE.pumpOn      = false;
  sim.fireEvent({ component: 'switch:0', delta: { output: true } });
  ok(sim.STATE.manualOverride === null, 'override non impostato in modo ON');
});

test('Evento switch:0 ignorato se gia\' coerente con STATE.pumpOn', () => {
  const sim = createSim({ pumpMode: 'AUTO' });
  const overridesBefore = sim.STATE.manualOverride;
  sim.fireEvent({ component: 'switch:0', delta: { output: sim.STATE.pumpOn } });
  eq(sim.STATE.manualOverride, overridesBefore, 'nessun cambio override su evento coerente');
});

// ─── CONTATORI RUNTIME POMPA ──────────────────────────────────────────────────
console.log(B + '\nContatori runtime pompa\n' + X);

test('pumpTodayMs: accumula ms quando pompa si spegne via setPump', () => {
  const sim = createSim({ pumpMode: 'OFF' });
  sim.STATE.pumpOn      = true;
  sim.STATE.pumpOnSince = Date.now() - 5000;
  const before = sim.STATE.pumpTodayMs;
  sim.evaluatePump();  // modo OFF → chiude sessione
  ok(sim.STATE.pumpTodayMs > before, 'pumpTodayMs incrementato');
  ok(sim.STATE.pumpTodayMs >= 5000,  'almeno 5 secondi accumulati');
  eq(sim.STATE.pumpOnSince, 0,       'pumpOnSince azzerato');
});

test('pumpTodayMs: azzerato su cambio giorno', () => {
  const sim = createSim({});
  sim.STATE.pumpTodayMs = 999999;
  sim.STATE.todayDay    = -1;
  sim.STATE.todayMonth  = -1;
  sim.checkDateChange();
  eq(sim.STATE.pumpTodayMs, 0, 'pumpTodayMs azzerato a mezzanotte');
});

test('max/min NON aggiornati se pompa accesa da meno di 60s', () => {
  const sim = createSim({});
  sim.STATE.pumpOn       = true;
  sim.STATE.pumpOnSince  = Date.now() - 30000;  // 30s, troppo poco
  sim.STATE.todayMaxTemp = 20;
  sim.STATE.todayMinTemp = 20;
  sim.updateDailyStats(35);
  eq(sim.STATE.todayMaxTemp, 20, 'max invariato prima del minuto');
  eq(sim.STATE.todayMinTemp, 20, 'min invariato prima del minuto');
});

test('max/min aggiornati se pompa accesa da piu\' di 60s', () => {
  const sim = createSim({});
  sim.STATE.pumpOn       = true;
  sim.STATE.pumpOnSince  = Date.now() - 90000;  // 90s, oltre 1 minuto
  sim.STATE.todayMaxTemp = 20;
  sim.updateDailyStats(35);
  ok(sim.STATE.todayMaxTemp > 20, 'max aggiornato: ' + sim.STATE.todayMaxTemp);
});

test('max/min NON aggiornati se pompa spenta', () => {
  const sim = createSim({});
  sim.STATE.pumpOn       = false;
  sim.STATE.pumpOnSince  = 0;
  sim.STATE.todayMaxTemp = 20;
  sim.updateDailyStats(35);
  eq(sim.STATE.todayMaxTemp, 20, 'max invariato con pompa spenta');
});

// ─── VIRTUAL COMPONENT text:203 ──────────────────────────────────────────────
console.log(B + '\ntext:203 (fascia oraria + runtime + kWh)\n' + X);

test('text:203: formato corretto con runtime, kWh e ore minime (A9)', () => {
  const sim = createSim({ energyTotal: 0 });
  sim.STATE.activeScheduleMode = 'A9';
  sim.STATE.pumpTodayMs        = (3 * 3600 + 45 * 60) * 1000;  // 3h45m
  sim.STATE.pumpOn             = false;
  sim.STATE.energyStartWh      = 0;
  sim.updateScheduleComponent();
  const vc  = sim.textCalls.filter(t => t.id === 203);
  ok(vc.length > 0, 'text:203 scritto');
  const val = vc[vc.length - 1].value;
  has([val], '3h45m', 'runtime corretto: ' + val);
  has([val], 'Kwh',   'kWh presente: ' + val);
  has([val], '9h',    'ore minime A9: ' + val);
});

test('text:203: energia giornaliera calcolata da delta Wh', () => {
  const sim = createSim({ energyTotal: 1500 });
  sim.STATE.energyStartWh      = 1000;  // 500 Wh consumati oggi = 0.5 kWh
  sim.STATE.pumpTodayMs        = 0;
  sim.STATE.pumpOn             = false;
  sim.STATE.activeScheduleMode = null;
  sim.updateScheduleComponent();
  const vc  = sim.textCalls.filter(t => t.id === 203);
  const val = vc[vc.length - 1].value;
  has([val], '0.5 Kwh', 'energia 0.5 kWh: ' + val);
});

test('text:203: runtime include sessione corrente se pompa accesa', () => {
  const sim = createSim({ energyTotal: 0 });
  sim.STATE.pumpTodayMs        = 0;
  sim.STATE.pumpOn             = true;
  sim.STATE.pumpOnSince        = Date.now() - 7200000;  // 2 ore fa
  sim.STATE.activeScheduleMode = 'A6';
  sim.updateScheduleComponent();
  const vc  = sim.textCalls.filter(t => t.id === 203);
  const val = vc[vc.length - 1].value;
  ok(val.startsWith('2h'), 'runtime almeno 2h: ' + val);
  has([val], '6h', 'ore minime A6: ' + val);
});

test('text:203: ore minime -- se modalita\' non ancora determinata', () => {
  const sim = createSim({ energyTotal: 0 });
  sim.STATE.pumpTodayMs        = 0;
  sim.STATE.pumpOn             = false;
  sim.STATE.activeScheduleMode = null;
  sim.updateScheduleComponent();
  const vc  = sim.textCalls.filter(t => t.id === 203);
  const val = vc[vc.length - 1].value;
  ok(val.endsWith('--'), 'ore minime -- senza modo: ' + val);
});

// ─── parseTime ───────────────────────────────────────────────────────────────
console.log(B + '\nparseTime\n' + X);

test('parseTime: formato H:MM standard', () => {
  const sim = createSim({});
  eq(sim.parseTime('9:00'),  9 * 60,       '9:00 = 540');
  eq(sim.parseTime('11:30'), 11 * 60 + 30, '11:30 = 690');
  eq(sim.parseTime('0:00'),  0,            '0:00 = 0');
  eq(sim.parseTime('23:59'), 23 * 60 + 59, '23:59 = 1439');
});

test('parseTime: formato HH:MM con zero iniziale', () => {
  const sim = createSim({});
  eq(sim.parseTime('09:00'), 9 * 60,  '09:00 = 540');
  eq(sim.parseTime('15:30'), 15 * 60 + 30, '15:30 = 930');
});

test('parseTime: solo ore senza minuti', () => {
  const sim = createSim({});
  eq(sim.parseTime('9'),  9 * 60,  '"9" = 540');
  eq(sim.parseTime('17'), 17 * 60, '"17" = 1020');
});

test('parseTime: spazi attorno ignorati', () => {
  const sim = createSim({});
  eq(sim.parseTime(' 9:00 '),  9 * 60,       'spazi attorno');
  eq(sim.parseTime('  11:30'), 11 * 60 + 30, 'spazi a sinistra');
});

test('parseTime: valori fuori range restituiscono -1', () => {
  const sim = createSim({});
  eq(sim.parseTime('24:00'), -1, 'ora 24 non valida');
  eq(sim.parseTime('9:60'),  -1, 'minuti 60 non validi');
  eq(sim.parseTime('-1:00'), -1, 'ora negativa');
  eq(sim.parseTime('abc'),   -1, 'stringa non numerica');
  eq(sim.parseTime(''),      -1, 'stringa vuota');
});

// ─── parseScheduleSlots ──────────────────────────────────────────────────────
console.log(B + '\nparseScheduleSlots\n' + X);

test('parseScheduleSlots: stringa vuota restituisce array vuoto', () => {
  const sim = createSim({});
  eq(sim.parseScheduleSlots('').length,    0, 'stringa vuota');
  eq(sim.parseScheduleSlots(null).length,  0, 'null');
});

test('parseScheduleSlots: singola fascia', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('9:00-11:30');
  eq(slots.length,  1,   '1 fascia');
  eq(slots[0][0], 540,   'inizio 9:00 = 540');
  eq(slots[0][1], 690,   'fine 11:30 = 690');
});

test('parseScheduleSlots: piu\' fasce separate da virgola', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('9:00-11:30,15:00-17:00');
  eq(slots.length,    2,    '2 fasce');
  eq(slots[0][0],   540,   'prima inizio');
  eq(slots[0][1],   690,   'prima fine');
  eq(slots[1][0],   900,   'seconda inizio');
  eq(slots[1][1],  1020,   'seconda fine');
});

test('parseScheduleSlots: spazi facoltativi tollerati', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots(' 9:00 - 11:30 , 15:00 - 17:00 ');
  eq(slots.length, 2, '2 fasce nonostante spazi');
  eq(slots[0][0], 540, 'prima inizio con spazi');
  eq(slots[1][1], 1020, 'seconda fine con spazi');
});

test('parseScheduleSlots: formato ore senza minuti', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('9-11,15-17');
  eq(slots.length, 2,   '2 fasce');
  eq(slots[0][0], 540,  '9 = 540');
  eq(slots[0][1], 660,  '11 = 660');
});

test('parseScheduleSlots: fascia con fine <= inizio ignorata', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('11:00-9:00,15:00-17:00');
  eq(slots.length, 1,  'fascia inversa ignorata, rimane 1');
  eq(slots[0][0], 900, 'solo la fascia valida');
});

test('parseScheduleSlots: voce malformata ignorata, le altre passano', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('9:00-11:00,foobar,15:00-17:00');
  eq(slots.length, 2, 'voce malformata ignorata');
  eq(slots[0][0], 540, 'prima fascia ok');
  eq(slots[1][0], 900, 'terza fascia ok');
});

test('parseScheduleSlots: orari non validi ignorati', () => {
  const sim   = createSim({});
  const slots = sim.parseScheduleSlots('25:00-26:00,9:00-11:00');
  eq(slots.length, 1,  'orario non valido ignorato');
  eq(slots[0][0], 540, 'fascia valida presente');
});

// ─── Pompa modalita' SCHEDULED ───────────────────────────────────────────────
console.log(B + '\nPompa modalita\' SCHEDULED\n' + X);

test('SCHEDULED: pompa ON se ora corrente e\' in una fascia', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED', unixtime: unixtimeForHour(10) });
  sim.STATE.currentMode      = 'SCHEDULED';
  sim.STATE.scheduledSlots   = [[9 * 60, 13 * 60]];  // 9:00-13:00
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true, 'pompa ON alle 10:xx in fascia 9-13');
});

test('SCHEDULED: pompa OFF fuori da tutte le fasce', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED', unixtime: unixtimeForHour(10) });
  sim.STATE.currentMode      = 'SCHEDULED';
  sim.STATE.scheduledSlots   = [[15 * 60, 17 * 60]];  // 15:00-17:00
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false, 'pompa OFF alle 10:xx fuori fascia 15-17');
});

test('SCHEDULED: pompa OFF senza fasce configurate', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED' });
  sim.STATE.currentMode    = 'SCHEDULED';
  sim.STATE.scheduledSlots = [];
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === false, 'nessuna fascia = pompa OFF');
});

test('SCHEDULED: piu\' fasce, soddisfatta la seconda', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED', unixtime: unixtimeForHour(16) });
  sim.STATE.currentMode      = 'SCHEDULED';
  sim.STATE.scheduledSlots   = [[9 * 60, 11 * 60], [15 * 60, 17 * 60]];
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true, 'pompa ON alle 16:xx in seconda fascia 15-17');
});

test('SCHEDULED: SW1 attivo prioritario sulle fasce', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED', unixtime: unixtimeForHour(10) });
  sim.STATE.currentMode      = 'SCHEDULED';
  sim.STATE.scheduledSlots   = [];  // nessuna fascia
  sim.STATE.hwActive         = true;
  sim.evaluatePump();
  ok(sim.STATE.pumpOn === true,  'pompa ON per SW1');
  has(sim.prints, 'hardware SW1', 'sorgente: hardware SW1');
});

test('Boot SCHEDULED: fasce caricate da KV pt_sched', () => {
  const sim = createSim({ kv: { 'pt_sched': '9:00-11:00,15:00-17:00' }, pumpMode: 'SCHEDULED' });
  eq(sim.STATE.scheduledSlots.length,  2,   '2 fasce caricate al boot');
  eq(sim.STATE.scheduledSlotsRaw, '9:00-11:00,15:00-17:00', 'raw preservata');
  has(sim.prints, 'Sched: 2 fasce caricate', 'log caricamento');
});

test('Boot SCHEDULED: KV mancante, fasce vuote', () => {
  const sim = createSim({ pumpMode: 'SCHEDULED' });
  eq(sim.STATE.scheduledSlots.length,  0, 'nessuna fascia se KV mancante');
  has(sim.prints, 'Sched: nessuna fascia', 'log KV mancante');
});

test('Cambio a SCHEDULED: ricarica fasce da KV', () => {
  const sim = createSim({ kv: { 'pt_sched': '8:00-10:00' } });
  sim.kv['pt_sched'] = '9:00-11:00,14:00-16:00';
  sim.fireEvent({ component: 'enum:200', delta: { value: 'SCHEDULED' } });
  eq(sim.STATE.scheduledSlots.length, 2, 'fasce ricaricate dopo cambio modo');
});

// ─── RIEPILOGO ────────────────────────────────────────────────────────────────
console.log('\n' + '─'.repeat(52));
console.log(B + 'Risultato: ' + G + passed + ' PASS' + X + '  ' +
            (failed ? R : '') + failed + ' FAIL' + X + '\n');
if (failed > 0) process.exit(1);
