"""SAG NAV (formerly OKNav) - offline/online turn-by-turn navigation for Oklahoma.

Native desktop window (Edge WebView2 via pywebview). No web server:
the page talks to this Python process through pywebview's JS bridge for
offline map tiles, GPS (serial NMEA), route storage and keep-awake.
"""
import base64
import ctypes
import json
import os
import sys
import threading
import time
import uuid

import webview

try:
    import serial
    import serial.tools.list_ports
except ImportError:  # GPS puck support is optional
    serial = None

APP_DIR = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
# The page, offline map pack, voices and speech models live next to OKNav.exe (or oknav.py),
# so they can be updated without rebuilding the exe
DATA_ROOT = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
WEB_DIR = os.path.join(DATA_ROOT, "web")
if not os.path.exists(os.path.join(WEB_DIR, "index.html")):
    WEB_DIR = os.path.join(APP_DIR, "web")
OFFLINE_DIR = os.path.join(DATA_ROOT, "web", "offline")
if not os.path.isdir(OFFLINE_DIR):
    OFFLINE_DIR = os.path.join(WEB_DIR, "offline")
PMTILES_PATH = os.path.join(OFFLINE_DIR, "oklahoma.pmtiles")

USER_DIR = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "OKNav")
ROUTES_DIR = os.path.join(USER_DIR, "routes")
SETTINGS_PATH = os.path.join(USER_DIR, "settings.json")
os.makedirs(ROUTES_DIR, exist_ok=True)

window = None


# ---------------------------------------------------------------- NMEA GPS
def _nmea_coord(value, hemi):
    if not value:
        return None
    dot = value.index(".")
    deg = float(value[: dot - 2])
    minutes = float(value[dot - 2:])
    v = deg + minutes / 60.0
    return -v if hemi in ("S", "W") else v


def _nmea_ok(line):
    if "*" not in line:
        return True
    body, _, cs = line[1:].partition("*")
    calc = 0
    for ch in body:
        calc ^= ord(ch)
    try:
        return calc == int(cs[:2], 16)
    except ValueError:
        return False


class SerialGps:
    def __init__(self, push):
        self.push = push
        self.thread = None
        self.stop_evt = threading.Event()
        self.state = {}

    def start(self, port, baud):
        self.stop()
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, args=(port, int(baud)), daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_evt.set()
        if self.thread:
            self.thread.join(timeout=2)
        self.thread = None

    def _run(self, port, baud):
        while not self.stop_evt.is_set():
            try:
                with serial.Serial(port, baud, timeout=1) as ser:
                    self.push({"type": "status", "text": f"Connected {port} @ {baud}"})
                    buf = b""
                    while not self.stop_evt.is_set():
                        chunk = ser.read(512)
                        if not chunk:
                            continue
                        buf += chunk
                        while b"\n" in buf:
                            raw, buf = buf.split(b"\n", 1)
                            line = raw.decode("ascii", "ignore").strip()
                            # u-blox mixes binary UBX into the stream with no newline,
                            # so a sentence can be glued onto junk: start at the last '$'.
                            i = line.rfind("$")
                            if i > 0:
                                line = line[i:]
                            if line.startswith("$") and _nmea_ok(line):
                                self._sentence(line)
            except Exception as e:  # unplugged, busy, wrong port...
                self.push({"type": "status", "text": f"GPS error: {e}. Retrying..."})
                self.stop_evt.wait(3)

    def _sentence(self, line):
        f = line.split("*")[0].split(",")
        kind = f[0][3:]
        try:
            if kind == "GGA":
                self.state["fixq"] = int(f[6] or 0)
                self.state["sats"] = int(f[7] or 0)
                self.state["hdop"] = float(f[8] or 0)
                self.state["alt"] = float(f[9]) if f[9] else None
            elif kind == "RMC":
                if f[2] != "A":
                    self.push({"type": "nofix", "sats": self.state.get("sats", 0)})
                    return
                lat = _nmea_coord(f[3], f[4])
                lon = _nmea_coord(f[5], f[6])
                spd = float(f[7]) * 0.514444 if f[7] else None  # knots -> m/s
                crs = float(f[8]) if f[8] else None
                hdop = self.state.get("hdop") or 1.5
                self.push({
                    "type": "fix", "lat": lat, "lon": lon, "speed": spd, "course": crs,
                    "acc": hdop * 5.0, "sats": self.state.get("sats"), "t": time.time() * 1000,
                })
        except (ValueError, IndexError):
            pass


