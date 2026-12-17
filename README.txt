SAG NAV - Oklahoma turn-by-turn navigation for SAG / support vehicles (Windows desktop app)
Created by KJ5JDO. Free software under the GNU GPL, version 3 or later: see LICENSE and THIRD-PARTY.txt
MANUAL WITH PICTURES: press Help in the app, or open "SAG NAV Manual.pdf"
DEMO: "SAG NAV Demo" on the Desktop shows the app with simulated SAGs. It keeps its own settings.

START:          double-click SAGNav.exe (or the "SAG NAV" shortcut on the Desktop)
OFFLINE MAP:    double-click "Get Offline Map.bat" once (re-run anytime to refresh the map data)
Keep SAGNav.exe together with its folders (_internal, web, voices, speech, tools).

ROUTES
  Routes > Import route file (or drag files onto the window).
  Formats: GPX, KML, KMZ, GeoJSON, TCX, CSV (lat,lon columns).
  "Snap to roads" (needs internet once): matches the route to real roads and adds
  street names plus ramp, merge and roundabout instructions. It saves a new copy,
  and that copy works offline afterward.
  Routes are stored in %APPDATA%\OKNav\routes

EVENT MODE - bike-event support (Settings > Event mode > On)
  For SAG / sweep vehicles working a bike course.
  - Bottom bar shows your COURSE MILE (mile 0 = start, same numbers both directions, easy to call
    out on the radio), the direction (Forward / Reversed) and the distance to the next checkpoint.
  - ⇄ REVERSE (or R key, or say "reverse"/"turn around"): turns you back along the same course from
    where you are. Guidance switches over at once and tells you to U-turn when safe. Press again to
    go forward again.
  - Checkpoints: waypoints in the route file are picked up automatically. Add more with ＋ CP
    (or C key, or say "add checkpoint") at your location, or right-click the map on the course and
    choose ＋ Checkpoint. Rename, delete or "Go" to them in Routes > (route) > Checkpoints.
    "Go" points you the right way toward that checkpoint, reversing if needed.
  - Voice call-outs as you approach and reach each checkpoint. Mile numbers are drawn along the course.

APRS - see the other SAGs (Settings > APRS; receive only, needs internet)
  Listens to the APRS-IS internet feed; nothing is ever transmitted (listen-only login).
  - Your callsign: used only to log in (some servers refuse N0CALL).
  - SAG callsigns: Name=CALL-SSID, separated by commas, e.g.  SAG 1=KJ5ABC-9, Sweep=W5XYZ-7
    (* is a wildcard, e.g. KF5*)
  - The 📡 panel lists each SAG with its course mile and how far ahead/behind you it is.
    Click one to fly to it. Stations go dim after 30 min and disappear after 3 h.
  - Filter: tick which SAGs to monitor (unticked ones are hidden), or tick a station heard nearby
    to add it as a SAG.
  - All APRS: also show every beacon heard near the course, not just the SAGs.
  - Say "Where are the SAGs?" or "Where is SAG 2?"

SAG REPORTS - miles and routes driven (Reports button)
  SAGs on your callsign list (and this vehicle, from its own GPS) are recorded whenever SAG NAV is running
  and hears them. Start event and Stop event fill in the report times for you.
  - Pick the day, set the From / To times to the event's hours, and tick the SAGs to include.
  - Show on map draws what they drove. Create report saves a printable page with maps, a spreadsheet (CSV)
    and a GPX in Documents\SAG NAV Reports, and opens the page. Use its Print button to save a PDF.
  - Miles are straight lines between received positions, so they read a little lower than the odometer,
    more so for SAGs that beacon rarely. Stretches with no positions for over 10 minutes are dashed and
    listed as estimated.
  - Recorded positions are kept in %APPDATA%\OKNav\tracks, one file per day. Delete a file to forget that day.

COMMAND POST MODE (Settings > Command Post mode > On)
  Replaces navigation with a large board of every SAG: speed, course mile, distance, miles today, last heard.
  - Set my location: click the map where you are (no GPS needed), or search an address or grid square and press
    "I'm here". Drag the CP marker to adjust. Distances are measured from there.
    It is remembered. Give it a name to save it as a preset; Change location lists your saved places.
  - Events: save the whole setup (SAG callsigns, route, location, visitor title, alert time, radio) under the
    event's name, and reopen it next time with one tap. Saving with the same name updates it.
    Other laptops: press To file beside an event, copy the .sagevent file over (USB stick or e-mail), then press
    Open event file there (or drag it onto the window). It brings the route and checkpoints along; each laptop
    keeps its own radio settings.
    Route changed this year? Events > Use a new route file. Checkpoints come from the new file; if it
    has none, last time's carry over. The old route stays in Routes.
  - Rider needs help: click where the rider is (or type a course mile, checkpoint or address) and it says which
    SAG to call, by miles along the course. Press "... is going" and it follows that SAG to the rider, then
    switches to "on site" by itself when APRS shows them there.
    Choose Mechanical issue and it calls the mechanic: name that SAG "SAG 4 aka Mechanic=callsign" in Settings.
  - Rider calls and responses are logged. Reports > Create command post report makes a separate report of them.
  - With no radio, or when the radio misses a SAG, online APRS fills in by itself (needs your callsign in Settings).
  - Right-click the map to drop a pin: the SAGs are then listed closest first.
  - Keep all in view zooms the map by itself. Dragging the map turns it off.
  - A SAG not heard for 15 minutes (changeable) turns amber and is announced.
  - Visitor display: opens a look-only map for a TV or second screen. It has its own view, and nothing done on
    it can change the main window. A side panel lists each SAG's distance from the command post. With one screen, drag the window over and press F11.
  - APRS from a radio (this mode only, receive only, works with no internet):
      USB / serial / Bluetooth  - a KISS TNC, or a radio/TNC that prints received packets as text
      Built-in TNC              - no TNC needed: connect the radio's audio to a sound input and SAG NAV decodes it
      Direwolf / network        - the KISS port of Direwolf or another sound-card TNC (usually 127.0.0.1, 8001)

