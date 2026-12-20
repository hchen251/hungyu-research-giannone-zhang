export function openZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const decoder = new TextDecoder();
  const entries = new Map();
  const earliestEnd = Math.max(0, bytes.length - 22 - 65535);
  let end = bytes.length - 22;
  while (end >= earliestEnd) {
    if (view.getUint32(end, true) === 0x06054b50 &&
        end + 22 + view.getUint16(end + 20, true) === bytes.length) break;
    end -= 1;
  }
  if (end < earliestEnd) throw new Error("The ZIP archive is incomplete.");

  let offset = view.getUint32(end + 16, true);
  const count = view.getUint16(end + 10, true);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("The ZIP archive has an invalid file directory.");
    }
    const nameLength = view.getUint16(offset + 28, true);
    const nameEnd = offset + 46 + nameLength;
    if (nameEnd > end) throw new Error("The ZIP archive directory is incomplete.");
    const name = decoder.decode(bytes.subarray(offset + 46, nameEnd));
    entries.set(name, {
      method: view.getUint16(offset + 10, true),
      compressedSize: view.getUint32(offset + 20, true),
      size: view.getUint32(offset + 24, true),
      offset: view.getUint32(offset + 42, true),
    });
    offset = nameEnd + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  return { view, bytes, entries };
}

export async function readZipEntry(workbook, name, maxBytes) {
  const entry = workbook.entries.get(name);
  const { bytes, view } = workbook;
  if (!entry || entry.size > maxBytes || entry.offset + 30 > bytes.length ||
      view.getUint32(entry.offset, true) !== 0x04034b50) {
    throw new Error("The ZIP archive is missing a valid " + name + ".");
  }
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) +
    view.getUint16(entry.offset + 28, true);
  if (start + entry.compressedSize > bytes.length) throw new Error("The ZIP archive is truncated.");
  let content = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 8) {
    const stream = new Blob([content]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    content = new Uint8Array(entry.size);
    let written = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (written + value.length > content.length) {
        await reader.cancel();
        throw new Error("A ZIP entry exceeds its stated size.");
      }
      content.set(value, written);
      written += value.length;
    }
    if (written !== entry.size) throw new Error("A ZIP entry is truncated.");
  } else if (entry.method !== 0 || content.length !== entry.size) {
    throw new Error("The ZIP archive uses an unsupported compression format.");
  }
  return content;
}
