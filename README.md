# Macroeconomic Nowcasting and Dynamic Factor Models Research

This research code is developed working with **Wei Zhang**, Postdoctoral Fellow, and **Domenico Giannone**, Bloomberg Distinguished Professor, at **Johns Hopkins University**. The work spans the **Department of Economics** and the **Department of Applied Mathematics and Statistics**.

This repository contains two related projects:

1. An independent replica of the **Aruoba–Diebold–Scotti (ADS) Business Conditions Index**, with a local web dashboard for comparison against the Federal Reserve Bank of Philadelphia's published index.
2. MATLAB functions for **dynamic factor model forecasting, missing-value imputation, and historical backtesting** using monthly FRED macroeconomic data.

The ADS replica is research code. Its estimates are not the Philadelphia Fed's official ADS series; the dashboard displays the two series separately.

Please contact me at hchen238@jhu.edu with any inquiries.

## Repository layout

| Path | Purpose |
| --- | --- |
| `ADS Business Conditions Replica/ads_index.py` | Fit a mixed-frequency state-space model and produce a daily ADS replica from FRED data. |
| `ADS Business Conditions Replica/fred/` | Bundled FRED CSV snapshot for an offline run. |
| `ADS Business Conditions Replica/Website/ads_website.py` | Run the local dashboard server and support its data refresh. |
| `ADS Business Conditions Replica/Website/site/` | Dashboard, bundled replica and official ADS CSVs, and saved replica vintages. |
| `ADS Business Conditions Replica/Website/ads_index.py` | A second ADS command-line implementation used alongside the website; it also supports public FRED table downloads. |
| `Bayesian Dynamic Factor Model/dfm_forecast.m` | Forecast monthly FRED series or fill missing values. |
| `Bayesian Dynamic Factor Model/dfm_backtest.m` | Evaluate forecasts from historical origins in a monthly FRED panel. |

## Requirements

- **Python 3.10 or newer** for the ADS command-line scripts. Install `numpy`, `pandas`, `numba`, and `scipy`. Install `openpyxl` if you use an Excel workbook with `--benchmark`.
- **MATLAB** for the dynamic factor model functions. The code uses functions such as `readtable`, `datetime`, `svd`, and `mean(..., 'omitnan')`; no additional MATLAB toolbox is explicitly called.
- A **modern browser** for the dashboard. The dashboard server uses Python's standard library, so it does not require the scientific Python packages unless you also run an ADS command-line script.
- Internet access only for FRED/ALFRED downloads, dashboard refreshes, or downloading the Philadelphia Fed workbook. The bundled ADS data can be viewed and modeled offline.

From the repository root, create a Python environment for the ADS command-line model:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install numpy pandas numba scipy openpyxl
```

On Windows, create the environment with `py -3 -m venv .venv` and activate it with `.venv\Scripts\activate` in Command Prompt.

## Run the ADS replica

Run this from the repository root to use the included FRED CSVs:

```bash
python "ADS Business Conditions Replica/ads_index.py" \
  --raw "ADS Business Conditions Replica/fred" \
  --output "ADS Business Conditions Replica/results"
```

The script turns six economic indicators into a daily latent business-conditions estimate. It uses weekly initial unemployment claims (`ICSA`); monthly payroll employment (`PAYEMS`), industrial production (`INDPRO`), real personal income excluding transfers (constructed from `PI`, `PCTR`, and `PCEPI`), and real manufacturing and trade sales (`CMRMTSPL`); and quarterly real GDP (`GDPC1`). The optional `W875RX1` series is used to cross-check the constructed real income series. Monthly and quarterly levels are converted to annualized log growth; claims are scaled separately. The model fits a daily state-space factor to these mixed-frequency measurements, then applies Kalman filtering and smoothing. Its output begins on March 1, 1960.

The output folder contains `daily_ads.csv` (daily replica and uncertainty interval), `observations.csv`, `latest_inputs.csv`, `parameters.csv`, `income_crosscheck.csv`, `sources.csv`, `run.json`, and `final_filtered_state.json`. `run.json` records the input mode, as-of date, fit diagnostics, and other run metadata.

To download current FRED data, use a **separate raw-data directory** so the bundled snapshot stays available:

```bash
python "ADS Business Conditions Replica/ads_index.py" \
  --download \
  --raw "ADS Business Conditions Replica/data/fred" \
  --output "ADS Business Conditions Replica/results/current"
