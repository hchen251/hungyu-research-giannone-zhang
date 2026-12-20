import argparse
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import date, datetime, timezone
from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import math
import os
from pathlib import Path
import re
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Lock
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


FRED_SERIES = ("ICSA", "PAYEMS", "INDPRO", "PI", "PCTR", "PCEPI", "CMRMTSPL", "GDPC1")
OBSERVATIONS_URL = "https://api.stlouisfed.org/fred/series/observations"
FRED_TABLE_URL = "https://fred.stlouisfed.org/data/"
ALFRED_CSV_URL = "https://alfred.stlouisfed.org/graph/alfredgraph.csv"
OFFICIAL_WORKBOOK_URL = (
    "https://www.philadelphiafed.org/-/media/FRBP/Assets/Surveys-And-Data/ads/"
    "ADS_Index_Most_Current_Vintage.xlsx"
)
WORKBOOK_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
MAX_WORKBOOK_BYTES = 4 * 1024 * 1024
REQUEST_TIMEOUT = 16
CSV_FILES = {"replica": "replica-ads.csv", "official": "official-ads.csv"}
VINTAGE_FILE = "vintages.csv"
CSV_HEADERS = {
    "replica": ["date", "ads_replica", "as_of_date"],
    "official": ["date", "ads_index", "recession_flag", "release_date"],
}
CSV_PATHS = {"/" + name: name for name in (*CSV_FILES.values(), VINTAGE_FILE)}
MAX_REFRESH_BYTES = 4 * 1024 * 1024
CSV_LOCK = Lock()


def check_date_in_eastern_time():
    current_time = datetime.now(timezone.utc)
    try:
        return current_time.astimezone(ZoneInfo("America/New_York")).date()
    except ZoneInfoNotFoundError:
        return current_time.astimezone().date()


def download_text(url, source, code):
    request = Request(url, headers={"Accept": "*/*"})
    try:
        with urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            return response.read().decode("utf-8-sig")
    except HTTPError as error:
        raise ValueError(f"{source} returned HTTP {error.code} for {code}.") from None
    except OSError:
        raise ValueError(f"Could not reach {source} for {code}.") from None


def read_api_observations(code, api_key):
    query = urlencode({"series_id": code, "api_key": api_key, "file_type": "json"})
    text = download_text(f"{OBSERVATIONS_URL}?{query}", "FRED observations API", code)
    result = json.loads(text)
    return [(row["date"], row["value"]) for row in result["observations"]]


def read_public_fred_table(code):
    html = download_text(FRED_TABLE_URL + code, "FRED public table", code)
    table_pattern = (
        r"<th\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*</th>\s*"
        r"<td\b[^>]*>\s*([-\d.,]+)\s*</td>"
    )
    rows = re.findall(table_pattern, html, re.IGNORECASE)

    extra_pattern = r'<div[^>]*id=["\x27]extra-rows["\x27][^>]*>(.*?)</div>'
    extra = re.search(extra_pattern, html, re.IGNORECASE | re.DOTALL)
    if extra:
        rows.extend(re.findall(r"#(\d{4}-\d{2}-\d{2})\|\s*([-\d.,]+)", extra.group(1)))
    if len(rows) == 1000:
        raise ValueError(f"The FRED table for {code} may be missing older rows.")
    return [(day, value.replace(",", "")) for day, value in rows]


def read_public_alfred_csv(code, checked_on):
    query = urlencode({"id": code, "vintage_date": checked_on.isoformat()})
    text = download_text(f"{ALFRED_CSV_URL}?{query}", "ALFRED public CSV", code)
    records = csv.reader(io.StringIO(text))
    header = next(records, [])
    dated_code = re.escape(code) + r"_[0-9]{8}"
    if len(header) != 2 or header[0] not in ("observation_date", "DATE"):
        raise ValueError(f"ALFRED returned an unexpected header for {code}.")
    if not re.fullmatch(dated_code, header[1]):
        raise ValueError(f"ALFRED returned the wrong series for {code}.")
    return [(day, value) for day, value in records]


def format_series_csv(code, rows):
    values = {}
    for day, value in rows:
        if value in ("", "."):
            continue
        parsed_day = date.fromisoformat(day)
        if not math.isfinite(float(value)):
            raise ValueError(f"{code} contains a non-finite value on {day}.")
        if parsed_day in values and values[parsed_day] != value:
            raise ValueError(f"{code} contains conflicting values for {day}.")
        values[parsed_day] = value

    first_required = {"ICSA": date(1967, 1, 7), "CMRMTSPL": date(1967, 1, 1)}
    earliest_expected = first_required.get(code, date(1959, 1, 1))
    if not values or min(values) > earliest_expected:
        raise ValueError(f"{code} is missing the historical data required by the replica.")

    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(("observation_date", code))
    for day in sorted(values):
        writer.writerow((day.isoformat(), values[day]))
    return buffer.getvalue()


