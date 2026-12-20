"use strict";

const byId = (id) => document.getElementById(id);
const chart = byId("chart");
const chartArea = byId("chart-area");
const tooltip = byId("tip");
const context = chart.getContext("2d");
const recessionControl = byId("toggle-recession");
const officialControl = byId("toggle-official");
const vintageOfficialControl = byId("toggle-vintage-official");
const refreshButton = byId("refresh-replica");
const fromInput = byId("range-start");
const toInput = byId("range-end");
const timeline = byId("timeline-track");
const overview = byId("overview");
const startHandle = byId("start-handle");
const endHandle = byId("end-handle");
const replicaColor = "#222723";
const earlierReplicaColor = "#53665d";
const officialColor = "#a4482c";
const selectDownload = byId("download-selection");
const comparisonSelector = byId("vintage-comparison");
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const monthDate = new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });
const oneDay = 86400000;
const pageSize = 12;

let release;
let replicaSnapshot;
let observations = [];
let replicaRows = [];
let vintages = [];
let vintageRows = [];
let selectedVintage;
const vintageValues = new Map();
const savedWindows = {};
let visibleRows = [];
let windowStart = 0;
let windowEnd = 0;
let officialRows = [];
let pointerDrag = null;
let chartDrag = null;
let refreshing = false;
let lastInputVersion = "";
let savedTags = {};
const minWindowDays = 7;
let mode = "index";
let showTable = false;
let page = 0;
let activeRow = null;
let plot = null;

function readDate(day) {
  return new Date(day + "T00:00:00Z");
}

function formatDate(day) {
  return shortDate.format(readDate(day));
}

function formatScore(score) {
  return score.toFixed(3).replace("-", "−");
}

function dateYearsBack(day, years) {
  const value = readDate(day);
  value.setUTCFullYear(value.getUTCFullYear() - years);
  return value.toISOString().slice(0, 10);
}

async function loadJson(file) {
  const response = await fetch(file);
  if (!response.ok) throw new Error("Unable to load " + file);
  return response.json();
}

function isCalendarDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = readDate(value);
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === value;
}

async function loadDailyCsv(file, header, includesRecession) {
  const response = await fetch(file, { cache: "no-store" });
  if (!response.ok) throw new Error("Unable to load " + file);
  const [firstLine, ...lines] = (await response.text()).replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  if (firstLine !== header || !lines.length) throw new Error("Missing daily observations in " + file);

  const rows = [];
  let snapshotDate;
  for (const line of lines) {
    const fields = line.split(",");
    const [day, rawScore] = fields;
    const publishedOn = fields.at(-1);
    const score = Number(rawScore);
    const previousDay = rows.at(-1)?.[0];
    if (fields.length !== (includesRecession ? 4 : 3) || !isCalendarDay(day) ||
        !rawScore.trim() || !Number.isFinite(score) || day <= (previousDay ?? "") ||
        (snapshotDate ? publishedOn !== snapshotDate : !isCalendarDay(publishedOn)) || day > publishedOn) {
      throw new Error("Invalid daily observation in " + file);
    }
    snapshotDate = publishedOn;

    if (includesRecession) {
      const recession = fields[2];
      const hasGap = previousDay && +readDate(day) - +readDate(previousDay) !== oneDay;
      if ((recession !== "0" && recession !== "1") || hasGap) {
        throw new Error("Invalid recession flag or missing day in " + file);
      }
      rows.push([day, score, Number(recession)]);
    } else {
      rows.push([day, score]);
    }
  }
  return { rows, snapshotDate, tag: response.headers.get("ETag") };
}

function readSavedIndex() {
  return Promise.all([
    loadDailyCsv("replica-ads.csv", "date,ads_replica,as_of_date", false),
    loadDailyCsv("official-ads.csv", "date,ads_index,recession_flag,release_date", true),
  ]);
}

function applySavedIndex([replica, official]) {
  replicaRows = replica.rows;
  officialRows = official.rows;
  replicaSnapshot = replica.snapshotDate;
  release = official.snapshotDate;
  savedTags = { replica: replica.tag, official: official.tag };
}

async function start() {
  applySavedIndex(await readSavedIndex());
  observations = mergeIndexRows();

  const latest = observations.at(-1);
  updateOfficialReading();
  windowEnd = observations.length - 1;
  windowStart = dayIndex(dateYearsBack(latest[0], 2));
  updateReplicaReading();
  refreshButton.disabled = false;
  renderView();
  window.setInterval(() => {
    if (document.visibilityState === "visible") refreshDashboard();
  }, 30 * 60 * 1000);
  if (document.visibilityState === "visible") refreshDashboard();
}

function availableRows() {
  return mode === "vintages" ? vintageRows : observations;
}

function showOfficialSeries() {
  return (mode === "vintages" ? vintageOfficialControl : officialControl).checked;
}

function dayIndex(day, rows = availableRows()) {
  return Math.round((+readDate(day) - +readDate(rows[0][0])) / oneDay);
}

