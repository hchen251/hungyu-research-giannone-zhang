import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile
from time import sleep
from typing import NamedTuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from numba import njit
from scipy.optimize import minimize
from scipy.stats import norm


FRED_SERIES = {
    "ICSA": ("U.S. Employment and Training Administration", "Initial Claims",
             "IJC, weekly initial claims"),
    "PAYEMS": ("U.S. Bureau of Labor Statistics", "All Employees, Total Nonfarm",
               "EMP, monthly nonfarm payrolls"),
    "INDPRO": ("Board of Governors of the Federal Reserve System",
               "Industrial Production: Total Index", "IP, monthly industrial production"),
    "PI": ("U.S. Bureau of Economic Analysis", "Personal Income", "RINC, nominal income"),
    "PCTR": ("U.S. Bureau of Economic Analysis", "Personal Current Transfer Receipts",
             "RINC, transfers to subtract"),
    "PCEPI": ("U.S. Bureau of Economic Analysis", "Personal Consumption Expenditures: Chain-type Price Index",
              "RINC, price deflator"),
    "CMRMTSPL": ("Federal Reserve Bank of St. Louis", "Real Manufacturing and Trade Industries Sales",
                 "RSALES, monthly history spliced from HMRMT and CMRMT"),
    "GDPC1": ("U.S. Bureau of Economic Analysis", "Real Gross Domestic Product",
              "RGDP, quarterly real GDP"),
    "W875RX1": ("U.S. Bureau of Economic Analysis", "Real personal income excluding current transfer receipts",
                "RINC cross-check only"),
}
FRED_SERIES_URL = "https://fred.stlouisfed.org/series/"
FRED_CSV_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv?id="
FRED_TABLE_URL = "https://fred.stlouisfed.org/data/"
ALFRED_CSV_URL = "https://alfred.stlouisfed.org/graph/alfredgraph.csv"
INCOME_CROSSCHECK = "W875RX1"
MODEL_SERIES = ("IJC", "EMP", "IP", "RINC", "RSALES", "RGDP")
STATE_NAMES = ("daily_ads", "weekly_sum", "monthly_sum", "quarterly_sum")
DAILY_ADS_STATE = 0
WEEKLY_SUM_STATE = 1
MONTHLY_SUM_STATE = 2
QUARTERLY_SUM_STATE = 3
MEASUREMENT_STATE = (
    WEEKLY_SUM_STATE,
    MONTHLY_SUM_STATE,
    MONTHLY_SUM_STATE,
    MONTHLY_SUM_STATE,
    MONTHLY_SUM_STATE,
    QUARTERLY_SUM_STATE,
)
ANNUALIZATION = {"EMP": 1200, "IP": 1200, "RINC": 1200, "RSALES": 1200, "RGDP": 400}
REFERENCE_PERIOD_DAYS = np.array([7, 30, 30, 30, 30, 91])
SAMPLE_START = pd.Timestamp("1960-01-01")
REPORT_START = pd.Timestamp("1960-03-01")
COVID_START = pd.Timestamp("2020-03-14")
COVID_END = pd.Timestamp("2021-12-31")
COVID_POLICY_CHANGE = pd.Timestamp("2023-09-28")
FILTER_START = pd.Timestamp("1959-10-01")
CLAIMS_PER_MODEL_UNIT = 100_000.0
SATURDAY = 5
SUNDAY = 6


def source_csv_url(code, vintage_date):
    if vintage_date is None:
        return FRED_CSV_URL + code
    query = urlencode({
        "id": code,
        "vintage_date": vintage_date.isoformat(),
        "coed": vintage_date.isoformat(),
    })
    return f"{ALFRED_CSV_URL}?{query}"


def download_source(url, code):
    for attempt in range(3):
        try:
            with urlopen(url, timeout=30) as response:
                return response.read()
        except (URLError, TimeoutError) as exc:
            retryable = not isinstance(exc, HTTPError) or exc.code in {429, 500, 502, 503, 504}
            if not retryable or attempt == 2:
                raise RuntimeError(f"Data download failed for {code} ({url}): {exc}") from exc
            sleep(2 ** attempt)


def download_current_fred_table(code, output_file):
    url = FRED_TABLE_URL + code
    html = download_source(url, code).decode("utf-8-sig")
    table_pattern = (
        r"<th\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*</th>\s*"
        r"<td\b[^>]*>\s*([-\d.,]+)\s*</td>"
    )
    rows = re.findall(table_pattern, html, re.IGNORECASE)
    extra_pattern = r'<div[^>]*id=["\x27]extra-rows["\x27][^>]*>(.*?)</div>'
    extra_rows = re.search(extra_pattern, html, re.IGNORECASE | re.DOTALL)
    if extra_rows:
        rows.extend(re.findall(r"#(\d{4}-\d{2}-\d{2})\|\s*([-\d.,]+)", extra_rows.group(1)))
    if not rows or len(rows) == 1000:
        raise ValueError(f"FRED did not return a complete data table for {code}")

    lines = [f"observation_date,{code}"]
    for day, value in rows:
        lines.append(f"{day},{value.replace(',', '')}")
    output_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
    series, _ = read_fred(output_file.parent, code)
    first_expected_dates = {"ICSA": "1967-01-07", "CMRMTSPL": "1967-01-01"}
    first_expected = pd.Timestamp(first_expected_dates.get(code, "1959-01-01"))
    if series.first_valid_index() is None or series.first_valid_index() > first_expected:
        raise ValueError(f"The FRED data table for {code} does not contain the required history")
    return url