def download_fred_series(code, checked_on, api_key):
    if api_key:
        try:
            rows = read_api_observations(code, api_key)
            return format_series_csv(code, rows)
        except (ValueError, KeyError, TypeError) as error:
            raise ValueError(f"FRED observations API could not supply {code}. {error}") from None

    try:
        rows = read_public_fred_table(code)
        return format_series_csv(code, rows)
    except ValueError as table_error:
        try:
            rows = read_public_alfred_csv(code, checked_on)
            return format_series_csv(code, rows)
        except ValueError as archive_error:
            raise ValueError(f"{table_error} {archive_error}") from None


def get_fred_inputs():
    checked_on = check_date_in_eastern_time()
    api_key = os.environ.get("FRED_API_KEY", "").strip()
    if api_key and not re.fullmatch(r"[a-z0-9]{32}", api_key):
        raise ValueError("FRED_API_KEY must be a 32-character lowercase API key.")

    series = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        downloads = {}
        for code in FRED_SERIES:
            downloads[code] = pool.submit(download_fred_series, code, checked_on, api_key)
        for code, download in downloads.items():
            series[code] = download.result()
    return {"checkedOn": checked_on.isoformat(), "series": series}


def get_official_workbook():
    request = Request(OFFICIAL_WORKBOOK_URL, headers={"Accept": WORKBOOK_CONTENT_TYPE})
    try:
        with urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            workbook = response.read(MAX_WORKBOOK_BYTES + 1)
    except HTTPError as error:
        raise ValueError(f"Philadelphia Fed ADS returned HTTP {error.code}.") from None
    except OSError:
        raise ValueError("Could not reach the Philadelphia Fed.") from None
    if len(workbook) > MAX_WORKBOOK_BYTES or not workbook.startswith(b"PK\x03\x04"):
        raise ValueError("The Philadelphia Fed returned an invalid or oversized XLSX file.")
    return workbook


def csv_tag(content):
    return '"' + sha256(content).hexdigest() + '"'


def parse_snapshot(content, kind, today):
    lines = content.decode("utf-8").splitlines()
    if not lines or lines[0].split(",") != CSV_HEADERS[kind] or len(lines) < 2:
        raise ValueError("Invalid ADS CSV header or empty snapshot.")

    snapshot = None
    previous = None
    rows = []
    for line in lines[1:]:
        fields = line.split(",")
        if len(fields) != len(CSV_HEADERS[kind]):
            raise ValueError("Invalid ADS CSV row.")
        day, reading = fields[:2]
        checked_on = fields[-1]
        parsed_day = date.fromisoformat(day)
        if (
            parsed_day.isoformat() != day
            or date.fromisoformat(checked_on).isoformat() != checked_on
            or not math.isfinite(float(reading))
            or (kind == "official" and fields[2] not in ("0", "1"))
            or (previous is not None and (parsed_day - previous).days != 1)
            or (snapshot is not None and checked_on != snapshot)
            or not day <= checked_on <= today
        ):
            raise ValueError("Invalid date or reading in ADS CSV.")
        rows.append(fields)
        previous = parsed_day
        snapshot = checked_on
    return snapshot, rows


def readings_changed(old_rows, new_rows, kind):
    if len(old_rows) != len(new_rows):
        return True
    for old, new in zip(old_rows, new_rows):
        if old[0] != new[0] or abs(float(old[1]) - float(new[1])) > 1e-10:
            return True
        if kind == "official" and old[2] != new[2]:
            return True
    return False


def add_replica_vintage(content, snapshot, replica_rows):
    header, *old_rows = content.decode("utf-8").splitlines()
    columns = header.split(",")
    if columns[0] != "observation_date" or snapshot < columns[-1]:
        raise ValueError("Replica snapshot predates the latest saved vintage.")
    replace = snapshot == columns[-1]
    if not replace:
        columns.append(snapshot)
    output = [",".join(columns)]
    for index in range(max(len(old_rows), len(replica_rows))):
        replica_row = replica_rows[index] if index < len(replica_rows) else None
        if index < len(old_rows):
            previous = old_rows[index]
            day = previous[:10]
            if replica_row and day != replica_row[0]:
                raise ValueError("Replica and vintage observation dates are misaligned.")
            other_columns = previous.rsplit(",", 1)[0] if replace else previous
            value = replica_row[1] if replica_row else ""
            output.append(other_columns + "," + value)
        else:
            day, value = replica_row[:2]
            output.append(day + "," * (len(columns) - 1) + value)
    return ("\n".join(output) + "\n").encode("utf-8")


def replace_csv_files(directory, changes):
    if not changes:
        return
    with TemporaryDirectory(dir=directory) as temp:
        staged = Path(temp)
        for name, content in changes.items():
            copyfile(directory / name, staged / (name + ".backup"))
            (staged / name).write_bytes(content)
        installed = []
        try:
            for name in changes:
                (staged / name).replace(directory / name)
                installed.append(name)
        except OSError:
            for name in reversed(installed):
                (staged / (name + ".backup")).replace(directory / name)
            raise