# ---------------------------------------------------------------- neural voice (Piper, offline)
VOICES_DIR = os.path.join(DATA_ROOT, "voices")
SPEECH_DIR = os.path.join(DATA_ROOT, "speech")


class Speaker:
    """Queue of phrases spoken with Piper neural voices; played async so it can be interrupted."""

    def __init__(self):
        import queue
        self.q = queue.Queue()
        self.voices = {}
        self.cache = {}
        self.busy = False
        self.stop_evt = threading.Event()
        self.tmpdir = os.path.join(USER_DIR, "tts")
        os.makedirs(self.tmpdir, exist_ok=True)
        threading.Thread(target=self._run, daemon=True).start()

    @staticmethod
    def available():
        if not os.path.isdir(VOICES_DIR):
            return []
        return sorted(f[:-5] for f in os.listdir(VOICES_DIR) if f.endswith(".onnx") and os.path.exists(os.path.join(VOICES_DIR, f + ".json")))

    def _voice(self, name):
        if name not in self.voices:
            from piper_tts import PiperVoice
            self.voices[name] = PiperVoice.load(os.path.join(VOICES_DIR, name + ".onnx"))
        return self.voices[name]

    def _synth(self, text, name, rate):
        import io
        import wave
        key = (text, name, rate)
        if key in self.cache:
            return self.cache[key]
        v = self._voice(name)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            try:
                from piper_tts import SynthesisConfig
                v.synthesize_wav(text, wf, syn_config=SynthesisConfig(length_scale=1.0 / max(0.5, float(rate))))
            except ImportError:
                v.synthesize_wav(text, wf)
        data = buf.getvalue()
        with wave.open(io.BytesIO(data)) as wf:
            dur = wf.getnframes() / float(wf.getframerate())
        if len(self.cache) > 200:
            self.cache.clear()
        self.cache[key] = (data, dur)
        return data, dur

    def say(self, text, name, urgent=False, rate=1.0):
        if urgent:
            self.stop()
        self.q.put((text, name, rate))

    def stop(self):
        import winsound
        while not self.q.empty():
            try:
                self.q.get_nowait()
            except Exception:
                break
        self.stop_evt.set()
        winsound.PlaySound(None, 0)

    def _run(self):
        import winsound
        n = 0
        while True:
            text, name, rate = self.q.get()
            try:
                data, dur = self._synth(text, name, rate)
                n = (n + 1) % 4
                path = os.path.join(self.tmpdir, f"say{n}.wav")
                with open(path, "wb") as fh:
                    fh.write(data)
                self.stop_evt.clear()
                self.busy = True
                winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_NODEFAULT)
                self.stop_evt.wait(dur + 0.15)
            except Exception as e:
                print("TTS error:", e)
            finally:
                self.busy = False


# ---------------------------------------------------------------- voice commands (offline)
# Vosk listens all the time (cheap) for the wake word and to find where each spoken phrase
# ends. The command itself (after the wake word or 🎤) is then re-read by Whisper, which
# knows far more words, including Oklahoma town names Vosk's small vocabulary lacks.
WHISPER_PROMPT = ("Navigation commands in Oklahoma. Take me to Tahlequah. Navigate to Okmulgee. "
                  "Go to Wewoka, Pawhuska, Chickasha, Sallisaw, Okemah, Anadarko, Waurika, Muskogee, Stillwater.")