def fetch_fred(code, raw_dir, vintage_date):
    url = source_csv_url(code, vintage_date)
    output_file = raw_dir / f"{code}.csv"
    try:
        output_file.write_bytes(download_source(url, code))
    except RuntimeError:
        if vintage_date is not None:
            raise
        return download_current_fred_table(code, output_file)
    return url


def read_fred(raw_dir, code):
    file = raw_dir / f"{code}.csv"
    if not file.is_file():
        raise FileNotFoundError(f"Missing {file}. Pass --download or supply FRED CSVs with --raw.")
    frame = pd.read_csv(file, na_values=".")
    if len(frame.columns) != 2 or frame.columns[0] not in {"DATE", "observation_date"}:
        raise ValueError(f"Expected a date column and one {code} column in {file}")

    value_column = frame.columns[1]
    vintage_date = None
    if value_column != code:
        prefix = f"{code}_"
        if not value_column.startswith(prefix):
            raise ValueError(f"Expected {code} observations in {file}")
        vintage_label = value_column[len(prefix):]
        if len(vintage_label) != 8 or not vintage_label.isascii() or not vintage_label.isdigit():
            raise ValueError(f"Invalid ALFRED vintage in {file}")
        vintage_date = date.fromisoformat(vintage_label)

    dates = pd.DatetimeIndex(pd.to_datetime(frame.iloc[:, 0], format="%Y-%m-%d", errors="raise"))
    values = pd.to_numeric(frame[value_column], errors="raise")
    series = pd.Series(values.to_numpy(float), index=dates, name=code).sort_index()
    if dates.hasnans or not series.index.is_unique or np.isinf(series).any():
        raise ValueError(f"Invalid FRED data in {file}")
    available_values = series.dropna()
    if code != INCOME_CROSSCHECK and available_values.empty:
        raise ValueError(f"No observations available for required input {code} in {file}")
    if vintage_date and (available_values.index > pd.Timestamp(vintage_date)).any():
        raise ValueError(f"Observation dated after the ALFRED vintage in {file}")
    return series, vintage_date


def read_snapshot(raw_dir):
    fred = {}
    vintage_dates = set()
    for code in FRED_SERIES:
        if code == INCOME_CROSSCHECK and not (raw_dir / f"{code}.csv").is_file():
            continue
        series, vintage_date = read_fred(raw_dir, code)
        fred[code] = series
        vintage_dates.add(vintage_date)
    if len(vintage_dates) != 1:
        raise ValueError(f"Use a single vintage for all source CSVs in {raw_dir}")
    return fred, vintage_dates.pop()


def fred_sources(fred, raw_dir, retrieved_on, vintage_date, retrieval_urls=None):
    citations = []
    database = "FRED" if vintage_date is None else "ALFRED"
    for code in fred:
        agency, title, role = FRED_SERIES[code]
        series = fred[code].dropna()
        citation = (
            f'{agency}, "{title}" [{code}], retrieved from {database}, '
            f'Federal Reserve Bank of St. Louis, {FRED_SERIES_URL}{code}'
        )
        if vintage_date:
            citation += f", vintage {vintage_date.isoformat()}"
        if retrieved_on:
            citation += f", {retrieved_on}"
        citations.append({
            "code": code,
            "role": role,
            "citation": citation,
            "series_url": FRED_SERIES_URL + code,
            "csv_url": source_csv_url(code, vintage_date),
            "retrieval_url": retrieval_urls.get(code) if retrieval_urls is not None else None,
            "vintage_date": vintage_date,
            "fetched_on_by_this_run": retrieved_on,
            "first_observation": series.index.min().date(),
            "last_observation": series.index.max().date(),
            "sha256": sha256((raw_dir / f"{code}.csv").read_bytes()).hexdigest(),
        })
    return pd.DataFrame(citations)


def load_inputs(raw_dir, download, requested_vintage):
    if not download:
        fred, vintage_date = read_snapshot(raw_dir)
        sources = fred_sources(fred, raw_dir, None, vintage_date)
        return fred, sources, vintage_date

    raw_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=raw_dir, prefix="fred_download_") as folder:
        download_directory = Path(folder)
        with ThreadPoolExecutor(max_workers=6) as pool:
            download_tasks = {}
            for code in FRED_SERIES:
                download_tasks[code] = pool.submit(fetch_fred, code, download_directory, requested_vintage)
            retrieval_urls = {code: task.result() for code, task in download_tasks.items()}
        fred, vintage_date = read_snapshot(download_directory)
        if vintage_date != requested_vintage:
            raise ValueError("Downloaded data do not match the requested FRED or ALFRED snapshot")
        retrieved_on = datetime.now(ZoneInfo("America/New_York")).date().isoformat()
        sources = fred_sources(fred, download_directory, retrieved_on, vintage_date, retrieval_urls)
        for code in FRED_SERIES:
            file_name = f"{code}.csv"
            downloaded_file = download_directory / file_name
            downloaded_file.replace(raw_dir / file_name)
    return fred, sources, vintage_date


