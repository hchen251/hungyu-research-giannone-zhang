import { dailyPersistence, measurementParameters } from "./calibration.js";

const oneDay = 86400000;
const stateCount = 4;
const firstFitDay = Date.UTC(1960, 0, 1);
const firstFilterDay = Date.UTC(1959, 9, 1);
const firstOutputDay = Date.UTC(1960, 2, 1);

function parseSeries(csv, code) {
  const data = new Map();
  const lines = csv.trim().split(/\r?\n/);
  if (lines.shift()?.trim().split(",")[1] !== code) throw new Error("Unexpected FRED header for " + code);
  for (const line of lines) {
    const [day, rawValue] = line.split(",");
    const date = Date.parse(day + "T00:00:00Z");
    if (!Number.isFinite(date) || !rawValue || rawValue === ".") continue;
    const value = Number(rawValue);
    if (Number.isFinite(value)) data.set(date, value);
  }
  if (!data.size) throw new Error("FRED returned no data for " + code);
  return data;
}

function measurementRecords(payload) {
  const sources = {};
  for (const code of ["ICSA", "PAYEMS", "INDPRO", "PI", "PCTR", "PCEPI", "CMRMTSPL", "GDPC1"]) {
    sources[code] = parseSeries(payload[code], code);
  }
  const realIncome = new Map();
  for (const [day, income] of sources.PI) {
    const transfers = sources.PCTR.get(day);
    const prices = sources.PCEPI.get(day);
    if (Number.isFinite(transfers) && prices > 0) realIncome.set(day, (income - transfers) / (prices / 100));
  }
  const definitions = [
    { levels: sources.ICSA, periodMonths: 0, state: 1 },
    { levels: sources.PAYEMS, periodMonths: 1, state: 2 },
    { levels: sources.INDPRO, periodMonths: 1, state: 2 },
    { levels: realIncome, periodMonths: 1, state: 2 },
    { levels: sources.CMRMTSPL, periodMonths: 1, state: 2 },
    { levels: sources.GDPC1, periodMonths: 3, state: 3 },
  ];
  const byDay = new Map();
  let lastDay = firstFitDay;
  for (let series = 0; series < definitions.length; series += 1) {
    const definition = definitions[series];
    const values = new Map();
    for (const [day, level] of definition.levels) {
      if (definition.periodMonths === 0) {
        values.set(day, level / 100000);
      } else {
        const date = new Date(day);
        const previous = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - definition.periodMonths, 1);
        const previousLevel = definition.levels.get(previous);
        if (previousLevel > 0 && level > 0) {
          values.set(day, (1200 / definition.periodMonths) * Math.log(level / previousLevel));
        }
      }
    }
    for (const [day, value] of values) {
      const date = new Date(day);
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth();
      const periodEnd = definition.periodMonths === 0 ? day :
        Date.UTC(year, month + definition.periodMonths, 0);
      if (periodEnd < firstFitDay) continue;
      lastDay = Math.max(lastDay, periodEnd);
      const lagDay = definition.periodMonths === 0 ? day - 7 * oneDay :
        Date.UTC(year, month - definition.periodMonths, 1);
      const lag = values.get(lagDay);
      if (!Number.isFinite(lag)) continue;
      if (!byDay.has(periodEnd)) byDay.set(periodEnd, []);
      byDay.get(periodEnd).push({ value, lag, state: definition.state, parameters: measurementParameters[series] });
    }
  }
  return { byDay, lastDay };
}

function transitionFor(day) {
  const date = new Date(day);
  const firstOfMonth = date.getUTCDate() === 1;
  const rho = dailyPersistence;
  return [
    [rho, 0, 0, 0],
    [rho, date.getUTCDay() === 0 ? 0 : 1, 0, 0],
    [rho, 0, firstOfMonth ? 0 : 1, 0],
    [rho, 0, 0, firstOfMonth && date.getUTCMonth() % 3 === 0 ? 0 : 1],
  ];
}

function makeMatrix() {
  return Array.from({ length: stateCount }, () => Array(stateCount).fill(0));
}

function timesTranspose(left, right) {
  const result = makeMatrix();
  for (let row = 0; row < stateCount; row += 1) {
    for (let column = 0; column < stateCount; column += 1) {
      for (let index = 0; index < stateCount; index += 1) {
        result[row][column] += left[row][index] * right[column][index];
      }
    }
  }
  return result;
}

function timesVector(matrix, vector) {
  return matrix.map((row) => row.reduce((total, coefficient, index) => total + coefficient * vector[index], 0));
}

function transpose(matrix) {
  return matrix[0].map((_, column) => matrix.map((row) => row[column]));
}

function predict(transition, mean, covariance) {
  const predictedMean = timesVector(transition, mean);
  const propagatedCovariance = timesTranspose(timesTranspose(transition, transpose(covariance)), transition);
  const innovation = 1 - dailyPersistence ** 2;
  const predictedCovariance = propagatedCovariance.map((row) => row.map((value) => value + innovation));
  const crossCovariance = timesTranspose(covariance, transition);
  return { predictedMean, predictedCovariance, crossCovariance };
}