class RefreshConflict(Exception):
    pass


def save_refresh(directory, payload, today):
    if not isinstance(payload, dict) or not payload or any(
        kind not in CSV_FILES
        or not isinstance(change, dict)
        or not isinstance(change.get("tag"), str)
        or not isinstance(change.get("csv"), str)
        for kind, change in payload.items()
    ):
        raise ValueError("Invalid CSV refresh request.")

    with CSV_LOCK:
        changes = {}
        saved = {}
        for kind, change in payload.items():
            filename = CSV_FILES[kind]
            old_content = (directory / filename).read_bytes()
            if csv_tag(old_content) != change["tag"]:
                raise RefreshConflict
            new_content = change["csv"].encode("utf-8")
            if new_content == old_content:
                continue
            previous_snapshot, previous_rows = parse_snapshot(old_content, kind, today)
            snapshot, rows = parse_snapshot(new_content, kind, today)
            if snapshot < previous_snapshot or rows[0][0] != previous_rows[0][0] or len(rows) < len(previous_rows):
                raise RefreshConflict
            if not readings_changed(previous_rows, rows, kind):
                continue
            if kind == "replica":
                vintage_path = directory / VINTAGE_FILE
                changes[VINTAGE_FILE] = add_replica_vintage(vintage_path.read_bytes(), snapshot, rows)
            changes[filename] = new_content
            saved[kind] = True
        replace_csv_files(directory, changes)
        return saved


class AdsRequestHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path in CSV_PATHS:
            self.serve_csv(CSV_PATHS[path])
            return
        if path not in ("/api/fred", "/api/official-ads"):
            super().do_GET()
            return

        try:
            if path == "/api/official-ads":
                self.send_data(200, get_official_workbook(), WORKBOOK_CONTENT_TYPE)
            else:
                self.send_json(200, get_fred_inputs())
        except ValueError as error:
            self.send_json(502, {"error": str(error)})

    def do_HEAD(self):
        path = urlsplit(self.path).path
        if path in CSV_PATHS:
            self.serve_csv(CSV_PATHS[path], head=True)
        else:
            super().do_HEAD()

    def serve_csv(self, filename, head=False):
        try:
            with CSV_LOCK:
                content = (Path(self.directory) / filename).read_bytes()
        except OSError:
            self.send_error(404, "Saved CSV not found.")
            return
        self.send_data(200, content, "text/csv; charset=utf-8", csv_tag(content), head)

    def do_POST(self):
        if urlsplit(self.path).path != "/api/save-refresh":
            self.send_error(404)
            return
        port = self.server.server_port
        allowed_origins = {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}
        if (
            self.headers.get("Origin") not in allowed_origins
            or self.headers.get_content_type() != "application/json"
        ):
            self.send_json(403, {"error": "Refresh must come from the dashboard."})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_REFRESH_BYTES:
                raise ValueError("Invalid refresh request size.")
            payload = json.loads(self.rfile.read(size))
            saved = save_refresh(Path(self.directory), payload, check_date_in_eastern_time().isoformat())
            self.send_json(200, saved)
        except RefreshConflict:
            self.send_json(409, {"error": "The saved files changed during refresh."})
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
        except OSError:
            self.send_json(503, {"error": "Could not save the refreshed CSVs."})

    def send_json(self, status, body):
        self.send_data(status, json.dumps(body).encode("utf-8"), "application/json; charset=utf-8")

    def send_data(self, status, body, content_type, tag=None, head=False):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if tag:
            self.send_header("ETag", tag)
        self.end_headers()
        if not head:
            self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description="Run the ADS Explorer on this computer.")
    parser.add_argument("--port", type=int, default=8000, help="Local port. Defaults to 8000.")
    parser.add_argument("--check-fred", action="store_true", help="Download and check each FRED series, then exit.")
    args = parser.parse_args()
    if args.check_fred:
        try:
            inputs = get_fred_inputs()
        except ValueError as error:
            parser.exit(1, f"{error}\n")
        print(f"FRED checked on {inputs['checkedOn']}.")
        for code, series in inputs["series"].items():
            lines = series.splitlines()
            last_day = lines[-1].split(",")[0]
            print(f"{code:8} {len(lines) - 1:5} observations, latest {last_day}")
        return

    if args.port < 0 or args.port > 65535:
        parser.error("--port must be between 0 and 65535.")
    website_directory = Path(__file__).resolve().parent / "site"
    if not (website_directory / "index.html").is_file():
        parser.error("Keep the site folder from the ZIP next to this Python file.")

    localhost = "127.0.0.1"
    request_handler = partial(AdsRequestHandler, directory=str(website_directory))
    try:
        server = ThreadingHTTPServer((localhost, args.port), request_handler)
    except OSError as error:
        parser.error(f"Could not start the website on port {args.port}. {error}")

    with server:
        print(f"Open http://{localhost}:{server.server_port} in your browser.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nADS Explorer stopped.")


if __name__ == "__main__":
    main()