def prepare_inputs(fred, as_of_date):
    nominal_personal_income = fred["PI"]
    personal_current_transfers = fred["PCTR"]
    personal_consumption_price_index = fred["PCEPI"]
    nominal_income_excluding_transfers = nominal_personal_income - personal_current_transfers
    price_index_as_ratio = personal_consumption_price_index / 100.0
    real_income = nominal_income_excluding_transfers / price_index_as_ratio
    levels_by_series = {
        "IJC": fred["ICSA"],
        "EMP": fred["PAYEMS"],
        "IP": fred["INDPRO"],
        "RINC": real_income,
        "RSALES": fred["CMRMTSPL"],
        "RGDP": fred["GDPC1"],
    }
    frequency_by_series = {
        "IJC": "W-SAT",
        "EMP": "M",
        "IP": "M",
        "RINC": "M",
        "RSALES": "M",
        "RGDP": "Q-DEC",
    }

    input_records = []
    for series_name, source_levels in levels_by_series.items():
        frequency = frequency_by_series[series_name]
        source_periods = source_levels.index.to_period(frequency)
        all_periods = pd.period_range(source_periods.min(), source_periods.max(), freq=frequency)
        levels_with_period_labels = source_levels.set_axis(source_periods)
        period_levels = levels_with_period_labels.reindex(all_periods)
        period_end_times = all_periods.to_timestamp(how="end")
        period_ends = period_end_times.normalize()

        if series_name == "IJC":
            claims_dates_are_saturdays = source_levels.index.dayofweek == SATURDAY
            if not claims_dates_are_saturdays.all():
                raise ValueError("FRED initial claims must be dated on Saturdays")
            measurement = period_levels / CLAIMS_PER_MODEL_UNIT
            fred_dates = period_ends
        else:
            if period_levels.le(0.0).any():
                raise ValueError(f"{series_name} must have positive levels for log growth")
            previous_period_level = period_levels.shift(1)
            growth_ratio = period_levels / previous_period_level
            log_growth_rate = np.log(growth_ratio)
            annualization_factor = ANNUALIZATION[series_name]
            measurement = annualization_factor * log_growth_rate
            fred_dates = all_periods.to_timestamp(how="start")

        previous_period_measurement = measurement.shift(1)
        records_for_series = pd.DataFrame({
            "series": series_name,
            "fred_date": fred_dates,
            "period_end": period_ends,
            "level": period_levels.to_numpy(),
            "value": measurement.to_numpy(),
            "previous_period_value": previous_period_measurement.to_numpy(),
        })
        in_sample = records_for_series.period_end.between(SAMPLE_START, as_of_date)
        input_records.append(records_for_series.loc[in_sample])

    observation_records = pd.concat(input_records, ignore_index=True)
    return observation_records, real_income


def covid_mask(records):
    excluded_from_fit = pd.Series(False, index=records.index)
    counts_by_series = []
    for series_name, series_records in records.groupby("series", sort=False):
        pre_covid = series_records.loc[series_records.period_end.lt(COVID_START)]
        pre_covid = pre_covid.dropna(subset=["value", "previous_period_value"])
        regression_inputs = np.column_stack((
            np.ones(len(pre_covid)),
            pre_covid.previous_period_value,
        ))
        intercept, lag_coefficient = np.linalg.lstsq(
            regression_inputs, pre_covid.value, rcond=None
        )[0]
        residual = (
            series_records.value
            - intercept
            - lag_coefficient * series_records.previous_period_value
        )
        reference_residual = residual.loc[pre_covid.index]
        reference_median = reference_residual.median()
        median_absolute_deviation = (reference_residual - reference_median).abs().median()
        robust_standard_deviation = 1.4826 * median_absolute_deviation
        is_covid_period = series_records.period_end.between(COVID_START, COVID_END)
        is_extreme = (residual - reference_median).abs().gt(6 * robust_standard_deviation)
        flagged = is_covid_period & is_extreme

        previous_period_was_flagged = flagged.shift(1, fill_value=False)
        has_current_measurement = series_records.value.notna()
        uses_flagged_lag = previous_period_was_flagged & has_current_measurement
        excluded_only_for_lag = uses_flagged_lag & ~flagged
        excluded_from_fit.loc[series_records.index] = flagged | uses_flagged_lag
        counts_by_series.append({
            "series": series_name,
            "extreme_equations": int(flagged.sum()),
            "additional_lag_equations": int(excluded_only_for_lag.sum()),
        })
    return excluded_from_fit, counts_by_series


def observation_panel(records, calendar_dates, value_column):
    panel = records.pivot(index="period_end", columns="series", values=value_column)
    panel = panel.reindex(index=calendar_dates, columns=list(MODEL_SERIES))
    return np.ascontiguousarray(panel, dtype=float)


def calendar_carry_forward(calendar_dates):
    is_week_start = calendar_dates.dayofweek == SUNDAY
    is_month_start = calendar_dates.day == 1
    is_quarter_start_month = calendar_dates.month.isin([1, 4, 7, 10])
    is_quarter_start = is_month_start & is_quarter_start_month

    carry_forward = np.zeros((len(calendar_dates), len(STATE_NAMES)))
    carry_forward[:, WEEKLY_SUM_STATE] = ~is_week_start
    carry_forward[:, MONTHLY_SUM_STATE] = ~is_month_start
    carry_forward[:, QUARTERLY_SUM_STATE] = ~is_quarter_start
    return carry_forward


