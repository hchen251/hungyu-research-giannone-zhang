import { openZip, readZipEntry } from "./zip-reader.js";

const spreadsheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const oneDay = 86400000;
const maxXmlBytes = 12 * 1024 * 1024;

async function readWorkbookXml(workbook, name) {
  const content = await readZipEntry(workbook, name, maxXmlBytes);
  const text = new TextDecoder().decode(content);
  const document = new DOMParser().parseFromString(text, "application/xml");
  if (document.getElementsByTagName("parsererror").length) {
    throw new Error("The official workbook contains unreadable XML.");
  }
  return document;
}

function cellValue(cell, strings) {
  const value = cell.getElementsByTagNameNS(spreadsheetNamespace, "v")[0]?.textContent;
  if (cell.getAttribute("t") === "s") return strings[Number(value)];
  if (cell.getAttribute("t") === "inlineStr") {
    return cell.getElementsByTagNameNS(spreadsheetNamespace, "is")[0]?.textContent;
  }
  return value;
}

function columnName(cell) {
  return cell.getAttribute("r")?.match(/^[A-Z]+/)?.[0];
}

function spreadsheetDate(value) {
  if (/^\d{4}[:-]\d{2}[:-]\d{2}$/.test(value)) return value.replaceAll(":", "-");
  if (/^\d+$/.test(value) && Number(value) <= 2958465) {
    return new Date(Date.UTC(1899, 11, 30) + Number(value) * oneDay).toISOString().slice(0, 10);
  }
  throw new Error("The official workbook contains an invalid observation date.");
}

export async function readOfficialWorkbook(bytes) {
  const workbook = openZip(bytes);
  const [sheet, properties, shared] = await Promise.all([
    readWorkbookXml(workbook, "xl/worksheets/sheet1.xml"),
    readWorkbookXml(workbook, "docProps/core.xml"),
    workbook.entries.has("xl/sharedStrings.xml") ? readWorkbookXml(workbook, "xl/sharedStrings.xml") : null,
  ]);
  const strings = shared
    ? Array.from(shared.getElementsByTagNameNS(spreadsheetNamespace, "si"), (item) => item.textContent)
    : [];
  const updated = properties.getElementsByTagNameNS("*", "modified")[0]?.textContent;
  const timestamp = Date.parse(updated);
  if (!Number.isFinite(timestamp)) throw new Error("The official workbook has no valid update date.");
  const dateParts = new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/New_York",
  }).formatToParts(timestamp);
  const release = ["year", "month", "day"].map((part) => dateParts.find((entry) => entry.type === part).value).join("-");

  const worksheetRows = sheet.getElementsByTagNameNS(spreadsheetNamespace, "row");
  if (!worksheetRows.length) throw new Error("The official workbook has no rows.");
  const headers = new Map();
  for (const cell of worksheetRows[0].children) {
    headers.set(cellValue(cell, strings), columnName(cell));
  }
  const dateColumn = headers.get("Date");
  const valueColumn = headers.get("ADS_Index");
  const recessionColumn = headers.get("RECBARS");
  if (!dateColumn || !valueColumn || !recessionColumn) {
    throw new Error("The official workbook is missing the date, ADS, or recession column.");
  }
  const rows = [];
  const firstDay = Date.UTC(1960, 2, 1);
  for (let index = 1; index < worksheetRows.length; index += 1) {
    const cells = new Map();
    for (const cell of worksheetRows[index].children) {
      cells.set(columnName(cell), cellValue(cell, strings));
    }
    const rawDay = cells.get(dateColumn);
    const rawValue = cells.get(valueColumn);
    const rawRecession = cells.get(recessionColumn);
    if (rawDay === undefined && rawValue === undefined && rawRecession === undefined) continue;
    const day = spreadsheetDate(rawDay);
    const expectedDay = new Date(firstDay + rows.length * oneDay).toISOString().slice(0, 10);
    const value = Number(rawValue);
    if (day !== expectedDay || rawValue === "" || !Number.isFinite(value) ||
        (rawRecession !== "0" && rawRecession !== "1")) {
      throw new Error("The official workbook contains an incomplete or invalid observation.");
    }
    rows.push([day, value, Number(rawRecession)]);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(release) || !rows.length || rows.at(-1)[0] > release) {
    throw new Error("The official workbook's update and observation dates do not agree.");
  }
  return { release, rows };
}
