class HeatPumpSCOPCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._data = null;
    this._loading = true;
  }
  connectedCallback() {
    this.style.display = 'block'; // custom elements are inline by default, which can measure as zero width
    // Draw at the card's real pixel width (like the timeline card) so text stays a fixed size
    // on phone and desktop, instead of stretching a fixed-size drawing to fit.
    if (!this._resizeObserver && window.ResizeObserver) {
      this._resizeObserver = new ResizeObserver(() => {
        const w = Math.round(this.getBoundingClientRect().width);
        if (!w || w === this._renderedWidth || this._loading || !this._data || !this._data.length) return;
        cancelAnimationFrame(this._resizeFrame);
        this._resizeFrame = requestAnimationFrame(() => this.render());
      });
    }
    this._resizeObserver?.observe(this);
  }

  disconnectedCallback() {
    this._resizeObserver?.disconnect();
    cancelAnimationFrame(this._resizeFrame);
  }


  setConfig(config) {
    this._from = this._to = null; // a new config resets any From/To picked on the card
    this.config = {
      ...config,
      // YYYY-MM-DD, inclusive. Blank start = earliest data; blank end = today (keeps the card rolling)
      start_date: config.start_date || '',
      end_date: config.end_date || '',
      setpoint: config.setpoint || 21.0,
      title: config.title || 'Heat Pump SCOP Performance',
      width: config.width || 700,
      height: config.height || 400,
      scop_type: config.scop_type || 'ch',
      cop_threshold_lower: config.cop_threshold_lower ?? 1.0,
      cop_threshold_upper: config.cop_threshold_upper ?? 6.0,
      energy_in_threshold: config.energy_in_threshold ?? 0.1,
      trend_weighting: config.trend_weighting || 'none',
      trend_smoothing: Math.max(0.1, Math.min(1, config.trend_smoothing ?? 0.4)),
      // View only: days warmer than this aren't plotted, but still count in the trend and SCOP
      max_outside_temp: Number.isFinite(parseFloat(config.max_outside_temp)) ? parseFloat(config.max_outside_temp) : null,
      color_periods: config.color_periods || null,
    };
  }

  set hass(hass) {
    const firstHass = !this._hass;
    this._hass = hass;
    if (this.config && firstHass) {
      this.fetchData();
    }
  }

  async fetchData() {
    const requestId = (this._requestId = (this._requestId || 0) + 1);
    this._loading = true;
    this._error = null;
    this.render();

    try {
      const entryId = await this._getEntryId();
      const sid = (type) => `heat_pump_monitor:${type}_${entryId}`;

      const types = ['daily_mean_inside_temp', 'daily_mean_outside_temp'];
      const scopType = this.config.scop_type;
      const parts = scopType === 'ch' || scopType === 'dhw' ? [scopType] : ['ch', 'dhw'];
      parts.forEach((p) => types.push(`daily_${p}_energy_in`, `daily_${p}_energy_out`, `daily_${p}_scop`));

      // Whole history: one row per day per series is small, and From/To then filter without refetching
      const end = new Date();
      const start = new Date('2000-01-01T00:00:00');
      const stats = await this._hass.callWS({
        type: 'recorder/statistics_during_period',
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        statistic_ids: types.map(sid),
        period: 'day',
        types: ['mean'],
      });

      // Index each series by local calendar date
      const byDate = {};
      types.forEach((t) => {
        (stats[sid(t)] || []).forEach((row) => {
          if (row.mean === null || row.mean === undefined) return;
          const date = this._localDate(row.start);
          (byDate[date] = byDate[date] || {})[t] = row.mean;
        });
      });

      const data = [];
      const passes = (p) =>
        p.temp_delta > 0 &&
        p.scop > this.config.cop_threshold_lower &&
        p.scop <= this.config.cop_threshold_upper &&
        p.energy_in > this.config.energy_in_threshold;

      Object.keys(byDate).sort().forEach((date) => {
        const d = byDate[date];
        const inside = d.daily_mean_inside_temp;
        const outside = d.daily_mean_outside_temp;
        if (inside === undefined || outside === undefined) return;
        const base = { date, inside_temp: inside, outside_temp: outside, temp_delta: inside - outside };

        if (scopType === 'combined') {
          const energyIn = (d.daily_ch_energy_in || 0) + (d.daily_dhw_energy_in || 0);
          const energyOut = (d.daily_ch_energy_out || 0) + (d.daily_dhw_energy_out || 0);
          const p = {
            ...base,
            scop: energyIn > 0 ? energyOut / energyIn : 0,
            energy_in: energyIn,
            energy_out: energyOut,
            type: 'combined',
          };
          if (passes(p)) data.push(p);
          return;
        }

        parts.forEach((part) => {
          const scop = d[`daily_${part}_scop`];
          if (scop === undefined) return;
          const p = {
            ...base,
            scop,
            energy_in: d[`daily_${part}_energy_in`] || 0,
            energy_out: d[`daily_${part}_energy_out`] || 0,
            type: part,
          };
          if (passes(p)) data.push(p);
        });
      });

      if (requestId !== this._requestId) return; // superseded by a newer fetch
      this._allData = data;
      this._loading = false;
      this.render();
    } catch (error) {
      if (requestId !== this._requestId) return;
      console.error('heat-pump-scop-card: failed to fetch statistics:', error);
      this._loading = false;
      this._error = error.message || String(error);
      this.render();
    }
  }

  async _getEntryId() {
    if (this.config.entry_id) return this.config.entry_id;
    if (this._entryId) return this._entryId;
    const entries = await this._hass.callWS({ type: 'config_entries/get', domain: 'heat_pump_monitor' });
    if (!entries || entries.length === 0) {
      throw new Error('Heat Pump Monitor integration is not set up');
    }
    const entry = entries.find((e) => e.state === 'loaded') || entries[0];
    this._entryId = entry.entry_id;
    return this._entryId;
  }

  _localDate(start) {
    const d = new Date(typeof start === 'number' ? start : Date.parse(start));
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  render() {
    if (this._loading) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          <div style="padding: 16px; text-align: center;">
            <div style="margin-bottom: 8px;">Loading statistics...</div>
            <div style="font-size: 12px; color: var(--secondary-text-color);">
              Querying Home Assistant long-term statistics
            </div>
          </div>
        </ha-card>
      `;
      return;
    }

    if (this._error) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          ${this.renderControls()}
          <div style="padding: 16px; color: var(--error-color);">
            <strong>Error:</strong> ${this._error}
          </div>
        </ha-card>
      `;
      this.setupControlListeners();
      return;
    }

    const { from, to } = this._window();
    this._data = (this._allData || []).filter((d) => d.date >= from && d.date <= to);

    if (this._data.length === 0) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          ${this.renderControls()}
          <div style="padding: 16px;">
            No days with data between ${this._fmtDate(from)} and ${this._fmtDate(to)}.
          </div>
        </ha-card>
      `;
      this.setupControlListeners();
      return;
    }

    this.renderChart(this._data);
  }

  _today() {
    return this._localDate(Date.now());
  }

  // Effective inclusive window: card overrides (this._from/_to) win over config; blanks fall back to data bounds / today
  _window() {
    const earliest = this._allData && this._allData.length ? this._allData[0].date : this._today();
    const from = this._from || this.config.start_date || earliest;
    const to = this._to || this.config.end_date || this._today();
    return { from, to, earliest };
  }

  _fmtDate(iso) {
    return new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  renderControls() {
    return `
      <div style="padding: 12px 16px; background: var(--secondary-background-color); border-bottom: 1px solid var(--divider-color);">
        <div style="display: flex; gap: 24px; align-items: center; flex-wrap: wrap;">
          <div style="display: flex; gap: 12px; flex-wrap: wrap; flex: 1;">
            ${['from', 'to'].map((k) => `
            <label style="display: flex; flex-direction: column; font-size: 12px; color: var(--secondary-text-color); gap: 4px;">
              ${k === 'from' ? 'From' : 'To'}
              <input type="date" class="date-input" data-field="${k}"
                     value="${this._window()[k]}" min="${this._window().earliest}" max="${this._today()}"
                     style="padding: 6px 8px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); color-scheme: light dark; font: inherit;" />
            </label>`).join('')}
          </div>
          <div style="min-width: 150px;">
            <label style="display: block; font-size: 12px; color: var(--secondary-text-color); margin-bottom: 4px;">
              SCOP Type
            </label>
            <select class="scop-type-select" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color);">
              <option value="ch" ${this.config.scop_type === 'ch' ? 'selected' : ''}>CH Only</option>
              <option value="combined" ${this.config.scop_type === 'combined' ? 'selected' : ''}>Combined</option>
              <option value="dhw" ${this.config.scop_type === 'dhw' ? 'selected' : ''}>DHW Only</option>
              <option value="both" ${this.config.scop_type === 'both' ? 'selected' : ''}>Both</option>
            </select>
          </div>
        </div>
      </div>
    `;
  }

  setupControlListeners() {
    this.shadowRoot.querySelectorAll('.date-input').forEach((input) => {
      input.addEventListener('change', (e) => {
        // Clearing a field reverts to the configured/default bound
        const v = e.target.value;
        if (e.target.dataset.field === 'from') this._from = v || null; else this._to = v || null;
        const { from, to } = this._window();
        if (from > to) { // keep the window valid: move the other bound to meet the edited one
          if (e.target.dataset.field === 'from') this._to = from; else this._from = to;
        }
        this.render(); // data is already loaded; just re-filter
      });
    });

    const scopTypeSelect = this.shadowRoot.querySelector('.scop-type-select');
    if (scopTypeSelect) {
      scopTypeSelect.addEventListener('change', (e) => {
        this.config.scop_type = e.target.value;
        this.fetchData();
      });
    }
  }

  renderChart(data) {
    const title = this.config.title;
    const cardWidth = Math.round(this.getBoundingClientRect().width);
    this._renderedWidth = cardWidth;
    // Chart spans the card minus the wrapper's 16px padding each side; fall back to config before layout
    const width = cardWidth > 0 ? cardWidth - 32 : this.config.width;
    const height = Math.max(260, Math.round(width * this.config.height / this.config.width));
    // Top padding only needs room for the top tick label, plus a legend row in 'both' mode
    const hasLegend = this.config.scop_type === 'both';
    const padding = { top: hasLegend ? 30 : 12, right: 40, bottom: 60, left: 60 };

    const chartWidth = width - padding.left - padding.right;
    const chartHeight = height - padding.top - padding.bottom;

    // max_outside_temp only crops the view: hidden days still feed the trend and the SCOP tiles,
    // so the trend near the cut-off isn't distorted and SCOP stays a whole-period figure.
    const maxOut = this.config.max_outside_temp;
    let visible = maxOut === null ? data : data.filter(d => d.outside_temp <= maxOut);
    if (visible.length === 0) visible = data; // cap below every day: ignore it rather than draw nothing
    const hiddenDays = new Set(data.map(d => d.date)).size - new Set(visible.map(d => d.date)).size;

    // Calculate data ranges from what is shown
    const outsideTemps = visible.map(d => d.outside_temp);
    const scops = visible.map(d => d.scop);

    const minTemp = Math.floor(Math.min(...outsideTemps));
    const dataMaxTemp = Math.ceil(Math.max(...data.map(d => d.outside_temp)));
    // With a cap, the axis ends at it (or at the warmest day if that's cooler)
    const maxTemp = maxOut !== null && visible !== data && maxOut > minTemp
      ? Math.min(dataMaxTemp, maxOut)
      : Math.ceil(Math.max(...outsideTemps));

    const minScop = Math.floor(Math.min(...scops) * 0.95);
    const maxScop = Math.ceil(Math.max(...scops) * 1.05);

    // Dynamic sizing for responsiveness
    // Fixed pixel sizes: the SVG is drawn at real size, so these are what you see on any screen
    const baseSvgFontSize = 12;
    const axisLabelFontSize = 13;
    const baseCircleRadius = 4;
    // Daily points shrink on narrow plots so phone-width charts aren't a solid mass: 4px wide, 2px on a phone
    const pointRadius = Math.max(2, Math.min(baseCircleRadius, chartWidth / 130));
    const baseStrokeWidth = 1.5;
    const gridLineStrokeWidth = 0.75;

    // --- New Color Logic ---
    const dates = data.map(d => new Date(d.date).getTime());
    const minDate = Math.min(...dates);
    const maxDate = Math.max(...dates);
    const dateRange = maxDate - minDate || 1;

    const colorToRgb = (color) => {
      const div = document.createElement('div');
      div.style.color = color;
      document.body.appendChild(div);
      const computedColor = window.getComputedStyle(div).color;
      document.body.removeChild(div);
      const [r, g, b] = computedColor.match(/\d+/g).map(Number);
      return { r, g, b };
    }

    const getGradientColor = (startColor, endColor, ratio) => {
      const s = colorToRgb(startColor);
      const e = colorToRgb(endColor);
      const r = Math.round(s.r + (e.r - s.r) * ratio);
      const g = Math.round(s.g + (e.g - s.g) * ratio);
      const b = Math.round(s.b + (e.b - s.b) * ratio);
      return `rgb(${r}, ${g}, ${b})`;
    }

    let periods;
    if (this.config.color_periods && this.config.color_periods.length > 0) {
      periods = this.config.color_periods.map(p => ({
        endDate: p.endDate === 'now' ? new Date(maxDate) : new Date(p.endDate),
        startColor: p.startColor,
        endColor: p.endColor,
        name: p.name || '',
        setpoint: p.setpoint,
      })).sort((a, b) => a.endDate - b.endDate);
    }

    const getAppearanceForPoint = (dateStr) => {
      const timestamp = new Date(dateStr).getTime();

      if (!periods) {
        // Fallback to original behavior
        const ratio = (timestamp - minDate) / dateRange;
        const hue = 120 * (1 - ratio);
        return { color: `hsl(${hue}, 70%, 50%)`, name: '' };
      }

      // Find the correct period for the current data point
      let period = periods.find(p => timestamp <= p.endDate.getTime());
      if (!period) {
        // If not in any period, use the last one (for points after the last defined endDate, if it's not 'now')
        period = periods[periods.length - 1];
      }

      const periodIndex = periods.indexOf(period);
      const periodStartDate = periodIndex === 0 ? minDate : periods[periodIndex - 1].endDate.getTime();
      const periodEndDate = period.endDate.getTime();
      
      const periodDuration = periodEndDate - periodStartDate;
      const timeInPeriod = timestamp - periodStartDate;
      const ratio = periodDuration > 0 ? Math.max(0, Math.min(1, timeInPeriod / periodDuration)) : 1;

      return {
        color: getGradientColor(period.startColor, period.endColor, ratio),
        name: period.name,
        setpoint: period.setpoint,
      };
    };
    // --- End of New Color Logic ---

    // LOESS: local linear least squares with tricube weights over the nearest `span` fraction of points.
    // Follows the data's real shape (rising with temperature, then falling where low load causes cycling)
    // instead of forcing one global curve through both regimes.
    const loess = (pts, span) => {
        const n = pts.length;
        const k = Math.min(n, Math.max(3, Math.ceil(span * n)));
        return (x0) => {
            const dists = pts.map(p => Math.abs(p.x - x0));
            const h = [...dists].sort((a, b) => a - b)[k - 1] * 1.0001 || 1e-9;
            let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
            pts.forEach((p, i) => {
                const u = dists[i] / h;
                if (u >= 1) return;
                const w = Math.pow(1 - u * u * u, 3) * (p.w ?? 1);
                const dx = p.x - x0;
                sw += w; sx += w * dx; sy += w * p.y; sxx += w * dx * dx; sxy += w * dx * p.y;
            });
            if (sw <= 0) return NaN;
            const det = sw * sxx - sx * sx;
            // Local intercept at x0; fall back to the local weighted mean if all neighbours share one x
            return Math.abs(det) > 1e-12 ? (sy * sxx - sx * sxy) / det : sy / sw;
        };
    };

    data.forEach(point => {
        const appearance = getAppearanceForPoint(point.date);
        point.color = appearance.color;
        point.periodName = appearance.name;
        point.periodSetpoint = appearance.setpoint;
    });

    const pointsByPeriod = data.reduce((acc, point) => {
        const key = point.periodName || 'Default';
        if (!acc[key]) {
            acc[key] = [];
        }
        acc[key].push(point);
        return acc;
    }, {});

    // One trend per period, and per CH/DHW series in 'both' mode (pooling them would fit neither)
    const trendGroups = [];
    Object.keys(pointsByPeriod).forEach(periodName => {
        const pts = pointsByPeriod[periodName];
        if (this.config.scop_type === 'both') {
            ['ch', 'dhw'].forEach(type => trendGroups.push({ periodName, type, periodPoints: pts.filter(p => p.type === type) }));
        } else {
            trendGroups.push({ periodName, type: null, periodPoints: pts });
        }
    });

    const trendLines = trendGroups.map(({ periodName, type, periodPoints }) => {
        if (periodPoints.length < 3) return null;

        const lastPoint = periodPoints.reduce((latest, current) => {
            return new Date(current.date) > new Date(latest.date) ? current : latest;
        });
        const trendLineColor = lastPoint.color;
        
        const weightByEnergy = this.config.trend_weighting === 'energy';
        const regressionData = periodPoints.map(p => ({ x: p.outside_temp, y: p.scop, w: weightByEnergy ? p.energy_in : 1 }));
        const trend = loess(regressionData, this.config.trend_smoothing);

        return { name: periodName, type, periodPoints, trend, color: trendLineColor };
    }).filter(t => t);


    // Create scales
    const scaleX = (value) => padding.left + ((value - minTemp) / (maxTemp - minTemp)) * chartWidth;
    const scaleY = (value) => height - padding.bottom - ((value - minScop) / (maxScop - minScop)) * chartHeight;

    // Generate axis ticks
    const xTicks = this.generateTicks(minTemp, maxTemp, Math.max(4, Math.min(8, Math.floor(chartWidth / 70) + 1)));
    const yTicks = this.generateTicks(minScop, maxScop, Math.max(4, Math.min(8, Math.floor(chartHeight / 40) + 1)));

    // Generate grid lines
    const gridLines = xTicks.map(tick => `
      <line x1="${scaleX(tick)}" y1="${padding.top}"
            x2="${scaleX(tick)}" y2="${height - padding.bottom}"
            stroke="#c0c0c0" stroke-width="${gridLineStrokeWidth}" />
    `).join('') + yTicks.map(tick => `
      <line x1="${padding.left}" y1="${scaleY(tick)}"
            x2="${width - padding.right}" y2="${scaleY(tick)}"
            stroke="#c0c0c0" stroke-width="${gridLineStrokeWidth}" />
    `).join('');

    // Generate axis labels
    const xAxisLabels = xTicks.map(tick => `
      <text x="${scaleX(tick)}" y="${height - padding.bottom + 20}"
            text-anchor="middle" font-size="${baseSvgFontSize}" class="tick-label">
        ${tick.toFixed(1)}
      </text>
    `).join('');

    const yAxisLabels = yTicks.map(tick => `
      <text x="${padding.left - 10}" y="${scaleY(tick) + 4}"
            text-anchor="end" font-size="${baseSvgFontSize}" class="tick-label">
        ${tick.toFixed(1)}
      </text>
    `).join('');

    // Generate data points
    const points = data.map((point, i) => {
      if (point.outside_temp > maxTemp) return '';
      const cx = scaleX(point.outside_temp);
      const cy = scaleY(point.scop);
      const { color, name } = getAppearanceForPoint(point.date);
      const dateFormatted = new Date(point.date).toLocaleDateString('en-GB', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
      const isLatest = i === data.length - 1;

      const attributes = `
        fill="${color}"
        data-index="${i}"
        data-date="${dateFormatted}"
        data-outside-temp="${point.outside_temp.toFixed(1)}"
        data-scop="${point.scop.toFixed(2)}"
        data-energy-in="${point.energy_in.toFixed(2)}"
        data-energy-out="${point.energy_out.toFixed(2)}"
        data-type="${point.type}"
        data-period-name="${name}"
        style="cursor: pointer;"
      `;

      if (this.config.scop_type === 'both' && point.type === 'dhw') {
        const size = pointRadius * 2;
        const x = cx - pointRadius;
        const y = cy - pointRadius;
        return `
          <rect x="${x}" y="${y}" width="${size}" height="${size}"
                class="data-point"
                ${attributes}>
          </rect>
        `;
      } else {
        const pointClass = `data-point ${isLatest && this.config.scop_type !== 'both' ? 'latest-point' : ''}`;
        return `
          <circle cx="${cx}" cy="${cy}" r="${pointRadius}"
                  class="${pointClass}"
                  ${attributes}>
          </circle>
        `;
      }
    }).join('');

    const trendLineElements = trendLines.map(({ trend, color, type, periodPoints }) => {
        if (!trend) return '';

        const xValues = periodPoints.map(p => p.outside_temp);
        const minX = Math.min(...xValues);
        const maxX = Math.min(Math.max(...xValues), maxTemp);
        if (maxX <= minX) return '';

        const linePoints = [];
        const segments = 60;
        for (let i = 0; i <= segments; i++) {
            const x = minX + (maxX - minX) * (i / segments);
            const y = trend(x);
            if (Number.isFinite(y)) linePoints.push([scaleX(x), scaleY(y)]);
        }

        const pathData = linePoints.map((p, i) => (i === 0 ? 'M' : 'L') + p.join(' ')).join(' ');

        return `
            <path d="${pathData}"
                  stroke="${color}" stroke-width="2" fill="none"
                  ${type === 'dhw' ? 'stroke-dasharray="6 4"' : ''} />
        `;
    }).join('');

    const periodStats = Object.keys(pointsByPeriod).map(periodName => {
        const periodPoints = pointsByPeriod[periodName];
        if (periodPoints.length === 0) return null;
        // Seasonal SCOP: total heat out / total electricity in. In 'both' mode CH and DHW are
        // separate series, so report each rather than pooling them into a de facto combined figure.
        const seasonalScop = (pts) => {
            const totalIn = pts.reduce((sum, p) => sum + p.energy_in, 0);
            const totalOut = pts.reduce((sum, p) => sum + p.energy_out, 0);
            return totalIn > 0 ? totalOut / totalIn : 0;
        };
        const scops = this.config.scop_type === 'both'
            ? ['ch', 'dhw'].map(t => ({ label: `${t.toUpperCase()} SCOP`, pts: periodPoints.filter(p => p.type === t) }))
                .filter(s => s.pts.length > 0)
                .map(s => ({ label: s.label, value: seasonalScop(s.pts) }))
            : [{ label: 'SCOP', value: seasonalScop(periodPoints) }];

        const lastPoint = periodPoints.reduce((latest, current) => {
            return new Date(current.date) > new Date(latest.date) ? current : latest;
        });
        const periodColor = lastPoint.color;

        const periodSetpoint = periodPoints[0].periodSetpoint ?? this.config.setpoint;

        return {
            name: periodName,
            count: new Set(periodPoints.map(p => p.date)).size,
            scops,
            color: periodColor,
            setpoint: periodSetpoint,
        };
    }).filter(p => p);

    const periodStatsHtml = periodStats.length > 0 ? `
        <div class="period-stats-container">
            ${periodStats.map(stat => `
                <div class="period-stat-item">
                    <div class="period-header" style="border-left-color: ${stat.color};
">
                        ${stat.name === 'Default' ? 'Summary' : stat.name}
                    </div>
                    <div class="info-grid">
                        <div class="info-item">
                            <div class="info-label">Days</div>
                            <div class="info-value">${stat.count}</div>
                        </div>
                        ${stat.scops.map(sc => `
                        <div class="info-item">
                            <div class="info-label" title="Total heat out / total electricity in">${sc.label}</div>
                            <div class="info-value">${sc.value.toFixed(2)}</div>
                        </div>`).join('')}
                        <div class="info-item">
                            <div class="info-label">Setpoint</div>
                            <div class="info-value">${stat.setpoint.toFixed(1)}<span class="info-unit">°C</span></div>
                        </div>
                    </div>
                </div>
            `).join('')}
        </div>
    ` : '';

    // Legend sits in its own row above the plot area, right-aligned to it, so it never covers data or grid
    let legend = '';
    if (hasLegend) {
      const fs = baseSvgFontSize;
      const cy = padding.top / 2;
      const item = (label, marker, dashed, x) => `
          ${marker(x, cy)}
          <line x1="${x + 16}" y1="${cy}" x2="${x + 36}" y2="${cy}" stroke="var(--secondary-text-color)" stroke-width="2"${dashed ? ' stroke-dasharray="5 3"' : ''}></line>
          <text x="${x + 42}" y="${cy}" dominant-baseline="central" font-size="${fs}" class="tick-label">${label}</text>`;
      const itemWidth = (label) => 42 + label.length * fs * 0.65;
      const right = width - padding.right;
      const dhwX = right - itemWidth('DHW');
      const chX = dhwX - 16 - itemWidth('CH');
      legend = `
        <g class="legend">
          ${item('CH', (x, y) => `<circle cx="${x + 5}" cy="${y}" r="4" fill="none" stroke="var(--secondary-text-color)" stroke-width="1.5"></circle>`, false, chX)}
          ${item('DHW', (x, y) => `<rect x="${x + 1}" y="${y - 4}" width="8" height="8" fill="none" stroke="var(--secondary-text-color)" stroke-width="1.5"></rect>`, true, dhwX)}
        </g>
      `;
    }

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { padding: 0; position: relative; font-size: 14px; } /* Base font size for the card */
        .chart-container-wrapper { padding: 16px; }
        .chart-title {
          text-align: center;
          font-size: 18px;
          font-weight: bold;
          margin-bottom: 8px;
          color: var(--primary-text-color);
        }
        .chart-subtitle {
          text-align: center;
          font-size: 0.85em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-bottom: 4px;
        }
        .chart-container { position: relative; width: 100%; }
        svg { display: block; max-width: 100%; }
        .data-point {
          --data-point-r: ${pointRadius}px;
          --data-point-stroke-width: ${baseStrokeWidth}px;
          transition: transform 0.2s ease-in-out;
        }
        .data-point:hover {
          stroke-width: calc(var(--data-point-stroke-width) * 1.5);
          transform: scale(1.75);
          transform-box: fill-box;
          transform-origin: center;
        }
        @keyframes pulsate {
          0%, 100% { r: var(--data-point-r); opacity: 1; }
          50% { r: calc(var(--data-point-r) * 1.75); opacity: 0.7; }
        }
        .latest-point {
          animation: pulsate 2s ease-in-out infinite;
        }
        .axis-label { font-size: ${axisLabelFontSize}px; font-weight: bold; fill: var(--primary-text-color); }
        .tick-label { fill: var(--secondary-text-color); }
        .axis-line { stroke: var(--primary-text-color); opacity: 0.5; }
        .tooltip {
          position: absolute;
          background: rgba(0, 0, 0, 0.9);
          color: white;
          padding: 10px;
          border-radius: 4px;
          font-size: 0.9em; /* Relative to ha-card font-size */
          pointer-events: none;
          opacity: 0;
          transition: opacity 0.2s;
          z-index: 1000;
          white-space: nowrap;
        }
        .tooltip.visible { opacity: 1; }
        .period-stats-container {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
            gap: 16px;
            margin-top: 16px;
        }
        .period-stat-item {
            background: var(--card-background-color);
            padding: 12px;
            border-radius: 8px;
            border: 1px solid var(--divider-color);
        }
        .period-header {
            font-size: 1.1em;
            font-weight: bold;
            color: var(--primary-text-color);
            margin-bottom: 12px;
            padding-left: 8px;
            border-left: 4px solid;
        }
        .info-grid {
            display: flex;
            justify-content: space-around;
        }
        .info-item { text-align: center; flex: 1; }
        .info-label {
          font-size: 0.85em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-bottom: 4px;
        }
        .info-value {
          font-size: 1.2em; /* Relative to ha-card font-size */
          font-weight: bold;
          color: var(--primary-text-color);
        }
        .info-unit {
          font-size: 1em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-left: 2px;
        }
      </style>
      <ha-card>
        ${this.renderControls()}
        <div class="chart-container-wrapper">
          <div class="chart-title">${title}</div>
          <div class="chart-subtitle">
            Based on ${new Set(data.map(d => d.date)).size} days of Home Assistant long-term statistics${hiddenDays > 0 && visible !== data
              ? `<br>${hiddenDays} day${hiddenDays === 1 ? '' : 's'} above ${maxOut}°C not plotted (still in the trend and SCOP)` : ''}
          </div>
          <div class="chart-container">
          <div class="tooltip"></div>
          <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" >
            ${gridLines}
            <line x1="${padding.left}" y1="${padding.top}"
                  x2="${padding.left}" y2="${height - padding.bottom}"
                  class="axis-line" stroke-width="${baseStrokeWidth}" />
            <line x1="${padding.left}" y1="${height - padding.bottom}"
                  x2="${width - padding.right}" y2="${height - padding.bottom}"
                  class="axis-line" stroke-width="${baseStrokeWidth}" />
            ${xAxisLabels}
            ${yAxisLabels}
            <text x="${width / 2}" y="${height - 10}"
                  text-anchor="middle" class="axis-label">
              Outside Temperature (°C)
            </text>
            <text x="${-(height / 2)}" y="15"
                  text-anchor="middle" class="axis-label"
                  transform="rotate(-90)">
              System SCOP
            </text>
            ${points}
            ${trendLineElements}
            ${legend}
          </svg>
          </div>
          ${periodStatsHtml}
        </div>
      </ha-card>
    `;

    this.setupControlListeners();
    this.setupTooltip();
  }

  setupTooltip() {
    const tooltip = this.shadowRoot.querySelector('.tooltip');
    const points = this.shadowRoot.querySelectorAll('.data-point');

    points.forEach(point => {
      point.addEventListener('mouseenter', (e) => {
        const date = e.target.getAttribute('data-date');
        const outsideTemp = e.target.getAttribute('data-outside-temp');
        const scop = e.target.getAttribute('data-scop');
        const energyIn = e.target.getAttribute('data-energy-in');
        const energyOut = e.target.getAttribute('data-energy-out');
        const type = e.target.getAttribute('data-type');
        const periodName = e.target.getAttribute('data-period-name');

        let typeLabel = '';
        if (this.config.scop_type === 'both') {
            typeLabel = `Type: ${type.toUpperCase()}<br>`;
        }
        
        let mainTitle = `<strong>${date}</strong>`;
        if (periodName) {
            mainTitle += ` | ${periodName}`;
        }

        tooltip.innerHTML = `
          ${mainTitle}<br>
          ${typeLabel}
          SCOP: ${scop}<br>
          Energy In: ${energyIn} kWh<br>
          Energy Out: ${energyOut} kWh<br>
          Outside Temp: ${outsideTemp}°C<br>
        `;
        tooltip.classList.add('visible');
      });

      point.addEventListener('mousemove', (e) => {
        const container = this.shadowRoot.querySelector('.chart-container');
        const rect = container.getBoundingClientRect();
        
        // Handle both mouse and touch events
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;

        const relativeX = clientX - rect.left;

        // Position tooltip to the left if in the right third of the chart, otherwise to the right
        if (relativeX > (rect.width * 2 / 3)) {
          tooltip.style.left = (relativeX - tooltip.offsetWidth - 15) + 'px';
        } else {
          tooltip.style.left = (relativeX + 15) + 'px';
        }
        tooltip.style.top = (clientY - rect.top - 15) + 'px';
      });

      point.addEventListener('mouseleave', () => {
        tooltip.classList.remove('visible');
      });
    });
  }

  generateTicks(min, max, count) {
    const range = max - min;
    const step = range / (count - 1);
    const ticks = [];
    for (let i = 0; i < count; i++) {
      ticks.push(min + (step * i));
    }
    return ticks;
  }

  getCardSize() {
    return 5;
  }

  static getConfigElement() {
    return document.createElement('heat-pump-scop-card-editor');
  }

  static getStubConfig() {
    return {
      setpoint: 21.0,
      title: 'Heat Pump SCOP Performance',
      width: 700,
      height: 400,
      scop_type: 'ch',
      energy_in_threshold: 0.1,
    };
  }
}