@njit
def state_transition_matrix(daily_persistence, carry_forward):
    transition = np.zeros((len(STATE_NAMES), len(STATE_NAMES)))

    transition[DAILY_ADS_STATE, DAILY_ADS_STATE] = daily_persistence

    for sum_state in (WEEKLY_SUM_STATE, MONTHLY_SUM_STATE, QUARTERLY_SUM_STATE):
        transition[sum_state, DAILY_ADS_STATE] = daily_persistence
        transition[sum_state, sum_state] = carry_forward[sum_state]

    return transition


@njit
def state_shock_variance(daily_persistence):
    persistence_squared = daily_persistence * daily_persistence
    return 1.0 - persistence_squared


@njit
def state_innovation_covariance(daily_persistence):
    shock_variance = state_shock_variance(daily_persistence)
    shock_loadings = np.ones(len(STATE_NAMES))
    shared_shock_pattern = np.outer(shock_loadings, shock_loadings)
    return shock_variance * shared_shock_pattern


@njit
def predict_one_day(previous_mean, previous_covariance, transition, innovation_covariance):
    predicted_mean = transition @ previous_mean
    propagated_covariance = transition @ previous_covariance @ transition.T
    predicted_covariance = propagated_covariance + innovation_covariance
    return predicted_mean, predicted_covariance


class ModelParameters(NamedTuple):
    daily_persistence: float
    intercepts: np.ndarray
    factor_loadings: np.ndarray
    own_lag_coefficients: np.ndarray
    measurement_variances: np.ndarray


class FilterResult(NamedTuple):
    negative_log_likelihood: float
    predicted_means: np.ndarray
    predicted_covariances: np.ndarray
    filtered_means: np.ndarray
    filtered_covariances: np.ndarray


@njit
def kalman_filter(
    carry_forward_flags,
    observations,
    previous_values,
    parameters,
    save_moments=False,
):
    number_of_days, number_of_series = observations.shape
    number_of_states = len(STATE_NAMES)
    number_of_saved_days = 0
    if save_moments:
        number_of_saved_days = number_of_days

    predicted_means = np.empty((number_of_saved_days, number_of_states))
    predicted_covariances = np.empty(
        (number_of_saved_days, number_of_states, number_of_states)
    )
    filtered_means = np.empty((number_of_saved_days, number_of_states))
    filtered_covariances = np.empty(
        (number_of_saved_days, number_of_states, number_of_states)
    )

    filtered_mean = np.zeros(number_of_states)
    filtered_covariance = np.zeros((number_of_states, number_of_states))
    filtered_covariance[DAILY_ADS_STATE, DAILY_ADS_STATE] = 1.0

    daily_persistence = parameters.daily_persistence
    innovation_covariance = state_innovation_covariance(daily_persistence)

    observation_matrix = np.zeros((number_of_series, number_of_states))
    for series_index in range(number_of_series):
        sum_state = MEASUREMENT_STATE[series_index]
        observation_matrix[series_index, sum_state] = parameters.factor_loadings[series_index]

    log_two_pi = np.log(2.0 * np.pi)
    negative_log_likelihood = 0.0

    for day_index in range(number_of_days):
        transition = state_transition_matrix(daily_persistence, carry_forward_flags[day_index])
        predicted_mean, predicted_covariance = predict_one_day(
            filtered_mean, filtered_covariance, transition, innovation_covariance
        )

        if save_moments:
            predicted_means[day_index] = predicted_mean
            predicted_covariances[day_index] = predicted_covariance

        filtered_mean = predicted_mean
        filtered_covariance = predicted_covariance
        for series_index in range(number_of_series):
            actual_value = observations[day_index, series_index]
            lagged_value = previous_values[day_index, series_index]
            if not np.isfinite(actual_value) or not np.isfinite(lagged_value):
                continue

            observation_row = observation_matrix[series_index]
            intercept = parameters.intercepts[series_index]
            lag_coefficient = parameters.own_lag_coefficients[series_index]
            own_lag_contribution = lag_coefficient * lagged_value
            period_ads_contribution = observation_row @ filtered_mean
            predicted_measurement = intercept + own_lag_contribution + period_ads_contribution
            measurement_error = actual_value - predicted_measurement

            state_measurement_covariance = filtered_covariance @ observation_row
            measurement_noise_variance = parameters.measurement_variances[series_index]
            variance_from_state = observation_row @ state_measurement_covariance
            measurement_error_variance = variance_from_state + measurement_noise_variance
            if measurement_error_variance <= 0.0 or not np.isfinite(measurement_error_variance):
                return FilterResult(
                    np.inf, predicted_means, predicted_covariances,
                    filtered_means, filtered_covariances,
                )

            kalman_gain = state_measurement_covariance / measurement_error_variance
            filtered_mean = filtered_mean + kalman_gain * measurement_error
            covariance_reduction = np.outer(
                state_measurement_covariance, state_measurement_covariance
            ) / measurement_error_variance
            filtered_covariance = filtered_covariance - covariance_reduction

            squared_error = measurement_error ** 2
            standardized_squared_error = squared_error / measurement_error_variance
            log_error_variance = np.log(measurement_error_variance)
            observation_negative_log_likelihood = 0.5 * (
                log_two_pi + log_error_variance + standardized_squared_error
            )
            negative_log_likelihood = negative_log_likelihood + observation_negative_log_likelihood

        if save_moments:
            filtered_means[day_index] = filtered_mean
            filtered_covariances[day_index] = filtered_covariance

    return FilterResult(
        negative_log_likelihood, predicted_means, predicted_covariances,
        filtered_means, filtered_covariances,
    )


