# Emissions Model

PJET estimates each flight's emissions with one model, the **EUROCONTROL Fast
Model**, implemented in `server/index.js`. It applies the fuel curves of
EUROCONTROL's Small Emitters Tool (SET 2025) to the airport-to-airport distance
and reports CO₂ from fuel burn. This document is written so that the calculation
can be reimplemented from the description alone, and ends with a fully worked
example for a single flight.

## Inputs and constants

The model works from a flight event row with these fields:

- Takeoff and landing coordinates, stored as integer degrees × 10⁷
  (`takeoff_lat_e7`, `takeoff_lon_e7`, `landing_lat_e7`, `landing_lon_e7`). Divide by
  10⁷ to get decimal degrees. These are the coordinates of the **matched airports**,
  not the raw track endpoints, so distances are airport-to-airport great
  circles. If any coordinate is missing or non-finite, the flight cannot be estimated.
- Aircraft `manufacturer` and `model` text (free-form strings; provenance below).
- The registry ICAO type designator `icao_type`, when known (e.g. `GLF6`).

### Where the metadata comes from

The event rows are assembled at query time by joining three SQLite databases
that [adsbfi-proxy](https://github.com/kylemcdonald/adsbfi-proxy) builds and keeps
current (`server/flight-sql.js` `LEFT JOIN`s them on `icao_id` and airport ids):

- **`events.sqlite`** — individual takeoff and landing movements inferred from the
  public [adsb.fi](https://adsb.fi) heatmap archive. Each movement carries the
  aircraft's 24-bit ICAO (Mode S) transponder address — the hex code broadcast over
  ADS-B, parsed as an integer `icao_id` — plus a timestamp and the matched airport
  id. PJET pairs a takeoff with the directly following landing of the same aircraft
  (within 20 hours) to form a flight; see the README. No aircraft identity beyond
  the ICAO address is stored on a movement.
- **`airports.sqlite`** — airport codes, names, and coordinates imported from the
  [OurAirports](https://ourairports.com/data/) open dataset. This is where the
  `*_lat_e7`/`*_lon_e7` values above come from.
- **`aircraft.sqlite`** — the source of `manufacturer`, `model`, `icao_type` (the
  registry-reported ICAO Doc 8643 type designator, e.g. `GLF6`), and
  `aircraft_type`. adsbfi-proxy's `import-aircraft` merges the FAA aircraft
  registry with several public aircraft databases keyed by the same ICAO address,
  and computes `aircraft_type` (`business_jet`, `commercial_jet`, `turboprop`,
  `piston`, `helicopter`, and so on) from the merged registry fields, ICAO type
  designators and airframe descriptors. Its README lists the sources and the
  classification. Because the FAA registry takes precedence, US-registered
  aircraft usually carry FAA-style strings such as `TEXTRON AVIATION INC` / `700`,
  which is why the model-text patterns below must match
  registry codes (`525C`, `680A`) as well as marketing names (`Citation CJ4`).

If an event's ICAO address has no row in `aircraft.sqlite`, the join leaves
`manufacturer`/`model`/`icao_type` null, and the model cannot produce an estimate
for it.

Aircraft text matching always uses a normalized form: uppercase the string, replace
every run of non-alphanumeric characters with a single space, and trim. So
`"Cessna 525C / CJ4"` normalizes to `"CESSNA 525C CJ4"`.

Great-circle distance is the haversine formula:

```
a  = sin²(Δlat/2) + cos(lat₁)·cos(lat₂)·sin²(Δlon/2)
d  = R · 2·asin(√a)
```

with `R = 6371 km`; kilometers convert to nautical miles at 1 NM = 1.852 km.

Constants:

| Constant | Value | Meaning |
| --- | ---: | --- |
| `EUROCONTROL_GCD_CORRECTION_KM` | 95 | EUROCONTROL's fixed great-circle-distance correction, km |
| `EUROCONTROL_MAX_DISTANCE_NM` | 999,999 | Sentinel used as the last breakpoint of every fuel curve |
| `EUROCONTROL_JET_TURBOPROP_CO2_COEFF` | 3.16 | EU ETS kg CO₂ per kg fuel, applied to SET jet/turboprop rows |

Reported CO₂ and fuel outputs are rounded to 2 decimal places at the end;
intermediate arithmetic is done at full floating-point precision.

## Calculation

This model reimplements EUROCONTROL's Small Emitters Tool (SET, 2025 release —
workbook v5.15, November 2025) fuel curves directly in the Node server (hence "fast" —
no Python round-trip). Each ICAO aircraft type has a piecewise-linear
fuel-vs-distance curve; fuel converts to CO₂ with a per-type coefficient. It reports
**CO₂ from fuel burn only** (tank-to-wake); upstream fuel production is not included.

### Step 1 — Resolve the ICAO aircraft type code

Resolution is **registry-designator-first**. The aircraft registries merged into
`aircraft.sqlite` report each airframe's ICAO Doc 8643 type designator; the import stores it as `icao_type` (normalized to 2–4
uppercase alphanumerics; `ZZZZ`, "type not assigned", becomes null). When a flight's
aircraft has an `icao_type`, that designator is the type code, after two small
correction layers:

- `EUROCONTROL_REGISTRY_TYPE_ALIASES` maps designators without a SET curve to a
  close variant that has one (currently `E45X` → `E145`).
- `EUROCONTROL_DISTRUSTED_REGISTRY_TYPES` lists designators the registries commonly
  misassign; when the model-text pattern (below) disagrees with one, the pattern
  wins. Currently just `G200`: some registries tag Gulfstream G200s with the Giles
  G-200 kit plane's designator.

Only when the aircraft has **no** registry designator does the resolver fall back to
text matching: the normalized `manufacturer + " " + model` text is tested against an
ordered list of regular expressions (`EUROCONTROL_AIRCRAFT_CODE_PATTERNS`); the
**first** matching pattern yields the code. Examples: `CITATION CJ4` or `525C` →
`C25C`; `CITATION LONGITUDE` → `C700`; `GULFSTREAM G650` → `GLF6`. Neither source →
unsupported (`aircraft_not_supported`). Estimates report which source resolved the
code in `eurocontrolCurveBasis` (`registry ICAO type designator` or
`model text pattern`).

Registry designators cover ~97% of observed flights (and ~96% carry a SET curve),
versus ~7% for the pattern list, so the patterns are effectively a curated fallback
for aircraft the registries haven't typed. They are kept 8643-correct: beware
marketing names that differ from designators — the Gulfstream G200/Galaxy is `GALX`
(SET's `G200` row is the Giles G-200, a single-seat piston kit plane), the Citation
S/II (`S550`) shares `C550` with the Citation II while the Citation II/SP (`551`) is
`C551`, the Bravo is `C55B`, the M2 is `C25M`, and within the BD-700 family the
Global 5000/6000/6500 are `GLEX` but the Global 5500 is `GL5T` and the 7000/7500/8000
are `GL7T` (FAA registers the 7500 as model `BD-700-2A12`).

### Step 2 — Look up the fuel curve

When an operator has obtained the SET workbook under the applicable data-use
agreement, curves can be exported to the local, untracked `data/eurocontrol.csv`
path or supplied through `PJET_EUROCONTROL_CURVES`. PJET deliberately does not
redistribute the workbook or its derived curve table. Without the CSV the server
still runs, but reports every flight as unestimated (`emissions_curves_unavailable`).
The CSV is keyed by
`ICAO_TYPE_CODE`, with columns:

| Column | Meaning |
| --- | --- |
| `CO2_COEFF` | kg CO₂ per kg fuel as shipped (3.15 jet/turboprop, 3.10 piston) |
| `CORR_FACTOR` | multiplicative fuel correction (default 1 when blank) |
| `BreakPoint_1`, `BreakPoint_2` | segment boundaries in NM (blank when unused) |
| `Slope_1..3` | segment slopes, kg fuel per NM |
| `Intercept_1..3` | segment intercepts, kg fuel |

The CSV is exported from the official SET workbook's hidden `Data` sheet by
`scripts/export-eurocontrol-set-csv.py`. At load time the server replaces any
`CO2_COEFF ≥ 3.15` with **3.16** — the EU/EEA/Swiss ETS Jet A conversion factor in
force since January 2024 — mirroring the SET v5.15 calculator, which substitutes the
selected jet/turboprop factor and leaves the 3.10 piston factor untouched.

A resolved ICAO code with no CSV row → unsupported (`aircraft_not_in_method_dataset`).

### Step 3 — Corrected distance

```
greatCircleKm       = haversine(takeoff, landing) in km
correctedDistanceKm = greatCircleKm + 95
correctedDistanceNm = correctedDistanceKm / 1.852
```

Missing coordinates → unsupported (`missing_route_coordinates`).

### Step 4 — Interpolate fuel

Build up to four polyline knots, evaluating each segment's own line at its end
boundary:

```
xp = [0,            BP₁,             BP₂ or 999999,      999999]
yp = [I₁,           I₁ + S₁·BP₁,     I₂ + S₂·(BP₂ or 999999),  I₃ + S₃·999999]
```

Truncate both arrays at the first knot whose x or y is missing/non-finite, keeping at
least the first two. Then linearly interpolate `correctedDistanceNm` on the resulting
polyline: find the first knot with `x > distance` and interpolate between it and the
previous knot (distances below BP₁ therefore evaluate to `I₁ + S₁·d`; distances past
the last knot extrapolate along the final segment). Finally:

```
fuelKg       = interpolatedFuelKg × CORR_FACTOR
totalCo2eKg  = fuelKg × CO2_COEFF     # 3.16 jet/turboprop, 3.10 piston
```

### Worked example

Flight: a Cessna Citation CJ4 with no registry designator (`manufacturer =
"CESSNA"`, `model = "525C"`) from Teterboro, NJ (40.8501, −74.0608) to West Palm
Beach, FL (26.6832, −80.0956).

1. ICAO code: `525C` matches the pattern for **C25C**.
2. Curve row for C25C: `CO2_COEFF = 3.15` (replaced with 3.16 at load),
   `CORR_FACTOR = 1`, breakpoints `[215, 999999]`, slopes
   `[2.084906471, 1.102501925]`, intercepts `[88.17755327, 299.3945306]` (third
   segment unused). Since SET 2025 the CJ4 has its own operator-sample curve instead
   of the corrected Citation II proxy it used in SET 2022.
3. Distance: `greatCircleKm = 1670.00`; corrected `= 1765.00 km = 953.02 NM`.
4. Knots: `(0, 88.18)`, `(215, 88.17755327 + 2.084906471×215 = 536.43)`,
   `(999999, 299.3945306 + 1.102501925×999999 = 1,102,800.22)`. 953.02 NM falls in
   the second segment:
   `raw = 536.43 + 1.102501925 × (953.02 − 215) = 1350.11 kg`.
5. Correction: `fuelKg = 1350.11 × 1 = 1350.11 kg`.
6. CO₂: `1350.11 × 3.16 =` **4266.33 kg CO₂** (≈ 4.27 t).
