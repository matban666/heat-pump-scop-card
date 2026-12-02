# Heat Pump SCOP Card

A Home Assistant Lovelace card that plots daily heat pump SCOP against mean outside temperature, with a quadratic trend line per period. Use it to compare performance across seasons, setpoints or hardware changes.

Data comes from Home Assistant's long-term statistics, so it needs no InfluxDB and keeps its full history after the recorder purges raw states.

![Heat Pump SCOP Card](https://raw.githubusercontent.com/matban666/heat-pump-scop-card/main/screenshots/heat-pump-scop-card.png)

## Requirements

The **Heat Pump Monitor** integration (`heat_pump_monitor`) must be installed and configured. Each night it calculates the daily values this card reads:

- mean inside and outside temperature
- CH and DHW energy in/out
- CH and DHW SCOP

The card finds the integration's config entry automatically.

## Installation

### HACS (custom repository)

1. HACS → ⋮ → **Custom repositories**
2. Repository: `https://github.com/matban666/heat-pump-scop-card`, type **Dashboard**
3. Install **Heat Pump SCOP Card**, then reload the browser

### Manual

1. Copy `dist/heat-pump-scop.js` to `/config/www/`
2. Add a resource: `/local/heat-pump-scop.js`, type **JavaScript Module**
3. Hard-refresh the browser

## Configuration

```yaml
type: custom:heat-pump-scop-card
title: SCOP
scop_type: ch
setpoint: 22
cop_threshold_lower: 1
cop_threshold_upper: 6
energy_in_threshold: 0.1
color_periods:
  - name: 9kW
    endDate: "2025-11-18"
    setpoint: 21
    startColor: "#7ca4d9"
    endColor: "#2468bf"
  - name: 8kW
    endDate: now
    setpoint: 22
    startColor: "#f78d8d"
    endColor: "#ee1a1a"
```

| Option | Default | Description |
|---|---|---|
| `title` | `Heat Pump SCOP Performance` | Card title |
| `start_date` | earliest data | First day plotted (`YYYY-MM-DD`) |
| `end_date` | today | Last day plotted (`YYYY-MM-DD`). Leave unset so the card keeps rolling forward |
| `scop_type` | `ch` | `ch`, `dhw`, `combined` (CH + DHW energy) or `both` (CH and DHW as separate points) |
| `setpoint` | `21` | Indoor setpoint shown in stats when a period doesn't set its own |
| `cop_threshold_lower` | `1` | Drop days with SCOP at or below this |
| `cop_threshold_upper` | `6` | Drop days with SCOP above this |
| `energy_in_threshold` | `0.1` | Drop days with energy in (kWh) at or below this |
| `trend_weighting` | `none` | `none`: each day counts equally in the trend fit. `energy`: weight each day by its energy in, so high-use days shape the curve more |
| `trend_smoothing` | `0.4` | LOESS span: fraction of the period's days used for each local fit (0.1–1). Higher is smoother |
| `width` / `height` | `700` / `400` | Chart aspect ratio. The chart fills the card's width and keeps this ratio (minimum height 260px); text stays a fixed size |
| `color_periods` | none | Periods with their own colour gradient and trend line. Each has `name`, `endDate` (`YYYY-MM-DD` or `now`), optional `setpoint`, `startColor`, `endColor` |
| `entry_id` | auto | Heat Pump Monitor config entry to read, if you have more than one |

Days are also dropped when the inside temperature isn't above the outside temperature.

The card's **From** / **To** date pickers change the plotted window on the fly; they reset to the configured dates when the page reloads.

## How the numbers are calculated

- **Daily SCOP** (from the integration): total heat out ÷ total electricity in for the day.
- **Period SCOP** (stats panel): total heat out ÷ total electricity in across all plotted days in the period, i.e. a true seasonal SCOP, not a mean of daily values.
- **Trend line**: LOESS (local linear, tricube-weighted) fit of daily SCOP against mean outside temperature, per period (and per CH/DHW series in the Both view, DHW dashed), in every view, optionally weighted by energy in (`trend_weighting`). No days are excluded, so the line includes cycling and defrost losses: SCOP typically rises with outside temperature, then falls on mild days when low load makes the heat pump cycle. A global quadratic can't follow both, and pulls the cold end far below the data.
