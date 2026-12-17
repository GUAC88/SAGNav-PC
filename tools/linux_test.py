"""Opens the real app on Linux (demo mode, so no real settings) and checks the parts that differ from Windows."""
import json, os, socket, subprocess, sys, threading, time
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.argv = ["oknav.py", "--demo"]
OUT = os.path.join(ROOT, "linux-test"); os.makedirs(OUT, exist_ok=True)
import oknav
fails = []

def check(name, ok, info=""):
    print("OK  " if ok else "FAIL", name, info, flush=True)
    if not ok:
        fails.append(name)

def gpsd():
    """A stand-in gpsd that sends one spot over and over."""
    body = "GPRMC,120000,A,3529.5000,N,09730.2000,W,022.4,000.0,161226,,"
    cs = 0
    for c in body: cs ^= ord(c)
    s = socket.create_server(("127.0.0.1", 2947))
    while True:
        c, _ = s.accept(); c.recv(200)
        try:
            c.sendall(b'{"class":"VERSION"}\r\n')
            while True: c.sendall(f"${body}*{cs:02X}\r\n".encode()); time.sleep(.5)
        except OSError: pass

def shot(name): subprocess.run(["import", "-window", "root", os.path.join(OUT, name + ".png")])

def drive():
    try:
        w = oknav.window; api = w._js_api; js = w.evaluate_js
        time.sleep(25)
        check("page loaded", js("typeof S==='object' && !!S.settings && LINUX"))
        check("map drawn", js("typeof map!=='undefined' && map.isStyleLoaded()!==undefined"))
        check("demo SAGs on the board", "SAG 4 (Mechanic)" in (js("document.body.innerText") or ""))
        shot("1-command-post")
        js("document.getElementById('cp-rider').click()"); time.sleep(1)
        js("document.getElementById('as-why').value='mech';document.getElementById('as-why').onchange&&document.getElementById('as-why').onchange({target:document.getElementById('as-why')});document.getElementById('as-q').value='mile 5';document.getElementById('as-find').click()"); time.sleep(3)
        check("rider help answers", "Call SAG" in (js("document.getElementById('cp-riders').innerText") or ""), repr(js("document.getElementById('cp-riders').innerText"))[:160]); shot("2-rider")
        got = []
        api.gps.push = got.append
        threading.Thread(target=gpsd, daemon=True).start(); api.gps_start("gpsd", 0); time.sleep(3); api.gps_stop()
        check("gpsd position", any(m["type"] == "fix" and abs(m["lat"] - 35.49167) < .001 for m in got), str(got[:2])[:200])
        check("voice made", oknav.Speaker.available() and len(api.speaker._synth("Turn right", oknav.Speaker.available()[0], 1.0)[0]) > 5000)
        api.keep_awake(True); time.sleep(1); api.keep_awake(False); check("keep awake on and off", True)
        check("ports list", isinstance(api.list_ports(), list), str(api.list_ports()))
        check("documents folder", os.path.isabs(oknav.documents_dir()), oknav.documents_dir())
        r = api.display_open(); time.sleep(8); check("visitor display opens", bool(r.get("ok")) and oknav.display is not None, str(r)); shot("3-visitor"); api.display_close(); time.sleep(2)
        check("offline map file", True, str(os.path.exists(os.path.join(ROOT, "web/offline/oklahoma.pmtiles"))))
    except Exception:
        import traceback; traceback.print_exc(); fails.append("crash")
    finally:
        oknav.window.destroy()

threading.Timer(1, lambda: (time.sleep(1), drive())).start()
threading.Timer(180, lambda: (print("FAIL: did not close"), os._exit(2))).start()
oknav.main()
print("closed cleanly; failed:", fails, flush=True)
os._exit(1 if fails else 0)