class Whisper:
    def __init__(self):
        self.model = None
        self.name = None
        self.lock = threading.Lock()

    @staticmethod
    def available():
        try:
            import faster_whisper  # noqa: F401
        except ImportError:
            return []
        if not os.path.isdir(SPEECH_DIR):
            return []
        return [d[8:] for d in os.listdir(SPEECH_DIR)
                if d.startswith("whisper-") and os.path.exists(os.path.join(SPEECH_DIR, d, "model.bin"))]

    def load(self, quality):
        have = self.available()
        want = "small.en" if quality == "best" else "base.en"
        name = want if want in have else (have[0] if have else None)
        if not name:
            return None
        with self.lock:
            if self.name != name:
                from faster_whisper import WhisperModel
                self.model = WhisperModel(os.path.join(SPEECH_DIR, "whisper-" + name), device="cpu",
                                          compute_type="int8", cpu_threads=max(2, (os.cpu_count() or 4)))
                self.name = name
        return self.model

    def transcribe(self, pcm16, quality):
        import numpy as np
        m = self.load(quality)
        if m is None:
            return None
        audio = np.frombuffer(pcm16, np.int16).astype(np.float32) / 32768.0
        peak = float(np.abs(audio).max()) if audio.size else 0
        if peak > 0.005:
            audio = audio * min(8.0, 0.7 / peak)  # quiet mic -> normalize
        with self.lock:
            segs, _ = m.transcribe(audio, language="en", beam_size=3, initial_prompt=WHISPER_PROMPT,
                                   without_timestamps=True, condition_on_previous_text=False)
            text = " ".join(s.text for s in segs).strip()
        # Whisper sometimes echoes its prompt on silence
        if not text or text.lower().startswith("navigation commands"):
            return ""
        return text


class Listener:
    def __init__(self, push, speaker):
        self.push, self.speaker = push, speaker
        self.thread = None
        self.stop_evt = threading.Event()
        self.whisper = Whisper()
        self.armed_until = 0.0
        self.wake = "jarvis"
        self.quality = "fast"

    def configure(self, wake, quality):
        self.wake = (wake or "jarvis").lower().strip()
        self.quality = quality or "fast"
        if self.whisper.available():
            threading.Thread(target=lambda: self.whisper.load(self.quality), daemon=True).start()

    def arm(self, seconds):
        self.armed_until = time.time() + float(seconds) if seconds else 0.0

    def _heard_wake(self, text):
        import difflib
        words = text.split()
        n = len(self.wake.split())
        for i in range(len(words)):
            chunk = " ".join(words[i:i + n])
            if chunk == self.wake or difflib.SequenceMatcher(None, chunk, self.wake).ratio() >= 0.75:
                return True
        return False

    @staticmethod
    def model_path():
        if not os.path.isdir(SPEECH_DIR):
            return None
        for d in os.listdir(SPEECH_DIR):
            if d.startswith("vosk-model") and os.path.isdir(os.path.join(SPEECH_DIR, d)):
                return os.path.join(SPEECH_DIR, d)
        return None

    def start(self):
        if self.thread and self.thread.is_alive():
            return "ok"
        if not self.model_path():
            return "Speech model not installed"
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        return "ok"

    def stop(self):
        self.stop_evt.set()

    def _run(self):
        import queue
        import sounddevice as sd
        import vosk
        vosk.SetLogLevel(-1)
        model = vosk.Model(self.model_path())
        rec = vosk.KaldiRecognizer(model, 16000)
        audio = queue.Queue()

        def cb(indata, frames, t, status):
            audio.put(bytes(indata))

        has_whisper = bool(self.whisper.available())
        utt, pre = [], []          # audio of the current phrase, and ~0.75 s before it

        def whisper_final(pcm, vosk_text):
            try:
                text = self.whisper.transcribe(pcm, self.quality)
            except Exception as e:
                self.push({"type": "error", "text": f"Whisper error: {e}"})
                text = None
            self.push({"type": "final", "text": text if text else vosk_text, "engine": "whisper" if text else "vosk"})

        try:
            with sd.RawInputStream(samplerate=16000, blocksize=4000, dtype="int16", channels=1, callback=cb):
                self.push({"type": "listening", "on": True, "whisper": has_whisper})
                last_partial = ""
                while not self.stop_evt.is_set():
                    try:
                        data = audio.get(timeout=0.5)
                    except queue.Empty:
                        continue
                    if self.speaker.busy:  # don't hear our own voice
                        rec.Reset()
                        utt, pre = [], []
                        continue
                    utt.append(data)
                    if len(utt) > 60:  # 15 s cap
                        utt = utt[-60:]
                    if rec.AcceptWaveform(data):
                        text = json.loads(rec.Result()).get("text", "").strip()
                        pcm = b"".join(pre + utt)
                        pre, utt = utt[-3:], []
                        if text and has_whisper and (time.time() < self.armed_until or self._heard_wake(text)):
                            self.push({"type": "partial", "text": text, "thinking": True})
                            threading.Thread(target=whisper_final, args=(pcm, text), daemon=True).start()
                        elif text:
                            self.push({"type": "final", "text": text, "engine": "vosk"})
                        last_partial = ""
                    else:
                        p = json.loads(rec.PartialResult()).get("partial", "")
                        if p and p != last_partial:
                            last_partial = p
                            self.push({"type": "partial", "text": p})
        except Exception as e:
            self.push({"type": "error", "text": f"Microphone error: {e}"})
        self.push({"type": "listening", "on": False})