def unpack_parameters(optimizer_parameters):
    number_of_series = len(MODEL_SERIES)
    intercept_start = 1
    loading_start = intercept_start + number_of_series
    lag_start = loading_start + number_of_series
    noise_start = lag_start + number_of_series

    persistence_coordinate = optimizer_parameters[0]
    intercepts = optimizer_parameters[intercept_start:loading_start]
    loading_coordinates = optimizer_parameters[loading_start:lag_start]
    lag_coordinates = optimizer_parameters[lag_start:noise_start]
    log_standard_deviations = optimizer_parameters[noise_start:]

    daily_persistence = np.tanh(persistence_coordinate)
    factor_loadings = loading_coordinates / REFERENCE_PERIOD_DAYS
    own_lag_coefficients = np.tanh(lag_coordinates)
    measurement_standard_deviations = np.exp(log_standard_deviations)
    measurement_variances = measurement_standard_deviations ** 2
    return ModelParameters(
        daily_persistence,
        intercepts,
        factor_loadings,
        own_lag_coefficients,
        measurement_variances,
    )


def fit_model(carry_forward_flags, observations, previous_values):
    measurement_count = np.isfinite(observations).sum()

    def average_negative_log_likelihood(optimizer_parameters):
        if not np.isfinite(optimizer_parameters).all():
            return np.inf

        with np.errstate(over="ignore", under="ignore"):
            parameters = unpack_parameters(optimizer_parameters)
        if abs(parameters.daily_persistence) >= 1:
            return np.inf
        if np.any(np.abs(parameters.own_lag_coefficients) >= 1):
            return np.inf
        if not np.isfinite(parameters.measurement_variances).all():
            return np.inf
        if np.any(parameters.measurement_variances <= 0):
            return np.inf

        result = kalman_filter(carry_forward_flags, observations, previous_values, parameters)
        loss = result.negative_log_likelihood / measurement_count
        if not np.isfinite(loss):
            return np.inf
        return loss

    number_of_series = len(MODEL_SERIES)
    starting_intercepts = np.empty(number_of_series)
    starting_lag_coefficients = np.empty(number_of_series)
    residual_standard_deviations = np.empty(number_of_series)
    for series_index in range(number_of_series):
        valid_rows = np.isfinite(observations[:, series_index])
        observations_for_series = observations[valid_rows, series_index]
        previous_values_for_series = previous_values[valid_rows, series_index]
        regression_inputs = np.column_stack((
            np.ones(valid_rows.sum()),
            previous_values_for_series,
        ))
        regression_result = np.linalg.lstsq(
            regression_inputs, observations_for_series, rcond=None
        )
        intercept, lag_coefficient = regression_result[0]
        starting_intercepts[series_index] = intercept
        starting_lag_coefficients[series_index] = lag_coefficient
        lag_contribution = lag_coefficient * previous_values_for_series
        residuals = observations_for_series - intercept - lag_contribution
        residual_standard_deviations[series_index] = residuals.std()

    starting_lag_coefficients = np.clip(starting_lag_coefficients, -0.99, 0.99)
    starting_loading_signs = np.array([-1.0, 1.0, 1.0, 1.0, 1.0, 1.0])

    starting_points = (
        (0.95, 0.30),
        (0.985, 0.65),
        (0.65, 0.30),
    )
    converged_fits = []
    for starting_persistence, starting_loading_scale in starting_points:
        starting_loadings = (
            starting_loading_signs * residual_standard_deviations * starting_loading_scale
        )
        starting_persistence_coordinate = np.arctanh(starting_persistence)
        starting_lag_coordinates = np.arctanh(starting_lag_coefficients)
        starting_measurement_standard_deviations = residual_standard_deviations * 0.8
        starting_log_standard_deviations = np.log(starting_measurement_standard_deviations)
        starting_coordinates = np.concatenate((
            [starting_persistence_coordinate],
            starting_intercepts,
            starting_loadings,
            starting_lag_coordinates,
            starting_log_standard_deviations,
        ))
        result = minimize(
            average_negative_log_likelihood,
            starting_coordinates,
            method="BFGS",
            jac="3-point",
            options={"gtol": 4e-7, "maxiter": 600},
        )
        max_gradient = np.linalg.norm(result.jac, ord=np.inf)
        print(
            f"BFGS initial persistence {starting_persistence:g}, "
            f"loss {result.fun:.10f}, iterations {result.nit}, "
            f"maximum gradient {max_gradient:.2g}: {result.message}",
            flush=True,
        )
        if np.isfinite(result.fun) and max_gradient <= 1e-5:
            converged_fits.append(result)

    if not converged_fits:
        raise RuntimeError("None of the BFGS starts converged to a finite solution")
    best_fit = converged_fits[0]
    for fitted_result in converged_fits[1:]:
        if fitted_result.fun < best_fit.fun:
            best_fit = fitted_result
    parameters = unpack_parameters(best_fit.x)

    gdp_series_index = MODEL_SERIES.index("RGDP")
    gdp_loading = parameters.factor_loadings[gdp_series_index]
    if gdp_loading < 0:
        parameters = ModelParameters(
            parameters.daily_persistence,
            parameters.intercepts,
            -parameters.factor_loadings,
            parameters.own_lag_coefficients,
            parameters.measurement_variances,
        )
    return parameters, best_fit, int(measurement_count)