class HeatPumpSCOPCardEditor extends HTMLElement {
  setConfig(config) {
    // days was replaced by start_date/end_date in v1.6.0; drop it so saving from the editor cleans old configs
    const { days, ...rest } = config;
    config = rest;
    this._config = {
      setpoint: 21.0,
      title: 'Heat Pump SCOP Performance',
      width: 700,
      height: 400,
      scop_type: 'ch',
      cop_threshold_lower: 1.0,
      cop_threshold_upper: 6.0,
      energy_in_threshold: 0.1,
      trend_weighting: 'none',
      trend_smoothing: 0.4,
      ...config
    };
    this.render();
  }

  configChanged(newConfig) {
    const event = new Event('config-changed', {
      bubbles: true,
      composed: true,
    });
    event.detail = { config: newConfig };
    this.dispatchEvent(event);
  }

  render() {
    if (!this._config) {
      return;
    }

    const config = this._config;

    this.innerHTML = `
      <style>
        .config-row {
          display: flex;
          align-items: center;
          padding: 8px 0;
        }
        .config-label {
          flex: 1;
          font-weight: 500;
        }
        .config-input {
          flex: 2;
        }
        .config-section {
          margin-top: 16px;
          padding-top: 16px;
          border-top: 1px solid var(--divider-color);
        }
        .config-section-title {
          font-size: 14px;
          font-weight: 600;
          color: var(--primary-text-color);
          margin-bottom: 8px;
        }
        ha-textfield {
          width: 100%;
        }
        .helper-text {
          font-size: 12px;
          color: var(--secondary-text-color);
          margin-top: 4px;
        }
      </style>

      <div class="config-section">
        <div class="config-section-title">Display Settings</div>

        <div class="config-row">
          <div class="config-label">Card Title</div>
          <div class="config-input">
            <ha-textfield
              type="text"
              value="${config.title}"
              configValue="title"
            ></ha-textfield>
            <div class="helper-text">Title displayed on the card</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Chart Width</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.width}"
              configValue="width"
              min="400"
              max="2000"
            ></ha-textfield>
            <div class="helper-text">Chart width in pixels (400-2000)</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Chart Height</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.height}"
              configValue="height"
              min="300"
              max="1000"
            ></ha-textfield>
            <div class="helper-text">Chart height in pixels (300-1000)</div>
          </div>
        </div>
      </div>

      <div class="config-section">
        <div class="config-section-title">Data Analysis</div>

        <div class="config-row">
          <div class="config-label">Start Date</div>
          <div class="config-input">
            <ha-textfield
              type="date"
              value="${config.start_date || ''}"
              configValue="start_date"
            ></ha-textfield>
            <div class="helper-text">First day plotted. Leave blank for the earliest available data.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">End Date</div>
          <div class="config-input">
            <ha-textfield
              type="date"
              value="${config.end_date || ''}"
              configValue="end_date"
            ></ha-textfield>
            <div class="helper-text">Last day plotted. Leave blank to always run to today.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Indoor Setpoint</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.setpoint}"
              configValue="setpoint"
              step="0.1"
            ></ha-textfield>
            <div class="helper-text">Target indoor temperature in °C</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Lower COP Threshold</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.cop_threshold_lower}"
              configValue="cop_threshold_lower"
              step="0.1"
            ></ha-textfield>
            <div class="helper-text">Filter out daily COP values at or below this threshold.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Upper COP Threshold</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.cop_threshold_upper}"
              configValue="cop_threshold_upper"
              step="0.1"
            ></ha-textfield>
            <div class="helper-text">Filter out daily COP values above this threshold.</div>
          </div>
        </div>
        
        <div class="config-row">
          <div class="config-label">Energy In Threshold</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.energy_in_threshold}"
              configValue="energy_in_threshold"
              step="0.01"
            ></ha-textfield>
            <div class="helper-text">Filter out daily data points with energy input below this threshold (kWh).</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Max Outside Temp</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.max_outside_temp ?? ''}"
              configValue="max_outside_temp"
              step="0.5"
            ></ha-textfield>
            <div class="helper-text">Crop the chart at this outside temperature (°C). Warmer days are hidden but still count in the trend line and SCOP. Leave blank to show all.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">SCOP Type</div>
          <div class="config-input">
            <select class="scop-type-config" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color);">
              <option value="ch" ${config.scop_type === 'ch' ? 'selected' : ''}>Central Heating Only</option>
              <option value="combined" ${config.scop_type === 'combined' ? 'selected' : ''}>Combined (CH + DHW)</option>
              <option value="dhw" ${config.scop_type === 'dhw' ? 'selected' : ''}>Domestic Hot Water Only</option>
              <option value="both" ${config.scop_type === 'both' ? 'selected' : ''}>Both (CH and DHW separate)</option>
            </select>
            <div class="helper-text">Which SCOP value to display on the chart</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Trend Line Weighting</div>
          <div class="config-input">
            <select class="trend-weighting-config" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color);">
              <option value="none" ${config.trend_weighting !== 'energy' ? 'selected' : ''}>None (each day equal)</option>
              <option value="energy" ${config.trend_weighting === 'energy' ? 'selected' : ''}>By energy in</option>
            </select>
            <div class="helper-text">Weight each day's point in the trend fit by its electricity use</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Trend Smoothing</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.trend_smoothing}"
              configValue="trend_smoothing"
              min="0.1"
              max="1"
              step="0.05"
            ></ha-textfield>
            <div class="helper-text">Fraction of days used for each local fit of the trend line (0.1-1). Higher is smoother.</div>
          </div>
        </div>
      </div>
    `;

    // Set up event listeners after rendering
    this.querySelectorAll('ha-textfield').forEach(field => {
      field.addEventListener('input', this._valueChanged.bind(this));
    });

    const scopTypeConfig = this.querySelector('.scop-type-config');
    if (scopTypeConfig) {
      scopTypeConfig.addEventListener('change', (e) => {
        this._valueChanged({ target: { getAttribute: () => 'scop_type', value: e.target.value } });
      });
    }

    const trendWeightingConfig = this.querySelector('.trend-weighting-config');
    if (trendWeightingConfig) {
      trendWeightingConfig.addEventListener('change', (e) => {
        this._valueChanged({ target: { getAttribute: () => 'trend_weighting', value: e.target.value } });
      });
    }
  }

  _valueChanged(ev) {
    if (!this._config || !ev.target) {
      return;
    }
    const target = ev.target;
    const configValue = target.getAttribute('configValue');
    let value = target.value;

    if (!configValue) {
      return;
    }

    // Convert numeric fields
    if (['setpoint', 'width', 'height', 'cop_threshold_lower', 'cop_threshold_upper', 'energy_in_threshold', 'trend_smoothing', 'max_outside_temp'].includes(configValue)) {
      value = parseFloat(value);
    }

    if (this._config[configValue] === value) {
      return;
    }

    const newConfig = {
      ...this._config,
      [configValue]: value,
    };
    if (['start_date', 'end_date'].includes(configValue) && !value) delete newConfig[configValue];
    if (configValue === 'max_outside_temp' && !Number.isFinite(value)) delete newConfig[configValue];

    this.configChanged(newConfig);
  }
}

customElements.define('heat-pump-scop-card', HeatPumpSCOPCard);
customElements.define('heat-pump-scop-card-editor', HeatPumpSCOPCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: 'heat-pump-scop-card',
  name: 'Heat Pump SCOP Card',
  description: 'A scatter plot showing SCOP vs temperature difference from Home Assistant long-term statistics'
});