function parseVintageCsv(csv, startsOn) {
  const [header, ...rows] = csv.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  const [dateLabel, ...releaseDates] = header.split(",");
  if (dateLabel !== "observation_date" || releaseDates.length < 2 || !rows.length) {
    throw new Error("The replica CSV needs observation dates and at least two vintage columns.");
  }
  const releases = releaseDates.map((release, index) => {
    const day = readDate(release);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(release) || !Number.isFinite(+day) ||
        day.toISOString().slice(0, 10) !== release || (index > 0 && release <= releaseDates[index - 1])) {
      throw new Error("Replica vintage dates must be valid, unique, and in order.");
    }
    return { release, values: [] };
  });

  const firstDay = +readDate(startsOn);
  for (let index = 0; index < rows.length; index += 1) {
    const [day, ...values] = rows[index].split(",");
    const expectedDay = new Date(firstDay + index * oneDay).toISOString().slice(0, 10);
    if (day !== expectedDay || values.length !== releases.length) {
      throw new Error("Replica CSV rows must have consecutive observation dates and one cell per vintage.");
    }
    for (let column = 0; column < releases.length; column += 1) {
      const field = values[column].trim();
      if (field === "") continue;
      const vintage = releases[column];
      const value = Number(field);
      if (!Number.isFinite(value) || vintage.values.length !== index || day > vintage.release) {
        throw new Error("The replica CSV contains an invalid or out-of-period estimate.");
      }
      vintage.values.push(value);
    }
  }
  if (releases.some((vintage) => !vintage.values.length)) {
    throw new Error("Each replica vintage must have at least one estimate.");
  }
  return releases;
}

async function loadVintages() {
  const response = await fetch("vintages.csv", { cache: "no-store" });
  if (!response.ok) throw new Error("Unable to load the replica vintages.");
  return parseVintageCsv(await response.text(), officialRows[0][0]);
}

function setupVintages(releases) {
  const previousSelection = selectedVintage;
  vintages = releases;
  rebuildVintageRows();
  vintageValues.clear();
  const options = [];
  for (const vintage of vintages.slice(0, -1).reverse()) {
    vintageValues.set(vintage.release, vintage.values);
    const option = document.createElement("option");
    option.value = vintage.release;
    option.textContent = formatDate(vintage.release);
    options.push(option);
  }
  comparisonSelector.replaceChildren(...options);
  if (vintageValues.has(previousSelection)) comparisonSelector.value = previousSelection;
  selectedVintage = comparisonSelector.value;
}

function rebuildVintageRows() {
  if (!vintages.length) return;
  const latest = vintages.at(-1);
  const length = Math.max(...vintages.map((vintage) => vintage.values.length));
  const first = +readDate(officialRows[0][0]);
  vintageRows = [];
  for (let index = 0; index < length; index += 1) {
    const day = new Date(first + index * oneDay).toISOString().slice(0, 10);
    const official = officialRows[index];
    vintageRows.push([day, official?.[1] ?? null, official?.[2] ?? null, latest.values[index] ?? null]);
  }
}

function formatRevision(change) {
  const rounded = Number(change.toFixed(3));
  return (rounded > 0 ? "+" : "") + formatScore(rounded);
}

function updateReplicaReading() {
  const row = observations.findLast((entry) => entry[3] !== null);
  byId("replica-value").textContent = row ? formatScore(row[3]) : "Unavailable";
  byId("replica-date").textContent = row ? formatDate(row[0]) : "";
}

function updateOfficialReading() {
  const [day, value] = officialRows.at(-1);
  byId("latest-value").textContent = formatScore(value);
  byId("latest-date").textContent = formatDate(day);
  byId("latest-context").textContent = value < 0 ? "Weaker than average" :
    value > 0 ? "Stronger than average" : "Average conditions";
  byId("official-download-date").textContent = "Philadelphia Fed release of " + formatDate(release) + ".";
  byId("official-download").download = "Official_ADS_Index_" + release + ".csv";
}

function applyDateRange() {
  visibleRows = availableRows().slice(windowStart, windowEnd + 1);
}

function setWindow(start, end) {
  const last = availableRows().length - 1;
  const minSpan = Math.min(last, minWindowDays - 1);
  if (last < 0) return;
  const width = Math.max(minSpan, Math.min(last, Math.round(end - start)));
  windowStart = Math.max(0, Math.min(last - width, Math.round(start)));
  windowEnd = windowStart + width;
  page = 0;
  renderView();
}

function zoomWindow(scale, fraction = 0.5) {
  const width = windowEnd - windowStart;
  const updatedWidth = Math.max(minWindowDays - 1, Math.min(availableRows().length - 1, Math.round(width * scale)));
  const anchor = windowStart + width * fraction;
  const start = anchor - updatedWidth * fraction;
  setWindow(start, start + updatedWidth);
}