def smooth_daily_ads(carry_forward_flags, daily_persistence, filter_result):
    predicted_means = filter_result.predicted_means
    predicted_covariances = filter_result.predicted_covariances
    filtered_means = filter_result.filtered_means
    filtered_covariances = filter_result.filtered_covariances

    smoothed_means = filtered_means.copy()
    smoothed_covariances = filtered_covariances.copy()

    for day_index in range(len(smoothed_means) - 2, -1, -1):
        next_day_index = day_index + 1
        next_transition = state_transition_matrix(
            daily_persistence,
            carry_forward_flags[next_day_index],
        )
        predicted_next_covariance = predicted_covariances[next_day_index]
        inverse_on_state_support = np.linalg.pinv(
            predicted_next_covariance,
            hermitian=True,
            rtol=1e-12,
        )
        cross_covariance = filtered_covariances[day_index] @ next_transition.T
        smoothing_gain = cross_covariance @ inverse_on_state_support

        next_mean_revision = smoothed_means[next_day_index] - predicted_means[next_day_index]
        next_covariance_revision = (
            smoothed_covariances[next_day_index] - predicted_next_covariance
        )
        mean_correction = smoothing_gain @ next_mean_revision
        covariance_correction = smoothing_gain @ next_covariance_revision @ smoothing_gain.T
        smoothed_means[day_index] = filtered_means[day_index] + mean_correction
        smoothed_covariances[day_index] = filtered_covariances[day_index] + covariance_correction

    daily_ads = smoothed_means[:, DAILY_ADS_STATE]
    daily_variance = smoothed_covariances[:, DAILY_ADS_STATE, DAILY_ADS_STATE]
    return daily_ads, daily_variance


def add_interval(frame, estimate_column):
    interval_width = norm.ppf(0.975) * frame["conditional_sd"]
    frame["lower_95"] = frame[estimate_column] - interval_width
    frame["upper_95"] = frame[estimate_column] + interval_width


def read_benchmark(file):
    frame = pd.read_excel(file).iloc[:, :3]
    frame.columns = ["date", "official_ads", "recession_flag"]
    date_labels = frame["date"].astype(str)
    normalized_date_labels = date_labels.str.replace(":", "-")
    frame["date"] = pd.to_datetime(normalized_date_labels, format="%Y-%m-%d", errors="coerce")
    return frame.dropna(subset=["date", "official_ads"])


def comparisons(daily):
    first_date = daily["date"].min()
    last_date = daily["date"].max()
    periods = (
        ("Entire overlap", first_date, last_date),
        ("Through 2019", first_date, pd.Timestamp("2019-12-31")),
        ("2020–21", pd.Timestamp("2020-01-01"), pd.Timestamp("2021-12-31")),
        ("2022 onward", pd.Timestamp("2022-01-01"), last_date),
    )
    result = {}
    for label, start, end in periods:
        dates_in_period = daily["date"].between(start, end)
        estimates_in_period = daily.loc[dates_in_period].dropna(subset=["official_ads"])
        if len(estimates_in_period) < 2:
            continue
        replica = estimates_in_period["ads_replica"]
        official = estimates_in_period["official_ads"]
        error = replica - official
        mean_squared_error = np.mean(error ** 2)
        result[label] = {
            "n": int(len(estimates_in_period)),
            "correlation": float(replica.corr(official)),
            "rmse": float(np.sqrt(mean_squared_error)),
            "mae": float(error.abs().mean()),
        }
    return result


def write_final_filtered_state(output_directory, as_of_date, last_date, parameters, filter_result):
    final_state = {
        "state_names": list(STATE_NAMES),
        "as_of_date": as_of_date.date().isoformat(),
        "last_observation_date": last_date.date().isoformat(),
        "daily_persistence": float(parameters.daily_persistence),
        "filtered_mean": filter_result.filtered_means[-1].tolist(),
        "filtered_covariance": filter_result.filtered_covariances[-1].tolist(),
    }
    output_file = output_directory / "final_filtered_state.json"
    output_file.write_text(json.dumps(final_state, indent=2) + "\n", encoding="utf-8")