# ---------------------------------------------------------------- APRS-IS (receive only)
class AprsIs:
    """Listen-only APRS-IS client (passcode -1 = cannot transmit). Pushes station positions to the page."""
    SERVERS = [("rotate.aprs2.net", 14580), ("noam.aprs2.net", 14580)]

    def __init__(self, push):
        self.push = push
        self.thread = None
        self.stop_evt = threading.Event()
        self.sock = None
        self.cfg = None
        self.pending = {}            # call -> latest position, sent to the page once a second
        self.known = {}              # call -> latest position, saved to disk so a restart isn't empty
        self.plock = threading.Lock()
        self._load_cache()
        threading.Thread(target=self._flusher, daemon=True).start()

    CACHE = os.path.join(USER_DIR, "aprs_cache.json")
    KEEP_MS = 3 * 3600 * 1000

    def _load_cache(self):
        try:
            with open(self.CACHE, encoding="utf-8") as fh:
                now = time.time() * 1000
                self.known = {m["call"]: m for m in json.load(fh) if now - m.get("t", 0) < self.KEEP_MS}
        except Exception:
            self.known = {}

    def save_cache(self):
        now = time.time() * 1000
        with self.plock:
            items = [m for m in self.known.values() if now - m.get("t", 0) < self.KEEP_MS]
        try:
            with open(self.CACHE, "w", encoding="utf-8") as fh:
                json.dump(items, fh)
        except OSError:
            pass

    def cached(self):
        now = time.time() * 1000
        with self.plock:
            return [m for m in self.known.values() if now - m.get("t", 0) < self.KEEP_MS]

    def _flusher(self):
        last_save = time.time()
        while True:
            time.sleep(1.0)
            if time.time() - last_save > 60:
                last_save = time.time()
                self.save_cache()
            with self.plock:
                items, self.pending = list(self.pending.values()), {}
            if items:
                try:
                    self.push({"type": "batch", "items": items})
                except Exception:
                    pass

    def start(self, login, filt):
        login = "".join(c for c in (login or "").upper() if c.isalnum() or c == "-")[:9]
        if not login:
            return "Enter your callsign (used only to log in; nothing is transmitted)"
        try:
            import aprslib  # noqa: F401
        except ImportError:
            return "aprslib not installed: pip install aprslib"
        cfg = (login, (filt or "").strip())
        if not cfg[1]:
            return "Nothing to listen for: add SAG callsigns or turn on All APRS"
        if self.thread and self.thread.is_alive():
            if cfg == self.cfg:
                return "ok"
            self.stop()
        self.cfg = cfg
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, args=cfg, daemon=True)
        self.thread.start()
        return "ok"

    def stop(self):
        self.stop_evt.set()
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass
        if self.thread:
            self.thread.join(timeout=3)
        self.thread = None

    def _run(self, login, filt):
        import socket
        import aprslib
        n = 0
        servers = self.SERVERS
        while not self.stop_evt.is_set():
            host, port = servers[n % len(servers)]
            n += 1
            try:
                self.push({"type": "status", "text": f"Connecting to {host}…", "ok": False})
                self.sock = socket.create_connection((host, port), timeout=15)
                self.sock.settimeout(75)  # servers send a keepalive every ~20 s
                f = self.sock.makefile("rb")
                f.readline()
                login_line = f"user {login} pass -1 vers SAGNav 1.1 filter {filt}"
                self.sock.sendall((login_line + "\r\n").encode("ascii", "ignore"))
                self.push({"type": "status", "text": f"Listening (receive only) via {host}", "ok": True})
                n = 0
                while not self.stop_evt.is_set():
                    raw = f.readline()
                    if not raw:
                        raise ConnectionError("server closed the connection")
                    line = raw.decode("latin-1").strip()
                    if line.startswith("#") and "not allowed" in line.lower():
                        self.push({"type": "status", "text": f"Server refused login '{login}' — enter your own callsign", "ok": False})
                        self.stop_evt.wait(60)
                        break
                    if not line or line.startswith("#"):
                        continue
                    self._packet(aprslib, line)
            except Exception as e:
                if self.stop_evt.is_set():
                    break
                self.push({"type": "status", "text": f"APRS-IS: {e}. Retrying…", "ok": False})
                self.stop_evt.wait(min(60, 5 * max(1, n)))
            finally:
                try:
                    if self.sock:
                        self.sock.close()
                except OSError:
                    pass
        self.push({"type": "status", "text": "Off", "ok": False})

    def _packet(self, aprslib, line):
        try:
            p = aprslib.parse(line)
        except Exception:
            return
        if "latitude" not in p or "longitude" not in p:
            return
        name = p.get("object_name") or p.get("item_name")
        if name is not None and p.get("alive") is False:
            self.push({"type": "kill", "call": name.strip()})
            return
        spd = p.get("speed")  # km/h
        call = (name or p.get("from", "?")).strip()
        with self.plock:
            self.pending[call] = {
                "type": "pos", "call": call, "from": p.get("from"),
                "object": name is not None, "lat": round(p["latitude"], 5), "lon": round(p["longitude"], 5),
                "course": p.get("course"), "mph": round(spd / 1.609344) if spd is not None else None,
                "sym": (p.get("symbol_table") or "/") + (p.get("symbol") or "."),
                "comment": (p.get("comment") or "")[:60], "t": time.time() * 1000,
            }
            self.known[call] = self.pending[call]

    def aprsfi(self, key, calls):
        """Last known positions of named stations from aprs.fi (needs the user's free API key)."""
        import urllib.parse
        import urllib.request
        names = [c for c in calls if c and "*" not in c][:20]
        if not key or not names:
            return []
        url = "https://api.aprs.fi/api/get?" + urllib.parse.urlencode(
            {"name": ",".join(names), "what": "loc", "apikey": key, "format": "json"})
        req = urllib.request.Request(url, headers={"User-Agent": "SAGNav/1.1 (desktop navigation app)"})
        with urllib.request.urlopen(req, timeout=10) as r:
            j = json.loads(r.read().decode("utf-8"))
        if j.get("result") != "ok":
            raise RuntimeError(j.get("description") or "aprs.fi error")
        out = []
        for e in j.get("entries", []):
            spd = e.get("speed")
            m = {"type": "pos", "call": e["name"], "from": e.get("srccall", e["name"]), "object": e.get("type") in ("o", "i"),
                 "lat": float(e["lat"]), "lon": float(e["lng"]),
                 "course": float(e["course"]) if e.get("course") not in (None, "") else None,
                 "mph": round(float(spd) / 1.609344) if spd not in (None, "") else None,
                 "sym": e.get("symbol") or "/.", "comment": (e.get("comment") or "")[:60],
                 "t": float(e.get("lasttime") or e.get("time")) * 1000}
            out.append(m)
            with self.plock:
                if m["call"] not in self.known or self.known[m["call"]]["t"] < m["t"]:
                    self.known[m["call"]] = m
        return out