```

For a historical ALFRED vintage, add `--as-of YYYY-MM-DD` to a `--download` run. Using `--as-of` with ordinary local FRED CSVs only limits the included observation periods; it does **not** reconstruct the data revisions available on that historical date. The `--download` option replaces CSVs already present in the selected `--raw` directory.

To compare the replica with an official Philadelphia Fed workbook, download the [most current ADS vintage](https://www.philadelphiafed.org/surveys-and-data/real-time-data-research/ads) and pass its local `.xlsx` path with `--benchmark`. The comparison adds official values to `daily_ads.csv` and summary measures to `run.json`.

## Open the ADS dashboard

From the repository root:

```bash
python3 "ADS Business Conditions Replica/Website/ads_website.py"
```

Open **[http://127.0.0.1:8000](http://127.0.0.1:8000)** in your browser. Use `--port 8001` if port 8000 is occupied. Stop the server with `Ctrl+C`.

The dashboard starts with the saved replica, official ADS, and vintage CSVs in `Website/site/`. It shows an interactive daily chart, a table, selectable dates, recent replica vintages, and CSV exports. **Refresh FRED and official ADS** retrieves current source data, recalculates the browser-side replica, checks the Philadelphia Fed workbook, and saves changed CSVs to `Website/site/`. An optional `FRED_API_KEY` environment variable lets the server use the FRED observations API; without one, it tries public FRED data sources. Refresh requires internet access and write access to `Website/site/`.

The dashboard refresh uses the fixed coefficients in `Website/site/calibration.js`; it does not re-estimate the model parameters. To refit model parameters, run `ads_index.py` separately. The saved vintage chart compares replica estimates made with those fixed coefficients.

## Run the MATLAB dynamic factor model

The MATLAB functions are designed for a monthly panel of **FRED macroeconomic series**. The expected CSV layout matches [FRED-MD](https://www.stlouisfed.org/research/economists/mccracken/fred-databases), the Federal Reserve Bank of St. Louis's monthly database for macroeconomic research. Download the link labeled `current.csv` (or a dated monthly vintage) from that page, save it as `fred_md.csv`, and pass its path to the functions. The FRED-MD input file is not bundled in this repository; the MATLAB code reads the saved CSV.

The first column holds dates, the first data row holds transformation codes, and subsequent rows hold monthly observations. A shortened example is:

```csv
sasdate,employment,production
Transform:,5,5
1/1/2000,130781,90.4
2/1/2000,131123,91.1
```

Use one row per month, in date order, and at least two series. The two observation rows above only illustrate the format; actual estimation needs substantially more history, and the backtest requires at least 36 months before its first forecast origin. Dates in text form should use `M/d/yyyy`. The transformation codes are: `1` level, `2` first difference, `3` second difference, `4` log level, `5` log difference, `6` second log difference, and `7` change in the period-over-period growth ratio. Codes `4`–`6` require positive values. Missing observations can be left blank.

From MATLAB, with its current folder set to the repository root:

```matlab
addpath('Bayesian Dynamic Factor Model')

% Forecast 12 months. The output name must end in .csv.
dfm_forecast('path/to/fred_md.csv', 'forecast.csv', 'horizon', 12)

% Alternatively, fill interior gaps and trailing missing values.
dfm_forecast('path/to/fred_md.csv', 'filled_panel.csv', 'missing', true)

% Backtest selected forecast horizons against later observed values.
dfm_backtest('path/to/fred_md.csv', 'backtest_results', ...
    'horizons', [1 3 12], 'start_date', '2000-01-01')
```

`dfm_forecast` writes forecast means to `forecast.csv` and 5th/95th percentile forecasts to `forecast_p5.csv` and `forecast_p95.csv`. With `'missing', true`, it writes a filled historical panel instead of a forecast. The backtest writes `backtest_hXX_stats.csv` (forecast summaries and realized values) and `backtest_hXX_draws.csv` (sampled forecast paths) for each requested horizon into its output directory. Create the parent directory for a forecast file before running; the backtest creates its own output directory.

Both functions transform and standardize eligible series, extract common factors, and simulate future paths before converting results back to the input units. The default `'efficient'` method uses singular-value decomposition and autoregressive factor dynamics. The `'bayesian'` method uses MCMC sampling for factor, loading, and variance parameters; `'bayesian-ar'` is accepted as an alias for the same branch. You can adjust options such as `'n_factors'`, `'n_samples'`, `'n_tune'`, and the simulation count. Results use random draws and can differ between runs unless you set MATLAB's random seed with `rng(...)` first.

## Data and attribution

The ADS implementation uses data from [FRED and ALFRED](https://fred.stlouisfed.org/) and compares against the [Federal Reserve Bank of Philadelphia's ADS index](https://www.philadelphiafed.org/surveys-and-data/real-time-data-research/ads). The MATLAB dynamic factor model uses a downloaded [FRED-MD monthly panel](https://www.stlouisfed.org/research/economists/mccracken/fred-databases) or another monthly FRED panel in the same layout. See the [Philadelphia Fed's technical documentation](https://www.philadelphiafed.org/-/media/frbp/assets/surveys-and-data/ads/ads-technical-documentation.pdf) for the official ADS index methodology. The `sources.csv` produced by an ADS command-line run records the individual FRED series, source URLs, and input file hashes.

The names and affiliations above follow the [Giannone lab's member page](https://sites.krieger.jhu.edu/domenico-giannone/lab-members/) and [Johns Hopkins' faculty profile](https://engineering.jhu.edu/ams/faculty/domenico-giannone/). Code is licensed under the [MIT License](LICENSE). Source data and the official ADS series retain their respective providers' terms of use.