def load_run_snapshot(args):
    today_in_eastern_time = datetime.now(ZoneInfo("America/New_York")).date()
    requested_date = args.as_of
    if requested_date is not None and requested_date > today_in_eastern_time:
        raise ValueError("--as-of must be today or an earlier date")

    requested_vintage = None
    if args.download and requested_date is not None and requested_date < today_in_eastern_time:
        requested_vintage = requested_date

    fred, sources, vintage_date = load_inputs(args.raw, args.download, requested_vintage)
    if vintage_date is not None and requested_date is not None and requested_date != vintage_date:
        raise ValueError(
            f"The ALFRED CSV vintage is {vintage_date}. Use that --as-of date or omit it."
        )

    if requested_date is not None:
        as_of_date = pd.Timestamp(requested_date)
    elif vintage_date is not None:
        as_of_date = pd.Timestamp(vintage_date)
    else:
        as_of_date = pd.Timestamp(today_in_eastern_time)

    if vintage_date is not None:
        input_mode = "alfred_vintage"
    elif args.download:
        input_mode = "current_fred_download"
    else:
        input_mode = "local_csv_release_dates_unverified"

    return fred, sources, vintage_date, as_of_date, input_mode


def mark_observations_for_estimation(records, usable_measurements, vintage_date, as_of_date):
    uses_pre_covid_sample = (
        vintage_date is not None and COVID_START <= as_of_date < COVID_POLICY_CHANGE
    )
    if uses_pre_covid_sample:
        excluded_from_fit = records["period_end"].ge(COVID_START)
        covid_policy = "pre_covid_parameter_sample"
        covid_counts = []
    else:
        excluded_from_fit, covid_counts = covid_mask(records)
        covid_policy = "residual_screen_for_extreme_observations"
    records["used_for_smoother"] = usable_measurements
    records["used_for_fit"] = usable_measurements & ~excluded_from_fit
    return covid_policy, covid_counts


def measurement_parameters_in_original_units(parameters, series_means, series_standard_deviations):
    intercepts_in_original_units = series_standard_deviations * parameters.intercepts
    correction_for_centering = series_means * (1 - parameters.own_lag_coefficients)
    intercepts = intercepts_in_original_units + correction_for_centering
    factor_loadings = series_standard_deviations * parameters.factor_loadings
    standardized_measurement_sd = np.sqrt(parameters.measurement_variances)
    measurement_sd = series_standard_deviations * standardized_measurement_sd
    return pd.DataFrame({
        "series": MODEL_SERIES,
        "intercept": intercepts,
        "factor_loading": factor_loadings,
        "own_lag_coefficient": parameters.own_lag_coefficients,
        "measurement_sd": measurement_sd,
    })


def compare_real_income(real_income, published_real_income, as_of_date):
    income_crosscheck = real_income.rename("rinc_constructed").to_frame()
    income_crosscheck[INCOME_CROSSCHECK] = published_real_income
    income_crosscheck = income_crosscheck.dropna()
    income_crosscheck["difference"] = (
        income_crosscheck["rinc_constructed"] - income_crosscheck[INCOME_CROSSCHECK]
    )
    income_periods = income_crosscheck.index.to_period("M")
    income_period_end_times = income_periods.to_timestamp(how="end")
    income_period_ends = income_period_end_times.normalize()
    return income_crosscheck.loc[income_period_ends <= as_of_date]


