#!/usr/bin/env python3
"""
Script di ripristino configurazione per Shelly Pro 2PM (variante Pro Sensor Addon).

Da usare quando un aggiornamento firmware (o un factory reset) ha cancellato
virtual components, KV store e configurazione dell'addon, ma il dispositivo e'
ancora raggiungibile in rete con lo stesso IP e il Wi-Fi e' gia' configurato.

Esegue, in ordine, tutti i passi manuali descritti in README.md
("Variante hardware: Shelly Pro Sensor Addon" -> "Installazione rapida"):

  1. Verifica raggiungibilita' e versione firmware
  2. Abilita il Sensor Addon (Sys.SetConfig) e riavvia se necessario
  3. Pausa per l'associazione manuale della sonda DS18B20 (Settings -> Add-on),
     passo che richiede la UI web perche' l'API SensorAddon.* e' beta e non
     documentata in modo stabile
  4. Imposta SW1 in modalita' Detached
  5. Ricrea i virtual components (enum:200, text:200-204)
  6. Ricrea le chiavi KV obbligatorie (pt_lat, pt_lon)
  7. (opzionale) Carica pompa_piscina_pro.min.js come script e lo avvia

Uso:
    python3 reset_shelly_pro.py --lat 45.40 --lon 11.87
    python3 reset_shelly_pro.py --lat 45.40 --lon 11.87 --skip-script
    python3 reset_shelly_pro.py --ip 192.168.100.185 --lat 45.40 --lon 11.87

Nessuna dipendenza esterna: solo libreria standard.
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.request

DEFAULT_IP = "192.168.100.185"
SCRIPT_NAME = "pompa_piscina"

# Ordine di creazione = ordine con cui vengono assegnati gli ID (200, 200, 201...).
# Il primo enum creato diventa enum:200, il primo text text:200, il secondo
# text:201, ecc. Se sul dispositivo esistono gia' altri virtual component
# (residui da versioni precedenti), gli ID assegnati NON saranno quelli attesi:
# in tal caso lo script segnala il problema invece di procedere alla cieca.
VIRTUAL_COMPONENTS = [
    {
        "expected_id": 200,
        "type": "enum",
        "config": {
            "name": "Modalita Pompa",
            "options": ["AUTO", "ON", "OFF", "EXTERNAL", "SCHEDULED"],
            "default_value": "AUTO",
            "persisted": True,
        },
    },
    {"expected_id": 200, "type": "text", "config": {"name": "Temperatura Acqua", "default_value": ""}},
    {"expected_id": 201, "type": "text", "config": {"name": "Meteo Attuale", "default_value": ""}},
    {"expected_id": 202, "type": "text", "config": {"name": "Previsioni Domani", "default_value": ""}},
    {"expected_id": 203, "type": "text", "config": {"name": "Fascia Oraria", "default_value": ""}},
    {"expected_id": 204, "type": "text", "config": {"name": "Stato Scheduled", "default_value": ""}},
]

SCRIPT_CHUNK_SIZE = 1024


def rpc(ip, method, params=None, timeout=10):
    body = json.dumps({"id": 1, "method": method, "params": params or {}}).encode("utf-8")
    req = urllib.request.Request(
        "http://%s/rpc" % ip, data=body, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            envelope = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        payload = e.read().decode("utf-8", errors="replace")
        raise RuntimeError("%s -> HTTP %s: %s" % (method, e.code, payload)) from None
    except urllib.error.URLError as e:
        raise RuntimeError("%s -> dispositivo non raggiungibile (%s)" % (method, e)) from None
    # La risposta POST /rpc e' una busta JSON-RPC: {"id":1,"src":...,"result":{...}}
    # oppure {"id":1,...,"error":{"code":...,"message":...}}. L'"id" della busta e'
    # quello della richiesta, NON un dato del dispositivo: va sempre scartata.
    if "error" in envelope:
        err = envelope["error"]
        raise RuntimeError("%s -> errore %s: %s" % (method, err.get("code"), err.get("message")))
    return envelope.get("result", {})


def step(title):
    print("\n=== %s ===" % title)


def confirm(prompt):
    ans = input("%s [s/N] " % prompt).strip().lower()
    return ans in ("s", "si", "y", "yes")


def wait_for_device(ip, max_wait=90):
    print("Attendo che %s torni raggiungibile (max %ds)..." % (ip, max_wait))
    start = time.time()
    while time.time() - start < max_wait:
        try:
            rpc(ip, "Shelly.GetDeviceInfo", timeout=3)
            print("Dispositivo di nuovo online dopo %ds." % int(time.time() - start))
            return True
        except RuntimeError:
            time.sleep(2)
    print("ATTENZIONE: il dispositivo non ha risposto entro %ds, verifica manualmente." % max_wait)
    return False


def step_check_device(ip):
    step("1. Verifica dispositivo")
    info = rpc(ip, "Shelly.GetDeviceInfo")
    print("Modello: %s  |  Firmware: %s  |  App: %s" % (
        info.get("model", "?"), info.get("ver", "?"), info.get("app", "?")))
    ver = info.get("ver", "")
    if ver.startswith("1."):
        print("ATTENZIONE: firmware %s < 2.0, il Sensor Addon non e' supportato." % ver)
        if not confirm("Continuare comunque?"):
            sys.exit(1)


def step_enable_addon(ip, skip):
    step("2. Abilitazione Sensor Addon")
    if skip:
        print("Saltato (--skip-addon).")
        return
    cfg = rpc(ip, "Sys.GetConfig")
    current = cfg.get("device", {}).get("addon_type")
    if current == "sensor":
        print("Addon gia' abilitato (addon_type=sensor).")
        return
    print("addon_type attuale: %r -> imposto 'sensor'" % current)
    result = rpc(ip, "Sys.SetConfig", {"config": {"device": {"addon_type": "sensor"}}})
    print("Risposta: %s" % result)
    if result.get("restart_required"):
        if confirm("Il dispositivo richiede un riavvio per applicare l'addon. Riavviare ora?"):
            try:
                rpc(ip, "Shelly.Reboot")
            except RuntimeError:
                pass  # il device chiude la connessione durante il reboot, e' atteso
            time.sleep(3)
            wait_for_device(ip)
        else:
            print("Riavvia manualmente prima di proseguire, poi rilancia lo script.")
            sys.exit(0)


def probe_reads(ip):
    try:
        status = rpc(ip, "Temperature.GetStatus", {"id": 100})
        if "tC" in status:
            return status["tC"]
    except RuntimeError:
        pass
    return None


def step_pause_for_probe(ip, skip):
    step("3. Associazione sonda DS18B20 all'addon")
    if skip:
        print("Saltato (--skip-probe).")
        return
    t = probe_reads(ip)
    if t is not None:
        print("Sonda gia' associata: temperature:100 legge %.1f C." % t)
        return
    print("temperature:100 non risponde: la sonda va associata dalla UI web")
    print("(Settings -> Add-on) perche' l'API SensorAddon.* e' beta e non ha una")
    print("sintassi pubblica stabile su cui automatizzare il collegamento OneWire.")
    input("Premi INVIO dopo aver associato la sonda al componente temperature:100...")
    t = probe_reads(ip)
    if t is not None:
        print("OK: temperature:100 legge %.1f C" % t)
    else:
        print("ATTENZIONE: temperature:100 non risponde ancora.")
        if not confirm("Continuare comunque?"):
            sys.exit(1)


def step_switch_detached(ip, skip):
    step("4. SW1 in modalita' Detached")
    if skip:
        print("Saltato (--skip-switch).")
        return
    # initial_state "match_input" (default) e' incompatibile con "detached":
    # il firmware risponde -103 "invalid combination". Con la pompa gestita
    # dallo script, "off" all'avvio e' lo stato sicuro (lo script rivaluta
    # subito la gerarchia di controllo appena parte).
    result = rpc(ip, "Switch.SetConfig",
                 {"id": 0, "config": {"in_mode": "detached", "initial_state": "off"}})
    print("Risposta: %s" % result)


def step_virtual_components(ip, skip):
    step("5. Ricreazione Virtual Components")
    if skip:
        print("Saltato (--skip-vc).")
        return
    existing = rpc(ip, "Shelly.GetComponents", {"dynamic_only": True})
    existing_keys = set(c.get("key") for c in existing.get("components", []))
    for vc in VIRTUAL_COMPONENTS:
        key = "%s:%s" % (vc["type"], vc["expected_id"])
        if key in existing_keys:
            print("%-12s (%s) gia' presente, salto." % (key, vc["config"]["name"]))
            continue
        result = rpc(ip, "Virtual.Add", {"type": vc["type"], "config": vc["config"]})
        new_id = result.get("id")
        label = "%s:%s" % (vc["type"], new_id)
        if new_id == vc["expected_id"]:
            print("Creato %-12s (%s) OK" % (label, vc["config"]["name"]))
        else:
            print("Creato %-12s (%s) -- ATTESO id %s, ottenuto %s!" % (
                label, vc["config"]["name"], vc["expected_id"], new_id))
            print("  Il dispositivo aveva gia' altri virtual component dello stesso tipo.")
            print("  Se necessario aggiorna CONFIG.enumID/textID/... in pompa_piscina_pro.js")
            print("  per farli combaciare con gli ID effettivamente creati, oppure elimina")
            print("  i componenti residui e rilancia questo script.")


def step_kv_store(ip, lat, lon, skip):
    step("6. Ricreazione KV Store")
    if skip:
        print("Saltato (--skip-kv).")
        return
    if lat is None or lon is None:
        print("ATTENZIONE: --lat/--lon non forniti, salto pt_lat/pt_lon.")
        return
    rpc(ip, "KVS.Set", {"key": "pt_lat", "value": str(lat)})
    rpc(ip, "KVS.Set", {"key": "pt_lon", "value": str(lon)})
    print("pt_lat=%s  pt_lon=%s salvati." % (lat, lon))


def step_upload_script(ip, script_path, skip):
    step("7. Caricamento script")
    if skip:
        print("Saltato (--skip-script).")
        return
    try:
        with open(script_path, "r", encoding="ascii") as f:
            code = f.read()
    except OSError as e:
        print("ATTENZIONE: impossibile leggere %s (%s), salto il caricamento." % (script_path, e))
        return

    existing_id = None
    listing = rpc(ip, "Script.List")
    for s in listing.get("scripts", []):
        if s.get("name") == SCRIPT_NAME:
            existing_id = s["id"]
            break

    if existing_id is not None:
        print("Script '%s' gia' presente (id=%d), lo fermo e sovrascrivo." % (SCRIPT_NAME, existing_id))
        try:
            rpc(ip, "Script.Stop", {"id": existing_id})
        except RuntimeError:
            pass
        script_id = existing_id
    else:
        created = rpc(ip, "Script.Create", {"name": SCRIPT_NAME})
        script_id = created["id"]
        print("Script creato con id=%d" % script_id)

    for i in range(0, len(code), SCRIPT_CHUNK_SIZE):
        chunk = code[i:i + SCRIPT_CHUNK_SIZE]
        rpc(ip, "Script.PutCode", {"id": script_id, "code": chunk, "append": i > 0})
    print("Codice caricato (%d byte in %d blocchi)." % (
        len(code), (len(code) + SCRIPT_CHUNK_SIZE - 1) // SCRIPT_CHUNK_SIZE))

    rpc(ip, "Script.SetConfig", {"id": script_id, "config": {"enable": True}})
    rpc(ip, "Script.Start", {"id": script_id})
    print("Script avviato con 'Run on startup' abilitato.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--ip", default=DEFAULT_IP, help="IP dello Shelly Pro 2PM (default: %s)" % DEFAULT_IP)
    parser.add_argument("--lat", type=float, default=None, help="Latitudine per pt_lat")
    parser.add_argument("--lon", type=float, default=None, help="Longitudine per pt_lon")
    parser.add_argument("--script", default="pompa_piscina_pro.min.js", help="Percorso dello script minificato da caricare")
    parser.add_argument("--skip-addon", action="store_true")
    parser.add_argument("--skip-probe", action="store_true")
    parser.add_argument("--skip-switch", action="store_true")
    parser.add_argument("--skip-vc", action="store_true")
    parser.add_argument("--skip-kv", action="store_true")
    parser.add_argument("--skip-script", action="store_true")
    args = parser.parse_args()

    if not args.skip_kv and (args.lat is None or args.lon is None):
        print("ATTENZIONE: --lat/--lon non specificati: la stima meteo di fallback non funzionera'")
        print("finche' non imposti pt_lat/pt_lon manualmente. Continuo senza KV store.")

    print("Ripristino configurazione Shelly Pro 2PM su %s" % args.ip)

    step_check_device(args.ip)
    step_enable_addon(args.ip, args.skip_addon)
    step_pause_for_probe(args.ip, args.skip_probe)
    step_switch_detached(args.ip, args.skip_switch)
    step_virtual_components(args.ip, args.skip_vc)
    step_kv_store(args.ip, args.lat, args.lon, args.skip_kv)
    step_upload_script(args.ip, args.script, args.skip_script)

    print("\nFatto. Controlla la console dello script sulla UI web per verificare l'avvio.")


if __name__ == "__main__":
    main()
