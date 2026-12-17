<p align="center"><img src="web/manual/logo.png" width="110" alt="SAG NAV icon"></p>
<h1 align="center">SAG NAV</h1>
<p align="center">Navigation and a command post for SAG and support vehicles at bike events in Oklahoma.<br>Created by KJ5JDO.</p>

![Command Post board with every SAG beside a map showing three event distances](docs/command-post.jpg)

SAG NAV is a desktop app for Windows and Linux. Use it in a SAG vehicle to follow the course, or at a command post to watch every SAG by APRS. It only listens: **it never transmits**.

## Download

**Windows 10 or 11 (64-bit):** get an installer from the [latest release](https://github.com/GUAC88/SAGNav-PC/releases/latest).

| File | What it is |
|---|---|
| `Full-Setup` | The whole app, with the offline Oklahoma map, voices and voice commands |
| `Demo-Setup` | A demonstration with simulated SAGs, kept separate from the real app |

**Linux:** see [Install on Linux](#install-on-linux).

**New here?** Read the [manual with pictures](SAG%20NAV%20Manual.pdf), or press **Help** in the app.

## At the command post

- **One board for every SAG:** speed, course mile, distance from you, miles today and when it was last heard. A SAG that goes quiet is announced.
- **Every distance at once:** load one route file per distance, and each gets its own color.
- **APRS by radio or internet:** use a KISS TNC, a radio that prints packets, Direwolf, or the **built-in TNC**, which needs only the radio's audio. Online APRS fills in when the radio can't.
- **Start event and Stop event:** press them with your radio net, and the reports cover exactly those hours.

### Rider needs help

Say where the rider is and what they need. SAG NAV finds the closest SAG **by miles along the course**, not in a straight line. For a mechanical issue, it suggests the mechanic first.

![Rider needs help, suggesting which SAG to call](docs/rider-needs-help.jpg)

### Visitor display

A look-only map for a TV or second screen. Nothing done on it changes the operator's screen, and rider calls never appear on it.

![Visitor display with SAG distances in a side panel](docs/visitor-display.jpg)

### Reports

- **Mileage report:** the miles and route each SAG drove, with maps, a spreadsheet and a GPX file.
- **Command post report:** who, what, when, where and why for every rider call.
- **Several control stations:** combine their files into one set of reports, with nothing counted twice.

<img src="docs/report.jpg" width="640" alt="Mileage report with a map of the routes driven">

## In a SAG vehicle

- Spoken turn-by-turn directions along the event course, with or without internet
- Your course mile, ready to call out on the radio
- **Reverse**, to turn back along the same course with one tap
- Rest stops and checkpoints, read from the route file or added as you drive
- Where the other SAGs are, by APRS
- Offline voice commands, such as "where is SAG 2"

Routes can be GPX, KML, KMZ, GeoJSON, TCX or CSV files.

![Driving the course with the next turn, course mile and Reverse button](docs/driving.jpg)

## Install on Linux

You need Ubuntu 22.04, Debian 12 or newer, or Arch or a distribution based on it. Fedora should work but hasn't been tested.

```sh
git clone https://github.com/GUAC88/SAGNav-PC.git
cd SAGNav-PC
./install-linux.sh
```

Then open SAG NAV from your applications menu. The install downloads about 1.8 GB. Add `--small` to skip the offline map and most of the speech files.

To update, run `git pull` and then `./install-linux.sh` again.

## Good to know

- The offline map covers Oklahoma only.
- Reported miles read a little lower than an odometer, because they are measured between APRS positions.
- Online APRS needs your callsign, which is used only to log in.
- Every setting and feature is described in [README.txt](README.txt).

## License and credits

Copyright © 2026 KJ5JDO. SAG NAV is free software under the [GNU GPL, version 3 or later](LICENSE), and comes with no warranty.

It is built on the work of many others, including OpenStreetMap, MapLibre, Protomaps, OpenFreeMap, aprslib, aprs.fi and the APRS symbols by Heikki Hannikainen OH7LZB, Piper, Vosk, Whisper and pywebview. Everyone is listed in [THIRD-PARTY.txt](THIRD-PARTY.txt).

The voices have their own terms. Ryan is for non-commercial use only, and Lessac has its own license.