def run(args):
    fred, sources, vintage_date, as_of_date, input_mode = load_run_snapshot(args)
    records, real_income = prepare_inputs(fred, as_of_date)
    has_measurement = records["value"].notna()
    has_previous_measurement = records["previous_period_value"].notna()
    usable_measurements = has_measurement & has_previous_measurement
    last_date = records.loc[has_measurement, "period_end"].max()
    if not usable_measurements.any() or pd.isna(last_date) or last_date < REPORT_START:
        raise ValueError("No usable data in the requested sample")

    args.output.mkdir(parents=True, exist_ok=True)
    calendar_dates = pd.date_range(FILTER_START, last_date)
    carry_forward_flags = calendar_carry_forward(calendar_dates)
    covid_policy, covid_counts = mark_observations_for_estimation(
        records, usable_measurements, vintage_date, as_of_date
    )

    final_measurements = records["value"].where(records["used_for_smoother"])
    fitting_measurements = records["value"].where(records["used_for_fit"])
    all_observations = observation_panel(
        records.assign(value=final_measurements), calendar_dates, "value"
    )
    fit_observations = observation_panel(
        records.assign(value=fitting_measurements), calendar_dates, "value"
    )
    previous_values = observation_panel(records, calendar_dates, "previous_period_value")

    fit_count_by_series = np.isfinite(fit_observations).sum(axis=0)
    if (fit_count_by_series < 25).any():
        raise ValueError("All six series need at least 25 valid estimation observations")
    series_means = np.nanmean(fit_observations, axis=0)
    series_standard_deviations = np.nanstd(fit_observations, axis=0)
    if (series_standard_deviations <= 0).any():
        raise ValueError("Each series must vary over the estimation sample")

    centered_all_observations = all_observations - series_means
    centered_fit_observations = fit_observations - series_means
    centered_previous_values = previous_values - series_means
    standardized_all_observations = centered_all_observations / series_standard_deviations
    standardized_fit_observations = centered_fit_observations / series_standard_deviations
    standardized_previous_values = centered_previous_values / series_standard_deviations

    parameters, optimum, fit_count = fit_model(
        carry_forward_flags,
        standardized_fit_observations,
        standardized_previous_values,
    )

    filter_result = kalman_filter(
        carry_forward_flags,
        standardized_all_observations,
        standardized_previous_values,
        parameters,
        save_moments=True,
    )
    if not np.isfinite(filter_result.negative_log_likelihood):
        raise RuntimeError("Kalman filtering failed on the full observation set")

    daily_persistence = parameters.daily_persistence
    daily_estimates, conditional_variances = smooth_daily_ads(
        carry_forward_flags,
        daily_persistence,
        filter_result,
    )
    if conditional_variances.min() < -1e-8:
        raise ArithmeticError("Negative Kalman smoother variance")

    nonnegative_conditional_variances = np.maximum(conditional_variances, 0.0)
    conditional_standard_deviations = np.sqrt(nonnegative_conditional_variances)
    daily = pd.DataFrame({
        "date": calendar_dates,
        "ads_replica": daily_estimates,
        "conditional_sd": conditional_standard_deviations,
    })
    daily = daily.loc[daily.date >= REPORT_START].copy()
    add_interval(daily, "ads_replica")

    benchmark_results = {}
    if args.benchmark:
        benchmark = read_benchmark(args.benchmark)
        daily = daily.merge(benchmark, on="date", how="left", validate="1:1")
        daily["replica_minus_official"] = daily.ads_replica - daily.official_ads
        benchmark_results = comparisons(daily)

    measurement_parameters = measurement_parameters_in_original_units(
        parameters,
        series_means,
        series_standard_deviations,
    )
    available_levels = records.dropna(subset=["level"])
    levels_by_series = available_levels.groupby("series", sort=False)
    latest_inputs = levels_by_series.tail(1)
    latest_inputs = latest_inputs[["series", "fred_date", "period_end", "level", "value"]]

    published_real_income = fred.get(INCOME_CROSSCHECK, pd.Series(dtype=float))
    income_crosscheck = compare_real_income(real_income, published_real_income, as_of_date)

    outputs = {
        "daily_ads": daily,
        "observations": records,
        "latest_inputs": latest_inputs,
        "parameters": measurement_parameters,
        "income_crosscheck": income_crosscheck,
        "sources": sources,
    }
    for filename, frame in outputs.items():
        frame.to_csv(
            args.output / f"{filename}.csv",
            index=filename == "income_crosscheck",
            index_label="fred_date",
            date_format="%Y-%m-%d",
        )

    likelihood_units_adjustment = np.dot(
        fit_count_by_series,
        np.log(series_standard_deviations),
    )
    fit_negative_log_likelihood = optimum.fun * fit_count + likelihood_units_adjustment
    if daily_persistence == 0:
        mean_reversion_half_life_days = 0.0
    else:
        mean_reversion_half_life_days = -np.log(2) / np.log(abs(daily_persistence))

    metadata = {
        "as_of": as_of_date.date().isoformat(),
        "input_mode": input_mode,
        "alfred_vintage_date": vintage_date.isoformat() if vintage_date else None,
        "last_source_period_end": last_date.date().isoformat(),
        "latest_ads": float(daily_estimates[-1]),
        "latest_conditional_sd": float(conditional_standard_deviations[-1]),
        "fit_sample_start": SAMPLE_START.date().isoformat(),
        "index_output_start": REPORT_START.date().isoformat(),
        "daily_ar_coefficient": float(daily_persistence),
        "daily_innovation_sd": float(np.sqrt(state_shock_variance(daily_persistence))),
        "mean_reversion_half_life_days": float(mean_reversion_half_life_days),
        "equation_observations_in_fit": fit_count,
        "equation_observations_in_smoother": int(records["used_for_smoother"].sum()),
        "optimization_success": bool(optimum.success),
        "maximum_absolute_bfgs_gradient": float(np.linalg.norm(optimum.jac, ord=np.inf)),
        "fit_negative_log_likelihood_in_model_units": float(fit_negative_log_likelihood),
        "covid_fit_policy": covid_policy,
        "covid_fit_omissions": covid_counts,
        "benchmark": benchmark_results,
    }
    (args.output / "run.json").write_text(
        json.dumps(metadata, indent=2) + "\n",
        encoding="utf-8",
    )
    write_final_filtered_state(
        args.output,
        as_of_date,
        last_date,
        parameters,
        filter_result,
    )
    print(json.dumps(metadata, indent=2), flush=True)


def main():
    parser = argparse.ArgumentParser(
        description='Calculate the daily ADS index from FRED data.',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--raw", type=Path, default=Path("data/fred"))
    parser.add_argument("--output", type=Path, default=Path("results"))
    parser.add_argument(
        "--as-of",
        type=date.fromisoformat,
        help=("Snapshot date, YYYY-MM-DD. With --download, a past date selects an ALFRED vintage. "
              "With ordinary local FRED CSVs, it only limits observation period ends."),
    )
    parser.add_argument(
        "--download",
        action="store_true",
        help="Save a fresh FRED or historical ALFRED snapshot in --raw, replacing existing source CSVs.",
    )
    parser.add_argument("--benchmark", type=Path, help="Optional Philadelphia Fed vintage workbook")
    args = parser.parse_args()
    try:
        run(args)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(status=1, message=f"ADS calculation failed. {error}\n")


if __name__ == "__main__":
    main()
