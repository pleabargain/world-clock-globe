# World clock globe

**Live demo: https://pleabargain.github.io/world-clock-globe/**

A world clock on a spinning globe, written in [Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly.

Type a city, region, country or coordinates, and the globe flies there and shows the local time. You can also drag the globe and read the time under the crosshair anywhere on Earth, including the open sea. The globe is lit by the real sun, with day, twilight and night shading, 15° time meridians, and city lights on the night side.

All of the logic is in Blood. JavaScript only loads files, handles input and updates the page. Blood does:

- **Time zones:** it reads real IANA TZif files with Blood's `time` package. That covers daylight saving, Morocco's Ramadan hour and other explicit transitions.
- **Search:** it searches 34,318 GeoNames cities. "japan" returns Tokyo, and qualifiers work: `portland, oregon`, `paris, tx`.
- **Sun:** it computes where the sun is overhead, the sun's elevation, sunrise, sunset and day length.
- **Nearest place:** for any point, it finds the nearest city, or uses nautical time (UTC ± whole hours by longitude) out at sea.
- **Drawing:** it projects the globe and draws it pixel by pixel into an RGBA buffer.

The WebAssembly module is **138 KB and imports nothing**.

## Run it

Open the [live demo](https://pleabargain.github.io/world-clock-globe/), or run it locally:

```sh
cd docs
python -m http.server 8000
# open http://localhost:8000
```

`docs/` already contains the built `globe.wasm`, `world.bin` (cities, regions, countries and TZif files; the page loads the same bytes from `world.json`, base64 in JSON, because some hosts only serve text data files to a page) and `land.png` (the land mask).

## Build it

You need **Blood 0.0.25**, Clang 16+ and `wasm-ld` (LLVM), and Python 3 with Pillow to rebuild the data.

```sh
blood test                                    # 10 tests, run natively
blood build globe --target wasm32-unknown-unknown --emit cdylib -o docs/globe.wasm
node tools/smoke.mjs                          # call every export from Node and time a render

# Rebuild the data (download the sources listed in tools/build_data.py first)
python tools/build_data.py DATA_DIR docs
```

| File | What it does |
|---|---|
| `db.blood` | Reads the binary `world.bin` table directly: no parsing step, nothing kept between calls |
| `search.blood` | Name search with ranking, country to capital, `City, Region` qualifiers, nearest city |
| `sun.blood` | Subsolar point, sun elevation, sunrise and sunset, great-circle distance |
| `clock.blood` | Local time for an IANA zone (through `time.TimeZone`) or a nautical zone |
| `render.blood` | Orthographic globe rasterizer with sunlight, twilight, meridians and city lights |
| `exports.blood` | The `@export("gl_*")` functions that JavaScript calls |
| `globe_tests.blood` | Tests, including Berlin summer time, Casablanca in Ramadan and Berlin's June sunrise |
| `docs/` | The page (`index.html`, `app.js`) and the built assets; GitHub Pages serves this folder from `main` |
| `tools/` | `build_data.py` (data builder) and `smoke.mjs` (Node test harness) |

## Problems we hit, and the fixes

Getting from a fresh Windows machine to a live site hit a few problems that the docs don't cover. Each one below has the error and what fixed it.

### Building on Windows

- **Blood installs, but only the VM engine works.** `blood test` and `blood run` fail with `could not start clang.exe`. Install LLVM with `winget install LLVM.LLVM`, which also provides `lld-link.exe` and `wasm-ld.exe`. Blood finds it in `C:\Program Files\LLVM` even though it isn't on `PATH`. Until then, `blood test --engine vm` runs tests without Clang.
- **Linking fails with `could not open 'msvcrt.lib'` / `'vcruntime.lib'` / `'legacy_stdio_definitions.lib'`.** The libraries were already installed, in Visual Studio 2019 Build Tools, but Blood didn't look there. One fix is to run from the *x64 Native Tools Command Prompt*. The lasting fix is a user-level `LIB` variable (adjust the version folders to match your install):

  ```powershell
  [Environment]::SetEnvironmentVariable('LIB', 'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Tools\MSVC\14.29.30133\lib\x64;C:\Program Files (x86)\Windows Kits\10\lib\10.0.19041.0\ucrt\x64;C:\Program Files (x86)\Windows Kits\10\lib\10.0.19041.0\um\x64', 'User')
  ```

  Open a **new** terminal afterwards. Terminals, editors and agent shells that were already open keep the old environment and still fail until they're restarted.
- **`blood pkg add time` asks for `--caps Fs`.** The package declares file access for loading zones from disk. This app never calls those functions, and WebAssembly has no file system, so granting it is harmless. Blood changes nothing until you approve.
- **`blood pkg search` doesn't exist** in 0.0.25, even though the agent skill mentions it. Browse `pkg/` in the Blood repository instead.

### Rebuilding the data

- **`python -I tools/build_data.py` fails with `No module named 'PIL'`.** Isolated mode (`-I`) hides user-installed packages such as Pillow. Run the script without `-I`.

### Hosting the page

- **The Claude-hosted copy showed `The globe could not load: world.bin: 403`.** That host serves `.bin` files only as downloads, so the page's own `fetch()` was refused. The page now loads `world.json` instead. It's the same bytes as base64 chunks in a JSON array, which `build_data.py` writes next to `world.bin`, and every host serves JSON to the page. `world.bin` stays in `docs/` because the Blood tests and `tools/smoke.mjs` read it.
- **Pushing a GitHub Actions deploy workflow was refused** with `refusing to allow an OAuth App to create or update workflow ... without workflow scope`. The `gh` login didn't have the `workflow` scope. Instead of widening the token, the site is served by Pages' *deploy from a branch* mode: `main`, folder `/docs`. That's why the page lives in `docs/` rather than `web/`. (To use Actions instead, run `gh auth refresh -s workflow` first.)
- **Pages showed no build after switching the source to `/docs`.** Branch builds only run on a push, and the switch came after the last push. Push again, or request a build with `gh api -X POST repos/OWNER/REPO/pages/builds`.
- **Jekyll is off.** `docs/.nojekyll` makes Pages serve the files as they are.

## Blood: version used, and what it's like

Built with **Blood 0.0.25** (`#02fef4fd`, store vintage `#e480e909`), installed from the official Windows release on Windows 11. Blood is **early pre-alpha**: there's no backward compatibility before 1.0, and its own docs say the cryptography and TLS libraries are unaudited.

### Where it does well

- **Fast, incremental checking and testing.** `blood check` and `blood test` reuse earlier results. After a small edit, `blood test` re-ran only the 6 of 10 tests the change could affect and reported the rest as cached.
- **Error messages that say what to do.** Every error I hit named the fix:
  - `std.u64.min is not bound; did you mean std.num.min`
  - An untyped literal said to annotate the binding.
  - A helper that provided the whole machine (`std.sys.Host`) was refused, with a message to declare `needs { std.sys.Fs }` and provide the host from the test instead.
- **Explicit capabilities.** Functions list the services they use, and packages declare the host access they need. Adding `time` printed the exact file-system (`Fs`) grant it wanted and changed nothing until I approved it.
- **Small, self-contained WebAssembly.** `--emit cdylib` produced a 138 KB module with no imports, plus `blood_alloc` and `blood_free` for passing buffers.
- **A good standard library and package set.** `time` is a pure-Blood TZif reader with a POSIX TZ evaluator that works the same on native, the VM and WebAssembly. `std` has software trig, `std.time` calendar maths and `std.bytes`.
- **It's quick to learn.** The agent skill's "write this, not that" table is accurate. The whole package passed `blood check` after one small fix, and the tests passed after two.

### What it lacks, or where it hurt

- **Windows is experimental.** Linking failed (`msvcrt.lib not found`) until I set `LIB` to the Visual Studio 2019 Build Tools and Windows SDK library folders by hand; Blood didn't find them by itself (see [the fix above](#building-on-windows)). `blood update` and toolchain downloads don't work on Windows yet.
- **No JavaScript bindings.** Every call is manual pointer and length marshalling: `blood_alloc`, copy bytes in, call, read bytes out. Strings come back as UTF-8 in a caller-supplied buffer.
- **No state between WebAssembly calls.** Exports can't use mutable globals. State has to be passed in each call or kept in `std.hot` boxes behind a handle. This project passes the 1.8 MB table to every call instead (which is cheap, since it's only a pointer).
- **The documentation and the CLI disagree in places.** The skill tells you to use `blood pkg search`, but 0.0.25 has no `search` subcommand.
- **Floating-point speed.** Trig is implemented in software, so drawing an 800×800 globe with `asin` and `atan2` per pixel takes about 70 ms in Node. The page draws at about half resolution while you drag.
- **Some useful parts are private.** `time`'s POSIX TZ parser is private; only TZif bytes go through the public API.
- **A few missing basics:** no `**` operator, no `std.u64.min` (it's `std.num.min`), and no ready-made bindings to browser APIs outside `ui.web`.
- **It changes quickly.** Expect breaking changes from one release to the next. Pin `toolchain` if you depend on it.

## Data and licences

- Cities, regions and countries: [GeoNames](https://www.geonames.org/) `cities15000`, licensed **CC BY 4.0**.
- Time zones: IANA tz database **2026f**, from the `tzdata` 2026.6 Python package (public domain).
- Land and lakes: [Natural Earth](https://www.naturalearthdata.com/) 1:50m (public domain).

Places between cities take the nearest city's time zone, which can be wrong close to a border. Open sea uses nautical time.

## Licence

The code is [MIT](LICENSE). The data in `docs/world.bin` and `docs/world.json` keeps its own licences, listed above: GeoNames data is CC BY 4.0 and needs credit when you reuse it.