function renderView() {
  if (!availableRows().length) return;
  applyDateRange();
  clearSelection(false);

  const vintageMode = mode === "vintages";
  byId("data-loading").hidden = true;
  byId("vintage-guide").hidden = !vintageMode;
  byId("official-option").hidden = vintageMode;
  byId("vintage-official-option").hidden = !vintageMode;
  byId("chart-content").hidden = showTable;
  byId("table-content").hidden = !showTable;
  byId("chart-title").textContent = vintageMode ? "Recent replica vintages" : "Daily ADS replica";
  byId("chart-subtitle").textContent = vintageMode
    ? vintages.length + " ADS replicas calculated from archived FRED inputs."
    : "The solid line is the replica. Dots show the Philadelphia Fed series.";
  byId("legend-vintages").hidden = !vintageMode;
  const latestVintageLegend = byId("legend-latest-vintage");
  latestVintageLegend.hidden = !vintageMode;
  byId("legend-compare-vintage").hidden = !vintageMode;
  if (vintageMode) {
    latestVintageLegend.lastElementChild.textContent = formatDate(vintages.at(-1).release) + " replica (latest)";
    byId("legend-compare-vintage").lastElementChild.textContent = formatDate(selectedVintage) + " replica";
  }
  byId("legend-recession").hidden = !recessionControl.checked;
  byId("legend-replica").hidden = vintageMode;
  byId("legend-official").hidden = !showOfficialSeries();
  byId("full-history").textContent = vintageMode ? "All available dates" : "Full history";
  byId("show-table").textContent = showTable ? "View chart" : "View data table";
  byId("show-table").setAttribute("aria-pressed", String(showTable));
  for (const button of document.querySelectorAll("[data-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  }
  updateDateControls();
  byId("range-caption").textContent = vintageMode
    ? "CSV export includes all replica vintages for the selected observation dates."
    : "Replica inputs " + formatDate(replicaSnapshot) + " · Official release " + formatDate(release);
  selectDownload.disabled = false;
  if (showTable) renderTable();
  else drawChart();
  drawTimeline();
}

function renderTable() {
  const first = Math.max(0, visibleRows.length - (page + 1) * pageSize);
  const end = visibleRows.length - page * pageSize;
  const vintageMode = mode === "vintages";
  const showVintageOfficial = vintageMode && vintageOfficialControl.checked;
  const headings = vintageMode
    ? ["Observation date", formatDate(selectedVintage) + " replica", formatDate(vintages.at(-1).release) + " replica", "Revision"]
    : ["Observation date", "Replica", "Official ADS", "Recession"];
  if (showVintageOfficial) headings.push("Official ADS");
  const headingCells = headings.map((heading) => {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = heading;
    return cell;
  });
  byId("data-headings").replaceChildren(...headingCells);
  byId("table-caption").textContent = vintageMode
    ? "The selected earlier replica and the latest replica, compared by observation date"
    : "Daily ADS observations for the selected dates, latest day first";
  const earlierValues = vintageValues.get(selectedVintage);
  const body = byId("data-rows");
  body.replaceChildren();
  for (let index = end - 1; index >= first; index -= 1) {
    const row = visibleRows[index];
    const line = document.createElement("tr");
    const earlier = earlierValues?.[windowStart + index];
    const latest = row[3];
    const official = row[1] === null ? "—" : formatScore(row[1]);
    const values = vintageMode
      ? [formatDate(row[0]), earlier === undefined ? "—" : formatScore(earlier),
        latest === null ? "—" : formatScore(latest),
        earlier === undefined || latest === null ? "—" : formatRevision(latest - earlier)]
      : [formatDate(row[0]), latest === null ? "—" : formatScore(latest), official,
        row[2] === null ? "—" : row[2] ? "Yes" : "No"];
    if (showVintageOfficial) values.push(official);
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      line.append(cell);
    }
    body.append(line);
  }
  byId("table-previous").disabled = page === 0;
  byId("table-next").disabled = first === 0;
  byId("table-status").textContent =
    (page * pageSize + 1).toLocaleString() + "–" +
    (visibleRows.length - first).toLocaleString() + " of " + visibleRows.length.toLocaleString();
}

function tickSpacing(span) {
  const target = span / 5;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  for (const multiple of [1, 2, 2.5, 5, 10]) {
    if (multiple * magnitude >= target) return multiple * magnitude;
  }
  return 10 * magnitude;
}

function dateTicks(first, last, width) {
  const start = new Date(first);
  const end = new Date(last);
  const years = (last - first) / (365.25 * oneDay);
  const desired = width < 450 ? 4 : 7;
  const ticks = [];
  const days = (last - first) / oneDay;
  if (days < 62) {
    const spacing = Math.max(1, Math.ceil(days / desired));
    const shortTick = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    for (let timestamp = first; timestamp <= last; timestamp += spacing * oneDay) {
      ticks.push([timestamp, shortTick.format(new Date(timestamp))]);
    }
  } else if (years > 3) {
    const spacing = [1, 2, 5, 10, 20].find((step) => years / step <= desired) ?? 20;
    let year = Math.ceil(start.getUTCFullYear() / spacing) * spacing;
    while (year <= end.getUTCFullYear()) {
      const timestamp = Date.UTC(year, 0, 1);
      if (timestamp >= first && timestamp <= last) ticks.push([timestamp, String(year)]);
      year += spacing;
    }
  } else {
    const months = years * 12;
    const spacing = [1, 2, 3, 4, 6, 12].find((step) => months / step <= desired) ?? 12;
    let position = start.getUTCMonth();
    if (start.getUTCDate() > 1) position += 1;
    position = Math.ceil(position / spacing) * spacing;
    for (let timestamp = Date.UTC(start.getUTCFullYear(), position, 1);
      timestamp <= last;
      timestamp = Date.UTC(start.getUTCFullYear(), position, 1)) {
      ticks.push([timestamp, monthDate.format(new Date(timestamp))]);
      position += spacing;
    }
  }
  return ticks;
}

function drawChart() {
  if (!context || !visibleRows.length || byId("chart-content").hidden) return;
  const width = chart.clientWidth;
  const height = chart.clientHeight;
  if (!width || !height) return;

  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  chart.width = Math.round(width * pixelRatio);
  chart.height = Math.round(height * pixelRatio);
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  const left = width < 430 ? 39 : 48;
  const right = width - 14;
  const top = 12;
  const bottom = height - 36;
  const firstDate = +readDate(visibleRows[0][0]);
  const lastDate = +readDate(visibleRows[visibleRows.length - 1][0]);
  const dateDifference = lastDate - firstDate;
  const x = (timestamp) => left + ((timestamp - firstDate) / dateDifference) * (right - left);

  let minimum = 0;
  let maximum = 0;
  const vintageMode = mode === "vintages";
  const showOfficial = showOfficialSeries();
  for (const row of visibleRows) {
    if (showOfficial && row[1] !== null) {
      minimum = Math.min(minimum, row[1]);
      maximum = Math.max(maximum, row[1]);
    }
    if (row[3] !== null) {
      minimum = Math.min(minimum, row[3]);
      maximum = Math.max(maximum, row[3]);
    }
  }
  if (vintageMode) {
    for (const vintage of vintages.slice(0, -1)) {
      const last = Math.min(windowEnd, vintage.values.length - 1);
      for (let index = windowStart; index <= last; index += 1) {
        const value = vintage.values[index];
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
      }
    }
  }
  const padding = Math.max(0.07, (maximum - minimum) * 0.06);
  const spacing = tickSpacing(maximum - minimum + 2 * padding);
  minimum = Math.floor((minimum - padding) / spacing) * spacing;
  maximum = Math.ceil((maximum + padding) / spacing) * spacing;
  const y = (value) => bottom - ((value - minimum) / (maximum - minimum)) * (bottom - top);
  plot = { left, right, top, bottom, x, y, width, height, firstDate, dateDifference };

  if (recessionControl.checked) {
    context.fillStyle = "#ebe7df";
    let firstShaded = null;
    for (let i = 0; i <= visibleRows.length; i += 1) {
      if (visibleRows[i]?.[2]) {
        if (firstShaded === null) firstShaded = i;
      } else if (firstShaded !== null) {
        const startX = x(firstDate + Math.max(0, firstShaded - 0.5) * oneDay);
        const endX = x(firstDate + Math.min(visibleRows.length - 1, i - 0.5) * oneDay);
        context.fillRect(startX, top, endX - startX, bottom - top);
        firstShaded = null;
      }
    }
  }

  context.font = width < 430 ? "12px system-ui" : "13px system-ui";
  context.fillStyle = "#4b6059";
  context.textAlign = "right";
  context.textBaseline = "middle";
  const digits = Math.max(1, -Math.floor(Math.log10(spacing)) + (spacing.toString().includes("25") ? 1 : 0));
  for (let value = minimum; value <= maximum + spacing * 0.1; value += spacing) {
    const isZero = Math.abs(value) < spacing * 0.01;
    const lineY = y(isZero ? 0 : value);
    context.strokeStyle = isZero ? "#aaa9a1" : "#e2e0d9";
    context.setLineDash(isZero ? [4, 4] : []);
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(left, lineY);
    context.lineTo(right, lineY);
    context.stroke();
    context.fillText(isZero ? "0" : Number(value.toFixed(digits)).toString().replace("-", "−"), left - 9, lineY);
  }

  context.setLineDash([]);
  context.textAlign = "center";
  context.textBaseline = "top";
  for (const [timestamp, label] of dateTicks(firstDate, lastDate, right - left)) {
    const location = x(timestamp);
    if (location < left || location > right) continue;
    const halfLabelWidth = context.measureText(label).width / 2;
    const labelPosition = Math.max(halfLabelWidth + 2, Math.min(width - halfLabelWidth - 2, location));
    context.fillText(label, labelPosition, bottom + 12);
  }

  context.save();
  context.beginPath();
  context.rect(left, top, right - left, bottom - top);
  context.clip();
  if (vintageMode) {
    for (const vintage of vintages.slice(0, -1)) {
      if (vintage.release !== selectedVintage) {
        drawLine((index) => vintage.values[windowStart + index], "#b5b5ad", 1.15);
      }
    }
    const selected = vintageValues.get(selectedVintage);
    if (selected) drawLine((index) => selected[windowStart + index], earlierReplicaColor, 2);
  }
  drawLine((index) => visibleRows[index][3], replicaColor, 2.4);
  if (showOfficial) drawOfficialDots();
  context.restore();

  if (activeRow !== null) drawFocus(activeRow);
  else {
    const lastIndex = visibleRows.findLastIndex((row) => row[3] !== null);
    if (lastIndex >= 0) {
      const lastX = x(firstDate + lastIndex * oneDay);
      const lastY = y(visibleRows[lastIndex][3]);
      context.beginPath();
      context.arc(lastX, lastY, 3.7, 0, Math.PI * 2);
      context.fillStyle = replicaColor;
      context.fill();
    }
  }
}

function drawOfficialDots() {
  const path = traceLine((index) => visibleRows[index][1]);
  const plotWidth = plot.right - plot.left;
  const wideDateRange = visibleRows.length > plotWidth;
  const gap = wideDateRange ? 4.5 : 5.4;

  context.save();
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setLineDash([0.2, gap]);
  context.strokeStyle = "#fbfaf8";
  context.lineWidth = 4;
  context.stroke(path);
  context.strokeStyle = officialColor;
  context.lineWidth = 3;
  context.stroke(path);
  context.restore();
}

function traceLine(valueAt) {
  const path = new Path2D();
  let started = false;
  for (let i = 0; i < visibleRows.length; i += 1) {
    const value = valueAt(i);
    if (value === null || value === undefined) {
      started = false;
      continue;
    }
    const timestamp = plot.firstDate + i * oneDay;
    const px = plot.x(timestamp);
    const py = plot.y(value);
    if (started) path.lineTo(px, py);
    else path.moveTo(px, py);
    started = true;
  }
  return path;
}

function drawLine(valueAt, color, weight) {
  context.strokeStyle = color;
  context.lineWidth = weight;
  context.lineJoin = "round";
  context.setLineDash([]);
  context.stroke(traceLine(valueAt));
}

function drawFocus(index) {
  const row = visibleRows[index];
  if (!row || !plot) return;
  const px = plot.x(plot.firstDate + index * oneDay);
  const value = row[3] ?? (showOfficialSeries() ? row[1] : null);
  context.strokeStyle = "#7a968a";
  context.setLineDash([3, 3]);
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(px, plot.top);
  context.lineTo(px, plot.bottom);
  context.stroke();
  context.setLineDash([]);
  context.beginPath();
  if (value === null) return;
  context.arc(px, plot.y(value), 4.3, 0, Math.PI * 2);
  context.fillStyle = replicaColor;
  context.fill();
  context.strokeStyle = "#fff";
  context.lineWidth = 1.4;
  context.stroke();
}

function selectRow(index, announce = false) {
  if (!plot || !visibleRows.length) return;
  activeRow = Math.max(0, Math.min(visibleRows.length - 1, index));
  const row = visibleRows[activeRow];
  const px = plot.x(plot.firstDate + activeRow * oneDay);
  const items = [];
  const title = document.createElement("strong");
  title.textContent = formatDate(row[0]);
  items.push(title);
  const lines = [];
  if (mode === "index") lines.push("Replica " + (row[3] === null ? "not available" : formatScore(row[3])));
  if (mode === "vintages") {
    const earlier = vintageValues.get(selectedVintage)?.[windowStart + activeRow];
    const latest = row[3];
    lines.push(formatDate(vintages.at(-1).release) + " replica  " + (latest === null ? "not available" : formatScore(latest)));
    lines.push(formatDate(selectedVintage) + " replica  " + (earlier === undefined ? "not available" : formatScore(earlier)));
    if (earlier !== undefined && latest !== null) lines.push("Revision  " + formatRevision(latest - earlier) + " index points");
  }
  if (showOfficialSeries()) {
    lines.push("Official ADS " + (row[1] === null ? "not published" : formatScore(row[1])));
  }
  if (row[2] && recessionControl.checked) lines.push("Recession period");
  for (const line of lines) {
    const span = document.createElement("span");
    span.textContent = line;
    items.push(span);
  }
  tooltip.replaceChildren(...items);
  tooltip.hidden = false;
  const intended = px + 12;
  const available = chartArea.clientWidth;
  const tipWidth = tooltip.offsetWidth;
  tooltip.style.left = Math.max(6, intended + tipWidth <= available ? intended : px - tipWidth - 12) + "px";
  tooltip.style.top = "14px";
  if (announce) byId("chart-announcement").textContent = title.textContent + ". " + lines.join(". ");
  drawChart();
}

function clearSelection(redraw = true) {
  activeRow = null;
  tooltip.hidden = true;
  if (redraw) drawChart();
}

function exportSelection() {
  if (!visibleRows.length) return;
  let rows;
  let filename;
  if (mode === "vintages") {
    const first = visibleRows[0][0];
    const last = visibleRows[visibleRows.length - 1][0];
    rows = [["as_of_date", "observation_date", "ads_replica"]];
    for (const vintage of vintages) {
      const lastSelectedIndex = Math.min(windowEnd, vintage.values.length - 1);
      for (let index = windowStart; index <= lastSelectedIndex; index += 1) {
        rows.push([vintage.release, vintageRows[index][0], vintage.values[index]]);
      }
    }
    filename = "ads-replica-vintages-" + first + "-through-" + last + ".csv";
  } else {
    rows = [["date", "ads_replica", "official_ads", "recession_flag"]];
    for (const row of visibleRows) rows.push([row[0], row[3], row[1], row[2]]);
    filename = "ads-" + visibleRows[0][0] + "-through-" + visibleRows[visibleRows.length - 1][0] + ".csv";
  }
  downloadCsv(rows, filename);
}

function downloadCsv(rows, filename) {
  const csv = rows.map((row) => row.join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

for (const button of document.querySelectorAll("[data-mode]")) {
  button.addEventListener("click", async () => {
    const nextMode = button.dataset.mode;
    if (!observations.length || nextMode === mode) return;
    if (nextMode === "vintages" && !vintages.length) {
      button.disabled = true;
      try {
        setupVintages(await loadVintages());
      } catch {
        byId("chart-subtitle").textContent = "Replica vintages could not load. The daily index is still available.";
        return;
      } finally {
        button.disabled = false;
      }
    }
    savedWindows[mode] = { start: windowStart, end: windowEnd };
    mode = nextMode;
    const previous = savedWindows[mode];
    const rows = availableRows();
    const last = rows.length - 1;
    const defaultStart = dayIndex(dateYearsBack(rows[last][0], mode === "vintages" ? 1 : 2));
    setWindow(previous?.start ?? defaultStart, previous?.end ?? last);
  });
}
comparisonSelector.addEventListener("change", () => {
  selectedVintage = comparisonSelector.value;
  renderView();
});
for (const control of [recessionControl, officialControl, vintageOfficialControl]) {
  control.addEventListener("change", renderView);
}

byId("show-table").addEventListener("click", () => {
  showTable = !showTable;
  page = 0;
  renderView();
});
byId("table-previous").addEventListener("click", () => { page -= 1; renderTable(); });
byId("table-next").addEventListener("click", () => { page += 1; renderTable(); });
selectDownload.addEventListener("click", exportSelection);
chart.addEventListener("pointermove", (event) => {
  if (event.pointerType === "touch" || !plot || chartDrag) return;
  const offset = event.clientX - chart.getBoundingClientRect().left;
  const fraction = (offset - plot.left) / (plot.right - plot.left);
  selectRow(Math.round(fraction * (visibleRows.length - 1)));
});
chart.addEventListener("pointerdown", (event) => {
  if (event.pointerType !== "touch" || !plot) return;
  const offset = event.clientX - chart.getBoundingClientRect().left;
  const fraction = (offset - plot.left) / (plot.right - plot.left);
  selectRow(Math.round(fraction * (visibleRows.length - 1)));
});
chart.addEventListener("pointerleave", () => { if (activeRow !== null) clearSelection(); });
chart.addEventListener("blur", () => { if (activeRow !== null) clearSelection(); });
chart.addEventListener("keydown", (event) => {
  if (event.key === "Escape") { clearSelection(); return; }
  if (["+", "=", "-"].includes(event.key)) {
    event.preventDefault();
    zoomWindow(event.key === "-" ? 1.7 : 0.58);
    return;
  }
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  let index = activeRow ?? visibleRows.length - 1;
  if (event.key === "Home") index = 0;
  else if (event.key === "End") index = visibleRows.length - 1;
  else if (event.key === "ArrowLeft") index -= 1;
  else index += 1;
  selectRow(index, true);
});
new ResizeObserver(drawChart).observe(chartArea);
new ResizeObserver(drawTimeline).observe(timeline);

start().catch(() => {
  byId("data-loading").textContent = "The ADS data could not load. Refresh the page to try again.";
  byId("latest-value").textContent = "Unavailable";
});

function updateDateControls() {
  const rows = availableRows();
  const first = rows[0][0];
  const last = rows[rows.length - 1][0];
  fromInput.min = toInput.min = first;
  fromInput.max = toInput.max = last;
  fromInput.value = rows[windowStart][0];
  toInput.value = rows[windowEnd][0];
  byId("range-error").hidden = true;
  byId("window-label").textContent = formatDate(fromInput.value) + " – " + formatDate(toInput.value);
  byId("timeline-first").textContent = mode === "vintages" ? formatDate(first) : first.slice(0, 4);
  byId("timeline-last").textContent = mode === "vintages" ? formatDate(last) : last.slice(0, 4);
  for (const [handle, day] of [[startHandle, windowStart], [endHandle, windowEnd]]) {
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", String(rows.length - 1));
    handle.setAttribute("aria-valuenow", String(day));
    handle.setAttribute("aria-valuetext", formatDate(rows[day][0]));
  }
  byId("zoom-in").disabled = windowEnd - windowStart < minWindowDays;
  byId("zoom-out").disabled = windowEnd - windowStart === rows.length - 1;
}

let overviewRows;
let overviewWidth = 0;
function drawTimeline() {
  const rows = availableRows();
  if (rows.length < 2 || !timeline.clientWidth) return;
  const width = timeline.clientWidth;
  const height = timeline.clientHeight;
  const last = rows.length - 1;
  const windowBox = byId("timeline-window");
  windowBox.style.left = (100 * windowStart / last) + "%";
  windowBox.style.width = (100 * (windowEnd - windowStart) / last) + "%";
  windowBox.classList.toggle("narrow-window", width * (windowEnd - windowStart) / last < 19);
  if (overviewRows === rows && overviewWidth === width) return;

  overviewRows = rows;
  overviewWidth = width;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  overview.width = width * scale;
  overview.height = height * scale;
  const pen = overview.getContext("2d");
  pen.setTransform(scale, 0, 0, scale, 0, 0);
  let minimum = 0;
  let maximum = 0;
  for (const row of rows) {
    if (row[3] === null) continue;
    minimum = Math.min(minimum, row[3]);
    maximum = Math.max(maximum, row[3]);
  }
  pen.beginPath();
  pen.strokeStyle = replicaColor;
  pen.lineWidth = 1;
  let started = false;
  rows.forEach((row, index) => {
    if (row[3] === null) return;
    const x = width * index / last;
    const y = 4 + (height - 8) * (maximum - row[3]) / (maximum - minimum || 1);
    if (started) pen.lineTo(x, y);
    else pen.moveTo(x, y);
    started = true;
  });
  pen.stroke();
}

function setDateInputs() {
  const start = dayIndex(fromInput.value);
  const end = dayIndex(toInput.value);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
      end >= availableRows().length || end - start < minWindowDays - 1) {
    const error = byId("range-error");
    error.textContent = "Choose at least seven calendar days within the dates shown under the timeline.";
    error.hidden = false;
    return;
  }
  setWindow(start, end);
}

fromInput.addEventListener("change", setDateInputs);
toInput.addEventListener("change", setDateInputs);
byId("zoom-in").addEventListener("click", () => zoomWindow(0.58));
byId("zoom-out").addEventListener("click", () => zoomWindow(1.7));
byId("full-history").addEventListener("click", () => setWindow(0, availableRows().length - 1));

function changeTimelineEdge(side, newDay, start = windowStart, end = windowEnd) {
  if (side === "start") setWindow(Math.max(0, Math.min(end - minWindowDays + 1, newDay)), end);
  else setWindow(start, Math.min(availableRows().length - 1, Math.max(start + minWindowDays - 1, newDay)));
}

timeline.addEventListener("pointerdown", (event) => {
  if (!availableRows().length || event.button !== 0) return;
  const rect = timeline.getBoundingClientRect();
  const clickedDay = Math.round((event.clientX - rect.left) / rect.width * (availableRows().length - 1));
  const side = event.target === startHandle ? "start" :
    event.target === endHandle ? "end" : "move";
  if (side === "move" && (clickedDay < windowStart || clickedDay > windowEnd)) {
    const width = windowEnd - windowStart;
    setWindow(clickedDay - width / 2, clickedDay + width / 2);
  }
  pointerDrag = { side, x: event.clientX, start: windowStart, end: windowEnd };
  timeline.setPointerCapture(event.pointerId);
});
timeline.addEventListener("pointermove", (event) => {
  if (!pointerDrag) return;
  const delta = Math.round((event.clientX - pointerDrag.x) / timeline.clientWidth * (availableRows().length - 1));
  const { side, start, end } = pointerDrag;
  if (side === "move") setWindow(start + delta, end + delta);
  else changeTimelineEdge(side, (side === "start" ? start : end) + delta, start, end);
});
for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
  timeline.addEventListener(event, () => { pointerDrag = null; });
}
for (const [handle, side] of [[startHandle, "start"], [endHandle, "end"]]) {
  handle.addEventListener("keydown", (event) => {
    let step = event.shiftKey ? 30 : 1;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") step = -step;
    else if (event.key !== "ArrowRight" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const current = side === "start" ? windowStart : windowEnd;
    changeTimelineEdge(side, current + step);
  });
}

chart.addEventListener("wheel", (event) => {
  if (!plot) return;
  const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
  if (!horizontal && !event.ctrlKey && !event.metaKey && document.activeElement !== chart) return;
  event.preventDefault();
  const width = windowEnd - windowStart;
  if (horizontal || event.shiftKey) {
    const delta = Math.round((event.deltaX || event.deltaY) * width / (plot.right - plot.left));
    setWindow(windowStart + delta, windowEnd + delta);
    return;
  }
  const clickX = event.clientX - chart.getBoundingClientRect().left;
  const fraction = Math.max(0, Math.min(1, (clickX - plot.left) / (plot.right - plot.left)));
  zoomWindow(Math.exp(Math.max(-400, Math.min(400, event.deltaY)) * 0.003), fraction);
}, { passive: false });

chart.addEventListener("pointerdown", (event) => {
  if (!plot || event.pointerType === "touch" || event.button !== 0) return;
  chartDrag = { x: event.clientX, start: windowStart, end: windowEnd };
  chart.focus({ preventScroll: true });
  chart.setPointerCapture(event.pointerId);
});
chart.addEventListener("pointermove", (event) => {
  if (!chartDrag || Math.abs(event.clientX - chartDrag.x) < 3) return;
  const width = chartDrag.end - chartDrag.start;
  const delta = Math.round((chartDrag.x - event.clientX) * width / (plot.right - plot.left));
  setWindow(chartDrag.start + delta, chartDrag.end + delta);
});
for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
  chart.addEventListener(event, () => { chartDrag = null; });
}

refreshButton.addEventListener("click", refreshDashboard);

function calculateReplica(series) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("replica-worker.js", { type: "module" });
    worker.onmessage = (message) => {
      worker.terminate();
      if (message.data.error) reject(new Error(message.data.error));
      else resolve(message.data.rows);
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error("Could not run the replica calculation."));
    };
    worker.postMessage(series);
  });
}

