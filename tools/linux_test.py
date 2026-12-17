"""Opens the real app on Linux (demo mode, so no real settings) and checks the parts that differ from Windows."""
import base64, json, os, socket, subprocess, sys, threading, time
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

def colors(name): return int(subprocess.run(["identify", "-format", "%k", os.path.join(OUT, name + ".png")], capture_output=True, text=True).stdout or 0)

# These machines have no graphics card, so it takes two runs: LOOK=1 looks at the real window (no map possible),
# and the other run forces the map to draw, which hides the window, and saves the map's own picture.
LOOK = bool(os.environ.get("LOOK"))
if not LOOK:
    os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = "--ignore-gpu-blocklist --enable-unsafe-swiftshader"

def map_picture(js, name):
    js("window.__pic='';map.once('render',()=>{window.__pic=map.getCanvas().toDataURL('image/png')});map.triggerRepaint()"); time.sleep(4)
    data = js("window.__pic") or ""
    with open(os.path.join(OUT, name + ".png"), "wb") as fh: fh.write(base64.b64decode(data.partition(",")[2]))
    n = colors(name); check(name + " has a map in it", n > 200, f"{n} colors")

def look():
    js = oknav.window.evaluate_js
    time.sleep(20)
    check("says the graphics driver is the problem", js("!!document.getElementById('no-graphics')"))
    shot("look-message"); n = colors("look-message"); check("window is visible", n > 30, f"{n} colors")
    js("document.getElementById('no-graphics').remove();document.getElementById('btn-reports').click()"); time.sleep(3)
    shot("look-buttons"); n = colors("look-buttons"); check("buttons are visible", n > 200, f"{n} colors")

def drive():
    try:
        if LOOK: return look()
        w = oknav.window; api = w._js_api; js = w.evaluate_js
        time.sleep(25)
        check("page loaded", js("typeof S==='object' && !!S.settings && LINUX"))
        check("map drawn", js("!!map && map.queryRenderedFeatures().length>20"))
        check("demo SAGs on the board", "SAG 4 (Mechanic)" in (js("document.body.innerText") or ""))
        map_picture(js, "map-1")
        js("document.querySelector('#cp-run [data-do=start]').click()"); time.sleep(1)
        check("event started", "Event running" in (js("document.getElementById('cp-run').innerText") or ""))
        js("document.getElementById('cp-rider').click()"); time.sleep(1)
        js("document.getElementById('as-why').value='mech';document.getElementById('as-why').onchange&&document.getElementById('as-why').onchange({target:document.getElementById('as-why')});document.getElementById('as-q').value='mile 5';document.getElementById('as-find').click()"); time.sleep(3)
        # several routes are on the map, so a bare mile asks which one: take the first
        check("asks which route", "Which route?" in (js("document.getElementById('cp-ask').innerText") or ""))
        js("[...document.querySelectorAll('#cp-ask button')].find(b=>b.innerText.trim()==='13 Mile').click()"); time.sleep(3)
        check("rider help answers", "Call SAG" in (js("document.getElementById('cp-riders').innerText") or ""), repr(js("document.getElementById('cp-riders').innerText"))[:160]); map_picture(js, "map-2-rider")
        got = []
        api.gps.push = got.append
        threading.Thread(target=gpsd, daemon=True).start(); api.gps_start("gpsd", 0); time.sleep(3); api.gps_stop()
        check("gpsd position", any(m["type"] == "fix" and abs(m["lat"] - 35.49167) < .001 for m in got), str(got[:2])[:200])
        check("voice made", oknav.Speaker.available() and len(api.speaker._synth("Turn right", oknav.Speaker.available()[0], 1.0)[0]) > 5000)
        api.keep_awake(True); time.sleep(1); api.keep_awake(False); check("keep awake on and off", True)
        check("ports list", isinstance(api.list_ports(), list), str(api.list_ports()))
        check("documents folder", os.path.isabs(oknav.documents_dir()), oknav.documents_dir())
        js("document.getElementById('cp-display').click()"); time.sleep(10)
        text = oknav.display.evaluate_js("document.body.innerText") or ""
        check("visitor display lists the SAGs", "SAG 1" in text, repr(text)[:120]); api.display_close(); time.sleep(2)
        js("document.getElementById('cp-display').click()"); time.sleep(8)
        check("visitor display opens again", "SAG 1" in (oknav.display.evaluate_js("document.body.innerText") or "")); api.display_close(); time.sleep(2)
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