GPS
  Settings > GPS source:
    USB / serial GPS   - any NMEA GPS puck (e.g. a u-blox or BU-353). Pick the COM port; baud is usually 4800 or 9600.
    Windows Location   - built-in GPS on tablets (turn on Windows Location for desktop apps).
    Simulate           - drives the selected route for testing.

MAP
  Auto = online map when there's signal, offline Oklahoma pack when there isn't.
  Online map style (Settings > Map):
    Standard, USGS Satellite (free, no key),
    Google Maps / Satellite / Hybrid  - needs a Google Maps API key with "Map Tiles API" enabled
    Bing / Azure Maps                 - needs an Azure Maps key (Bing Maps keys are retired)

SEARCH (Search button, or press / )
  Addresses and places (online), plus these with no signal: Oklahoma towns, saved routes,
  coordinates ("35.47, -97.51") and Maidenhead grid squares ("EM15fl").
  "Navigate here" calculates a route online, and reroutes automatically if you go off course.

PIN DROP
  Right-click the map (or press and hold on a touchscreen) to drop a pin, then press "Navigate here",
  or say "take me to the pin".

VOICE (Settings > Voice)
  Natural offline voices (Piper): Alan (British male, Linux only for new installs), Northern English male, Ryan, Lessac, Amy.
  Personality: Standard, or Butler (polite AI-assistant style; "Call me" Sir / Ma'am / nothing).
  More voices: https://huggingface.co/rhasspy/piper-voices - drop the .onnx + .onnx.json into the voices folder.

VOICE COMMANDS (Settings > Voice commands; offline, speech stays on this laptop)
  Push to talk: press the mic button or the V key, then speak.
  Wake word: always listening for "Jarvis" (changeable), e.g. "Jarvis, take me to Stillwater".
  Recognition: Whisper (offline) understands Oklahoma town names. Fast ~1 s, Best ~4 s.
  Misheard town names are matched to the nearest real Oklahoma town ("tell equa" -> Tahlequah).
  Models: speech\whisper-base.en and speech\whisper-small.en (re-download: tools\get_whisper.ps1).
  You can say: navigate to <address/place/town>, stop navigation, how far, repeat, where am I,
  zoom in/out, show the route, re-center, satellite view, standard map, night/day mode,
  mute/unmute, recalculate, start the route, simulate.
  Event mode: reverse / turn around, what mile, next checkpoint, add checkpoint,
  go to checkpoint 3, where are the SAGs, where is SAG 2.

KEYS: Space re-center, +/- zoom, M mute, O overview, / search, V talk, R reverse, C checkpoint,
      F11 full screen, Esc close

DEVELOPER
  Run from source: pythonw oknav.py   (pip install pywebview pyserial piper-tts vosk sounddevice faster-whisper aprslib)
  Rebuild the exe after changing oknav.py: tools\build_exe.ps1  (web\ files need no rebuild)

SEVERAL DISTANCES
=================
Import every distance's route file together and they all show on the map, each in its own color with its name.
Tick or untick them in Routes. Where they share a road the colors run side by side.

START EVENT AND SEVERAL CONTROL STATIONS
========================================
On the Command Post board, press Start event when the net opens and Stop event when it closes. Reports use those hours.
With more than one control station: Reports > type each station's name > Save this station's file. On one laptop, press
Add other stations' files. Both reports then cover every station, and nothing is counted twice.

LINUX
=====
Needs Ubuntu 22.04, Debian 12, or newer or Arch and distributions based on it (Fedora should work, but is not tested).
  1. git clone https://github.com/GUAC88/SAGNav-PC.git
  2. cd SAGNav-PC
  3. ./install-linux.sh
Then open SAG NAV from the applications menu. The install downloads about 1.8 GB (map, voices, speech);
"./install-linux.sh --small" skips the offline map and most of the speech files.
  * To update: git pull, then ./install-linux.sh again.
  * GPS: choose USB / serial GPS, or gpsd if another program shares the GPS.
  * Your routes and settings are in ~/.config/OKNav. Event files (.sagevent) work on both Windows and Linux.
  * Radio on a USB interface that keys by RTS or DTR: Linux can raise those lines for an instant when the port
    opens, whatever the program asks for. Use Direwolf / network instead, or turn off transmit on the radio.
