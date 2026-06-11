# New Jersey Farms — Live Map

An interactive map of New Jersey showing all 21 counties and a "needle drop" pin on
**3,559 farms** across the state. Click any pin for the farm's name, type, and location.
Search by name, filter by county, or toggle data sources.

## How to open it

**Double-click `index.html`** — it opens in your browser. (You need an internet
connection: the map background and pin libraries load from the web. The farm data
itself is stored locally in `data/`, so the map fills in instantly.)

If your browser blocks the local data files, run a tiny local server instead:

```bash
cd "Local farms"
python3 -m http.server 8765
```

Then open **http://localhost:8765** in your browser.

## What you're looking at

- **Green pins** — officially preserved farms (NJ State Agriculture Development Committee).
- **Orange pins** — farm shops & markets from OpenStreetMap.
- **Numbered green circles** — clusters; zoom in and they split into individual pins.
- **Dashed lines** — county boundaries (toggle off in the panel if you prefer).

## The honest limitation

There is **no public dataset listing every operating NJ farm with GPS coordinates** —
that data doesn't exist. This map combines the best public sources available:

1. **NJ Preserved Farmland** (official state GIS) — ~3,360 preserved farms.
2. **OpenStreetMap** — named farm shops, markets, and farms.

So this is the *best available coverage of real, named farms* — not a guaranteed
100% census of every farm in the state.

## Refreshing the data

To pull fresh data from all sources and rebuild the map's data files:

```bash
node build/fetch-data.js
```

This rewrites `data/farms.js` and `data/counties.js`. No setup or installs needed
(requires Node 18 or newer). Re-run it anytime the underlying sources update.

## Files

| File | What it is |
|------|------------|
| `index.html` | The map. Open this. |
| `data/farms.js` | The 3,559 farm pins (generated). |
| `data/counties.js` | NJ county boundaries (generated). |
| `build/fetch-data.js` | Script that fetches + builds the data files. |
