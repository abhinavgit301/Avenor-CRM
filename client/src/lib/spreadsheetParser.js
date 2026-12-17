function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function parseCsvText(text) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { error: 'File contains no rows.' };
  const headers = parseCsvLine(lines[0]);
  const rows = lines.slice(1).map((line) => parseCsvLine(line));
  return { headers, rows };
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) return `"${str.replaceAll('"', '""')}"`;
  return str;
}

export function buildMappedCsv(headers, rows, columnMapping, targetFields) {
  const activeMappings = targetFields.filter((f) => columnMapping[f.key] !== undefined && columnMapping[f.key] !== '');
  const outHeaders = activeMappings.map((f) => f.csvHeader);
  const lines = [outHeaders.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    const values = activeMappings.map((f) => {
      const sourceIndex = Number(columnMapping[f.key]);
      return escapeCsvCell(row[sourceIndex] ?? '');
    });
    lines.push(values.join(','));
  }
  return lines.join('\n');
}

async function inflateRaw(compressedBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser does not support DecompressionStream for XLSX files.');
  }
  const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder('utf-8').decode(buffer);
}

async function unzipXlsxEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid XLSX file (ZIP header not found).');

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = new Map();

  for (let i = 0; i < cdCount; i += 1) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const fileName = new TextDecoder('utf-8').decode(bytes.slice(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (fileName === 'xl/sharedStrings.xml' || fileName === 'xl/worksheets/sheet1.xml') {
      const lNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const slice = bytes.slice(dataStart, dataStart + compSize);
      const xmlText = method === 0 ? new TextDecoder('utf-8').decode(slice) : await inflateRaw(slice);
      entries.set(fileName, xmlText);
    }
  }
  return entries;
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[0-9]/g, '');
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

export async function parseSpreadsheetFile(file) {
  const name = String(file?.name || '').toLowerCase();
  if (name.endsWith('.csv') || file?.type === 'text/csv') {
    const text = await file.text();
    return parseCsvText(text);
  }
  if (!name.endsWith('.xlsx')) {
    return { error: 'Unsupported file format. Upload a .csv or .xlsx file.' };
  }
  try {
    const buffer = await file.arrayBuffer();
    const entries = await unzipXlsxEntries(buffer);
    const sheetXml = entries.get('xl/worksheets/sheet1.xml');
    if (!sheetXml) return { error: 'XLSX workbook is missing sheet1.xml.' };
    const parser = new DOMParser();
    const sharedStrings = [];
    const ssXml = entries.get('xl/sharedStrings.xml');
    if (ssXml) {
      const ssDoc = parser.parseFromString(ssXml, 'application/xml');
      for (const si of ssDoc.getElementsByTagName('si')) {
        sharedStrings.push(si.textContent || '');
      }
    }
    const sheetDoc = parser.parseFromString(sheetXml, 'application/xml');
    const matrix = [];
    for (const rowEl of sheetDoc.getElementsByTagName('row')) {
      const rowArr = [];
      for (const cellEl of rowEl.getElementsByTagName('c')) {
        const ref = cellEl.getAttribute('r');
        const colIdx = ref ? colRefToIndex(ref) : rowArr.length;
        const type = cellEl.getAttribute('t');
        let value = '';
        if (type === 'inlineStr') {
          value = cellEl.getElementsByTagName('is')[0]?.textContent || '';
        } else {
          const vText = cellEl.getElementsByTagName('v')[0]?.textContent || '';
          value = type === 's' ? (sharedStrings[Number(vText)] ?? '') : vText;
        }
        rowArr[colIdx] = String(value).trim();
      }
      if (rowArr.some((v) => v && v.length > 0)) matrix.push(rowArr);
    }
    if (matrix.length === 0) return { error: 'XLSX sheet contains no rows.' };
    const headers = matrix[0].map((h) => String(h || '').trim());
    const rows = matrix.slice(1).map((r) => headers.map((_, idx) => r[idx] ?? ''));
    return { headers, rows };
  } catch (err) {
    return { error: err?.message || 'Could not parse XLSX file.' };
  }
}
