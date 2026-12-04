# Heat Pump SCOP Card

A Home Assistant Lovelace card that plots each day's heat pump efficiency (SCOP) against the mean outside temperature, with a smoothed trend line for each period. Use it to compare performance across seasons, setpoints or hardware changes.

Every day counts, including short heating runs, cycling and defrosts, so the trend line and the period SCOP show what the heat pump really achieved rather than a best case.

![Heat Pump SCOP Card](https://raw.githubusercontent.com/matban666/heat-pump-scop-card/main/screenshots/heat-pump-scop-card.png)

## What it needs

The card reads one value per day from Home Assistant's long-term statistics:

| Daily value | Unit | Statistic ID |
|---|---|---|
| Mean inside temperature | °C | `heat_pump_monitor:daily_mean_inside_temp_<entry_id>` |
| Mean outside temperature | °C | `heat_pump_monitor:daily_mean_outside_temp_<entry_id>` |
| Space heating (CH) electricity in | kWh | `heat_pump_monitor:daily_ch_energy_in_<entry_id>` |
| Space heating (CH) heat out | kWh | `heat_pump_monitor:daily_ch_energy_out_<entry_id>` |
| Hot water (DHW) electricity in | kWh | `heat_pump_monitor:daily_dhw_energy_in_<entry_id>` |
| Hot water (DHW) heat out | kWh | `heat_pump_monitor:daily_dhw_energy_out_<entry_id>` |

SCOP is worked out from the energy totals (heat out ÷ electricity in). Long-term statistics are never purged by the recorder, so the card can show years of history.

### Heat Pump Monitor

These daily values come from the **[Heat Pump Monitor](https://github.com/matban666/heat-pump-monitor)** integration, which needs to be installed first. You give it:

- inside and outside temperature sensors
- instantaneous electrical input power and heat output power sensors (W or kW)
- a sensor showing whether the heat pump is heating the house (CH) or the hot water (DHW), so it can split the energy between them

Each night it works out the previous day's averages and totals and stores them as the statistics above. The card finds the integration automatically.

Heat Pump Monitor can also backfill past days when you set it up. By default it uses the recorder's history, which only goes back as far as your recorder keeps (10 days unless you've changed it). If you also log your sensors to InfluxDB, it can backfill from there instead, so the card has a full history from the start.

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
| `max_outside_temp` | none | Crop the chart at this outside temperature (°C). Warmer days aren't plotted but still count in the trend line and the SCOP tiles, so the trend near the edge isn't distorted. The subtitle says how many days are hidden |
| `width` / `height` | `700` / `400` | Chart aspect ratio. The chart fills the card's width and keeps this ratio (minimum height 260px); text stays a fixed size |
| `color_periods` | none | Periods with their own colour gradient and trend line. Each has `name`, `endDate` (`YYYY-MM-DD` or `now`), optional `setpoint`, `startColor`, `endColor` |
| `entry_id` | auto | Heat Pump Monitor config entry to read, if you have more than one |

Days are also dropped when the inside temperature isn't above the outside temperature.

The card's **From** / **To** date pickers change the plotted window on the fly; they reset to the configured dates when the page reloads.

## How the numbers are calculated

- **Daily SCOP**: the day's heat out ÷ electricity in (CH and DHW added together in the Combined view).
- **Period SCOP** (stats panel): total heat out ÷ total electricity in across all plotted days in the period, i.e. a true seasonal SCOP, not a mean of daily values.
- **Trend line**: LOESS (local linear, tricube-weighted) fit of daily SCOP against mean outside temperature, per period (and per CH/DHW series in the Both view, DHW dashed), in every view, optionally weighted by energy in (`trend_weighting`). No days are excluded, so the line includes cycling and defrost losses: SCOP typically rises with outside temperature, then falls on mild days when low load makes the heat pump cycle. A global quadratic can't follow both, and pulls the cold end far below the data.