async function downloadOfficialUpdate() {
  const response = await fetch("/api/official-ads", { cache: "no-store", signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("The Philadelphia Fed workbook could not be downloaded.");
  const { readOfficialWorkbook } = await import("./official-workbook.js");
  const snapshot = await readOfficialWorkbook(await response.arrayBuffer());
  if (snapshot.release < release || snapshot.rows.at(-1)[0] < officialRows.at(-1)[0]) {
    throw new Error("The Philadelphia Fed download is older than the displayed release.");
  }
  return snapshot;
}

async function downloadReplicaUpdate() {
  const result = await loadJson("/api/fred");
  const version = JSON.stringify(result.series);
  if (version === lastInputVersion) return { ...result, version, rows: replicaRows, unchanged: true };
  const rows = await calculateReplica(result.series);
  if (!rows.length || result.checkedOn < replicaSnapshot || rows.at(-1)[0] < replicaRows.at(-1)[0]) {
    throw new Error("The FRED download is older than the displayed replica inputs.");
  }
  return { ...result, version, rows, unchanged: false };
}

function sameDailyReadings(current, candidate) {
  if (current.length !== candidate.length) return false;
  return current.every(([day, value, recession], index) => {
    const [newDay, newValue, newRecession] = candidate[index];
    return day === newDay && Math.abs(value - newValue) <= 1e-10 && recession === newRecession;
  });
}

function snapshotCsv(header, rows, snapshotDate) {
  return header + "\n" + rows.map((row) => [...row, snapshotDate].join(",")).join("\n") + "\n";
}

async function saveRefresh(changes) {
  const response = await fetch("/api/save-refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  if (response.status === 409) {
    applySavedIndex(await readSavedIndex());
    lastInputVersion = "";
    rebuildVintageRows();
    if (vintages.length) await reloadVintageView();
    rebuildIndexRows();
    updateOfficialReading();
    updateReplicaReading();
    throw new Error("Another refresh saved newer data. The chart now shows those files. Click Refresh to check again.");
  }
  if (!response.ok) throw new Error("Could not save the CSV files. Showing the last saved readings. Click Refresh to try again.");
  return response.json();
}

async function reloadVintageView() {
  const endBefore = vintageRows.length - 1;
  setupVintages(await loadVintages());
  if (mode === "vintages") {
    const newEnd = windowEnd === endBefore ? vintageRows.length - 1 : windowEnd;
    setWindow(windowStart, newEnd);
  } else if (savedWindows.vintages?.end === endBefore) {
    savedWindows.vintages.end = vintageRows.length - 1;
  }
}

function mergeIndexRows() {
  const officialByDay = new Map(officialRows.map((row) => [row[0], row]));
  const replicaByDay = new Map(replicaRows);
  const firstOfficial = officialRows[0][0];
  const firstReplica = replicaRows[0]?.[0] ?? firstOfficial;
  const first = firstReplica < firstOfficial ? firstReplica : firstOfficial;
  const lastOfficial = officialRows.at(-1)[0];
  const lastReplica = replicaRows.at(-1)?.[0] ?? lastOfficial;
  const last = lastReplica > lastOfficial ? lastReplica : lastOfficial;
  const merged = [];
  for (let time = +readDate(first); time <= +readDate(last); time += oneDay) {
    const day = new Date(time).toISOString().slice(0, 10);
    const report = officialByDay.get(day);
    merged.push([day, report?.[1] ?? null, report?.[2] ?? null, replicaByDay.get(day) ?? null]);
  }
  return merged;
}

function rebuildIndexRows() {
  const indexRange = mode === "index"
    ? { start: windowStart, end: windowEnd } : savedWindows.index;
  const selectedFrom = observations[indexRange.start][0];
  const selectedTo = observations[indexRange.end][0];
  const atLatest = indexRange.end === observations.length - 1;
  const merged = mergeIndexRows();
  observations = merged;
  const start = dayIndex(selectedFrom, merged);
  const end = atLatest ? merged.length - 1 : dayIndex(selectedTo, merged);
  if (mode === "index") setWindow(start, end);
  else {
    savedWindows.index = { start, end };
    renderView();
  }
}

async function refreshDashboard() {
  if (refreshing || !observations.length) return;
  refreshing = true;
  refreshButton.disabled = true;
  refreshButton.textContent = "Checking both sources…";
  const status = byId("refresh-status");
  status.textContent = "Checking FRED inputs and the Philadelphia Fed’s official ADS.";
  try {
    const [fred, philly] = await Promise.allSettled([downloadReplicaUpdate(), downloadOfficialUpdate()]);
    let fredStatus = "FRED check failed. Showing the last available replica.";
    let officialStatus = "Official ADS check failed. Showing the " + formatDate(release) + " release.";
    const replica = fred.status === "fulfilled" ? fred.value : null;
    const official = philly.status === "fulfilled" ? philly.value : null;
    const changes = {};
    if (replica) {
      fredStatus = "Replica readings are unchanged.";
      if (!replica.unchanged && !sameDailyReadings(replicaRows, replica.rows)) {
        changes.replica = {
          tag: savedTags.replica,
          csv: snapshotCsv("date,ads_replica,as_of_date", replica.rows, replica.checkedOn),
        };
      }
    }
    if (official) {
      officialStatus = "Official ADS readings are unchanged.";
      if (!sameDailyReadings(officialRows, official.rows)) {
        changes.official = {
          tag: savedTags.official,
          csv: snapshotCsv("date,ads_index,recession_flag,release_date", official.rows, official.release),
        };
      }
    }

    if (Object.keys(changes).length) {
      const saved = await saveRefresh(changes);
      applySavedIndex(await readSavedIndex());
      if (saved.replica) {
        fredStatus = "Replica saved through " + formatDate(replicaRows.at(-1)[0]) +
          ". Vintage saved for " + formatDate(replicaSnapshot) + ".";
      }
      if (saved.official) officialStatus = "Official ADS saved for the " + formatDate(release) + " release.";
      rebuildVintageRows();
      if (saved.replica && vintages.length) {
        try {
          await reloadVintageView();
        } catch {
          fredStatus += " Reload the page to see the updated vintage.";
        }
      }
      rebuildIndexRows();
      updateOfficialReading();
      updateReplicaReading();
    }
    if (replica) lastInputVersion = replica.version;
    status.textContent = fredStatus + " " + officialStatus;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    refreshing = false;
    refreshButton.disabled = false;
    refreshButton.textContent = "Refresh FRED and official ADS";
  }
}
