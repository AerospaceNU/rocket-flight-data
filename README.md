# rocket-flight-data

Logs from flight data.

## Layout

```
flight-data/
  <YYYY-MM-DD> <Rocket Name>/
    attributes.csv
    <Altimeter Type> <Role>/
      attributes.csv
      <original log files the importer parses>
      raw/
        <other raw files kept for the record: binary captures, exports, extra logs>
```

## Desktop builds

```bash
npm run dist           # Windows installer + Linux AppImage for the current platform
npm run dist:installer # Windows NSIS installer
npm run dist:linux     # Linux AppImage
```

## Linux AppImage install behavior

The Linux release artifact is still a portable AppImage, but on first launch the
packaged app offers to install itself for the current user. Accepting that prompt:

- copies the AppImage to `~/.local/share/Rocket Flight Data/Rocket Flight Data.AppImage`
  (or `$XDG_DATA_HOME/Rocket Flight Data/Rocket Flight Data.AppImage` when
  `XDG_DATA_HOME` is set);
- creates an app launcher at
  `~/.local/share/applications/com.rocket-flight-data.app.desktop`;
- installs the logo at
  `~/.local/share/icons/hicolor/256x256/apps/com.rocket-flight-data.app.png`;
- relaunches from the installed copy.

That gives Linux desktops a searchable app entry with the app icon, and future
AppImage updates run against the stable installed copy instead of the file that
happened to be in `Downloads`.

Each subdirectory of `flight-data/` corresponds to a single launch day on a single rocket. The directory name is the **launch date** (not the offload date) followed by the **rocket name**. Files directly inside an altimeter folder are parsed by its importer, so anything that is not a log for that importer goes in its `raw/` subfolder, which the app ignores.

## SillyGoose log file naming

```
<YYYY-MM-DD> V<n> <Rocket Name> <descriptors...>.txt
```

| Part | Meaning |
| --- | --- |
| `YYYY-MM-DD` | Launch date. Matches the parent directory. |
| `V<n>` | SillyGoose board hardware revision (`V1`, `V2`, ...). |
| `<Rocket Name>` | Rocket name. Matches the parent directory. |
| `<descriptors>` | Space-separated tags describing this particular file. See below. |

### Descriptors

Stack any combination, separated by spaces. Order is not significant but the examples below reflect the convention.

| Descriptor | Use when |
| --- | --- |
| `primary` | This board was the rocket's primary recovery computer. |
| `backup` | This board was the backup recovery computer behind a non-SillyGoose primary. |
| `ridealong` | This board was a passive payload; another (non-SillyGoose) computer handled recovery. |
| `board1` / `board2` / ... | More than one SillyGoose was on the same flight — use to disambiguate. |
| `pre reboot` / `post reboot` | The board rebooted mid-flight; the log is in multiple segments. |
| `doctored` | The file has been altered after offload (e.g. trimmed, reorder, hand-edited). The original raw offload is *not* preserved in the repo, so always flag a modified file with this tag. |

### Examples

```
2025-11-15 V1 Crocket backup.txt
2025-11-15 V1 MBTA ridealong board1.txt
2025-11-15 V1 MBTA ridealong board2.txt
2026-02-22 V1 Haybales primary pre reboot.txt
2026-02-22 V1 Haybales primary post reboot.txt
2026-02-22 V2 RocketWorks ridealong doctored.txt
2026-05-16 V2 Gianni L3 ridealong.txt
```

## SeriousGoose log file naming

Same convention as SillyGoose, with `SeriousGoose` before the hardware revision. A binary offload of the same flight (raw `[id][data]` records, as saved by the SillyGoose Tool) sits next to the text log with a `.bin` extension.

```
2026-10-31 SeriousGoose V1 Airbreaks Rocket ridealong.txt
2026-10-31 SeriousGoose V1 Airbreaks Rocket ridealong.bin
```

## Manual flight window

Some logs record far more than the flight (a ground-station capture that keeps
running after landing, a board left on for an hour). You can mark the flight by
hand in that altimeter's `attributes.csv`:

| Key | Meaning |
| --- | --- |
| `flight_start_time_s` | Launch time. The timeline is shifted so this is t = 0. |
| `flight_end_time_s` | Landing time. The "Flight Window" view ends 20 s after it. |

Both are seconds since the first sample of the log: the log's own time column
minus its first value, read in seconds the way the viewer reads it with
**Auto-detect** on (so a `timestamp_s` column that really holds milliseconds is
scaled). That is the viewer's time axis before it moves launch to t = 0, so a
time read off the plot is plotted time + the raw launch time. Once
`flight_start_time_s` is set, the landing time is simply `flight_start_time_s`
+ the landing time shown on the plot. Either key may be set alone.
Peak altitude, velocity and acceleration are then computed only from samples
inside the window, and the cached peaks refresh when the window changes. The
raw log file is never modified.

## Non-SillyGoose files

Logs from other altimeters (PerfectFlite Stratologger, AltusMetrum EasyMini, etc.) are kept under their original filenames so the source device is obvious. They live alongside the SillyGoose logs in the same flight-day directory.

```
2026-02-22 Ethical Missile/
  2026-02-22 V1 Ethical Missile backup.txt    ← SillyGoose
  EthicalMissile-EasyMini-primary.csv         ← EasyMini, original name
```