# ---------------------------------------------------------------- JS API
class Api:
    def __init__(self):
        self._pm_lock = threading.Lock()
        self._pm = None
        self.gps = SerialGps(self._push_gps)
        self.speaker = Speaker()
        self.listener = Listener(self._push_voice, self.speaker)
        self.aprs = AprsIs(self._push_aprs)

    # --- neural voice + voice commands
    def tts_voices(self):
        return Speaker.available()

    def tts_speak(self, text, voice, urgent=False, rate=1.0):
        self.speaker.say(text, voice, bool(urgent), rate)
        return "ok"

    def tts_preload(self, voice):
        threading.Thread(target=lambda: self.speaker._synth("Ready.", voice, 1.0), daemon=True).start()
        return "ok"

    def tts_stop(self):
        self.speaker.stop()
        return "ok"

    def listen_start(self):
        return self.listener.start()

    def listen_stop(self):
        self.listener.stop()
        return "ok"

    def listen_config(self, wake, quality):
        self.listener.configure(wake, quality)
        return {"whisper": Whisper.available()}

    def listen_arm(self, seconds):
        self.listener.arm(seconds)
        return "ok"

    def speech_available(self):
        return bool(Listener.model_path())

    # --- APRS (receive only, from the APRS-IS internet feed)
    def aprs_start(self, login, filt):
        return self.aprs.start(login, filt)

    def aprs_stop(self):
        self.aprs.stop()
        return "ok"

    def aprs_cached(self):
        return self.aprs.cached()

    def aprs_lookup(self, key, calls):
        try:
            return {"ok": True, "items": self.aprs.aprsfi((key or "").strip(), calls or [])}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def _push_aprs(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onAprs && OKNav.onAprs({json.dumps(msg)})")

    def _push_voice(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onVoice && OKNav.onVoice({json.dumps(msg)})")

    # --- offline map pack
    def offline_info(self):
        if os.path.exists(PMTILES_PATH):
            return {"available": True, "mb": round(os.path.getsize(PMTILES_PATH) / 1e6),
                    "path": PMTILES_PATH}
        return {"available": False, "path": PMTILES_PATH}

    def read_range(self, offset, length):
        with self._pm_lock:
            if self._pm is None:
                self._pm = open(PMTILES_PATH, "rb")
            self._pm.seek(int(offset))
            data = self._pm.read(int(length))
        return base64.b64encode(data).decode("ascii")

    def read_asset(self, rel):
        """Fonts / sprites for the offline style (restricted to the offline folder)."""
        path = os.path.normpath(os.path.join(OFFLINE_DIR, rel))
        if not path.startswith(os.path.normpath(OFFLINE_DIR)) or not os.path.isfile(path):
            return None
        with open(path, "rb") as fh:
            return base64.b64encode(fh.read()).decode("ascii")

    # --- GPS
    def list_ports(self):
        if serial is None:
            return []
        return [{"device": p.device, "desc": p.description} for p in serial.tools.list_ports.comports()]

    def gps_start(self, port, baud):
        if serial is None:
            return "pyserial not installed"
        self.gps.start(port, baud)
        return "ok"

    def gps_stop(self):
        self.gps.stop()
        return "ok"

    def _push_gps(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onNativeGps({json.dumps(msg)})")

    # --- routes
    def list_routes(self):
        out = []
        for fn in os.listdir(ROUTES_DIR):
            if fn.endswith(".json"):
                try:
                    with open(os.path.join(ROUTES_DIR, fn), encoding="utf-8") as fh:
                        r = json.load(fh)
                    out.append({"id": r["id"], "name": r["name"], "km": r.get("km"),
                                "added": r.get("added", 0), "source": r.get("source", "")})
                except Exception:
                    pass
        return sorted(out, key=lambda r: -r["added"])

    def load_route(self, rid):
        with open(os.path.join(ROUTES_DIR, os.path.basename(rid) + ".json"), encoding="utf-8") as fh:
            return json.load(fh)

    def save_route(self, route):
        route.setdefault("id", uuid.uuid4().hex[:12])
        route.setdefault("added", time.time())
        with open(os.path.join(ROUTES_DIR, os.path.basename(route["id"]) + ".json"), "w", encoding="utf-8") as fh:
            json.dump(route, fh)
        return route["id"]

    def delete_route(self, rid):
        p = os.path.join(ROUTES_DIR, os.path.basename(rid) + ".json")
        if os.path.exists(p):
            os.remove(p)
        return "ok"

    # --- address search fallback (Nominatim needs a User-Agent the web page can't set)
    def geocode(self, q):
        import urllib.parse
        import urllib.request
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode({
            "q": q, "format": "jsonv2", "limit": 8, "countrycodes": "us", "addressdetails": 1,
            "viewbox": "-103.05,37.05,-94.4,33.6", "bounded": 1,
        })
        req = urllib.request.Request(url, headers={"User-Agent": "SAGNav/1.1 (personal navigation app)"})
        try:
            with urllib.request.urlopen(req, timeout=8) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:
            return {"error": str(e)}

    # --- settings
    def load_settings(self):
        try:
            with open(SETTINGS_PATH, encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            return {}

    def save_settings(self, s):
        with open(SETTINGS_PATH, "w", encoding="utf-8") as fh:
            json.dump(s, fh)
        return "ok"

    # --- keep the laptop awake while navigating
    def keep_awake(self, on):
        ES_CONTINUOUS, ES_SYSTEM, ES_DISPLAY = 0x80000000, 0x1, 0x2
        flags = ES_CONTINUOUS | (ES_SYSTEM | ES_DISPLAY if on else 0)
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
        return "ok"

    def toggle_fullscreen(self):
        window.toggle_fullscreen()
        return "ok"


def selftest():
    """SAGNav.exe --selftest : check the bundled parts load, write selftest.txt next to the exe."""
    out = []
    def t(name, fn):
        try:
            out.append(f"OK   {name}: {fn()}")
        except Exception as e:
            out.append(f"FAIL {name}: {type(e).__name__}: {e}")
    t("web dir", lambda: WEB_DIR)
    t("vosk", lambda: (__import__("vosk").Model(Listener.model_path()) and Listener.model_path()))
    t("whisper", lambda: (Whisper().load("fast") and Whisper.available()))
    t("piper", lambda: (Speaker()._voice(Speaker.available()[0]) and Speaker.available()))
    t("sounddevice", lambda: str(__import__("sounddevice").query_devices(kind="input")["name"]))
    t("aprslib", lambda: __import__("aprslib").parse("N0CALL>APRS:!3529.00N/09731.00W>test")["latitude"])
    t("serial", lambda: len(serial.tools.list_ports.comports()) if serial else "missing")
    with open(os.path.join(DATA_ROOT, "selftest.txt"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(out) + "\n")


def main():
    global window
    if "--selftest" in sys.argv:
        return selftest()
    api = Api()
    window = webview.create_window(
        "SAG NAV",
        os.path.join(WEB_DIR, "index.html"),
        js_api=api, width=1280, height=800, min_size=(800, 500),
        background_color="#111418",
    )
    webview.start(gui="edgechromium", debug="--debug" in sys.argv, private_mode=False)
    api.gps.stop()
    api.aprs.stop()
    api.aprs.save_cache()
    api.keep_awake(False)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback
        with open(os.path.join(USER_DIR, "error.log"), "a", encoding="utf-8") as fh:
            fh.write(time.strftime("%Y-%m-%d %H:%M:%S ") + traceback.format_exc() + "\n")
        raise