function update(mean, covariance, observation) {
  const { state, parameters, lag, value } = observation;
  const loading = parameters.factor_loading;
  const modelValue = parameters.intercept + parameters.own_lag_coefficient * lag + loading * mean[state];
  const surprise = value - modelValue;
  const cross = covariance.map((row) => loading * row[state]);
  const variance = loading * cross[state] + parameters.measurement_sd ** 2;
  const updatedMean = mean.map((value, i) => value + cross[i] * surprise / variance);
  const updatedCovariance = covariance.map((row, i) =>
    row.map((value, j) => value - cross[i] * cross[j] / variance));
  return { mean: updatedMean, covariance: updatedCovariance };
}

function inverseTimesVector(matrix, vector) {
  const a = matrix.map((row) => [...row]);
  const eigenvectors = makeMatrix();
  for (let i = 0; i < stateCount; i += 1) eigenvectors[i][i] = 1;

  const scale = Math.max(...a.map((row, i) => Math.abs(row[i])));
  for (let iteration = 0; iteration < 60; iteration += 1) {
    let p = 0;
    let q = 1;
    for (let i = 0; i < stateCount; i += 1) {
      for (let j = i + 1; j < stateCount; j += 1) {
        if (Math.abs(a[i][j]) > Math.abs(a[p][q])) { p = i; q = j; }
      }
    }
    if (Math.abs(a[p][q]) <= scale * 1e-15) break;
    const tau = (a[q][q] - a[p][p]) / (2 * a[p][q]);
    const tangent = (tau < 0 ? -1 : 1) / (Math.abs(tau) + Math.hypot(1, tau));
    const cosine = 1 / Math.hypot(1, tangent);
    const sine = tangent * cosine;
    a[p][p] -= tangent * a[p][q];
    a[q][q] += tangent * a[p][q];
    a[p][q] = a[q][p] = 0;
    for (let i = 0; i < stateCount; i += 1) {
      if (i !== p && i !== q) {
        const previousP = a[i][p];
        const previousQ = a[i][q];
        a[i][p] = a[p][i] = cosine * previousP - sine * previousQ;
        a[i][q] = a[q][i] = sine * previousP + cosine * previousQ;
      }
      const vectorP = eigenvectors[i][p];
      const vectorQ = eigenvectors[i][q];
      eigenvectors[i][p] = cosine * vectorP - sine * vectorQ;
      eigenvectors[i][q] = sine * vectorP + cosine * vectorQ;
    }
  }

  const diagonal = a.map((row, i) => row[i]);
  const cutoff = Math.max(...diagonal.map(Math.abs)) * 1e-12;
  const result = Array(stateCount).fill(0);
  for (let i = 0; i < stateCount; i += 1) {
    if (Math.abs(diagonal[i]) <= cutoff) continue;
    let projection = 0;
    for (let j = 0; j < stateCount; j += 1) projection += eigenvectors[j][i] * vector[j];
    for (let j = 0; j < stateCount; j += 1) result[j] += eigenvectors[j][i] * projection / diagonal[i];
  }
  return result;
}

export function calculateReplica(payload) {
  const { byDay, lastDay } = measurementRecords(payload);
  if (lastDay < firstOutputDay) throw new Error("No usable observations were returned.");
  let mean = Array(stateCount).fill(0);
  let covariance = makeMatrix();
  covariance[0][0] = 1;
  const days = [];
  for (let day = firstFilterDay; day <= lastDay; day += oneDay) {
    const prediction = predict(transitionFor(day), mean, covariance);
    mean = prediction.predictedMean;
    covariance = prediction.predictedCovariance;
    for (const observation of byDay.get(day) ?? []) {
      const next = update(mean, covariance, observation);
      mean = next.mean;
      covariance = next.covariance;
    }
    days.push({ day, mean, ...prediction });
  }

  const result = [];
  let smoothedMean = days[days.length - 1].mean;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const current = days[i];
    const next = days[i + 1];
    if (next) {
      const revision = smoothedMean.map((value, state) => value - next.predictedMean[state]);
      const weightedRevision = inverseTimesVector(next.predictedCovariance, revision);
      const correction = timesVector(next.crossCovariance, weightedRevision);
      smoothedMean = current.mean.map((value, state) => value + correction[state]);
    }
    if (current.day >= firstOutputDay) {
      if (!Number.isFinite(smoothedMean[0])) throw new Error("Replica calculation failed.");
      result.push([new Date(current.day).toISOString().slice(0, 10), smoothedMean[0]]);
    }
  }
  return result.reverse();
}

if (typeof self !== "undefined") {
  self.onmessage = (message) => {
    try {
      self.postMessage({ rows: calculateReplica(message.data) });
    } catch (error) {
      self.postMessage({ error: error.message });
    }
  };
}
