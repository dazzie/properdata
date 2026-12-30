/**
 * Minimal RTF table reader. Returns each table row as an array of cell strings.
 * Handles what Word emits for a register: groups, skipped destinations,
 * \'hh (Windows-1252) and \uN escapes, and nested tables.
 */

const windows1252 = new TextDecoder('windows-1252');

const SKIPPED = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'headerl',
  'headerr',
  'headerf',
  'footer',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'rsidtbl',
  'generator',
  'fldinst',
  'themedata',
  'datastore',
  'latentstyles',
  'nonesttables',
]);

const TOKEN =
  /\\'([0-9a-fA-F]{2})|\\([a-zA-Z]+)(-?\d+)? ?|\\([^a-zA-Z])|([{}])|[\r\n]+|([^\\{}\r\n]+)/g;

export function readRtfRows(rtf: string): string[][] {
  if (!rtf.trimStart().startsWith('{\\rtf')) throw new Error('Not an RTF document');

  const rows: string[][] = [];
  const stack: Array<{ skip: boolean; uc: number }> = [];
  let state = { skip: false, uc: 1 };
  let cells: string[] = [];
  let cell = '';
  let fallback = 0; // characters to drop after \uN

  const emit = (value: string) => {
    if (fallback > 0) {
      const dropped = Math.min(fallback, value.length);
      fallback -= dropped;
      value = value.slice(dropped);
    }
    if (!state.skip) cell += value;
  };

  for (const match of rtf.matchAll(TOKEN)) {
    const [, hex, word, param, symbol, brace, plain] = match;

    if (brace === '{') {
      stack.push({ ...state });
      fallback = 0;
    } else if (brace === '}') {
      state = stack.pop() ?? { skip: false, uc: 1 };
      fallback = 0;
    } else if (hex) {
      emit(windows1252.decode(Uint8Array.of(parseInt(hex, 16))));
    } else if (plain) {
      emit(plain);
    } else if (symbol) {
      if (symbol === '*') state.skip = true;
      else if (symbol === '~') emit(' ');
      else if (symbol === '_') emit('-');
      else if ('\\{}'.includes(symbol)) emit(symbol);
    } else if (word) {
      if (SKIPPED.has(word)) state.skip = true;
      if (word === 'uc') state.uc = Number(param ?? 1);
      if (state.skip) continue;
      if (word === 'u' && param) {
        emit(String.fromCharCode((Number(param) + 65536) % 65536));
        fallback = state.uc;
      } else if (['par', 'line', 'tab'].includes(word)) {
        cell += ' ';
      } else if (word === 'endash' || word === 'emdash') {
        cell += '-';
      } else if (word === 'lquote' || word === 'rquote') {
        cell += "'";
      } else if (word === 'cell' || word === 'nestcell') {
        cells.push(cell.replace(/\s+/g, ' ').trim());
        cell = '';
      } else if (word === 'row' || word === 'nestrow') {
        if (cells.length > 0) rows.push(cells);
        cells = [];
        cell = '';
      } else if (word === 'trowd' && cells.length === 0) {
        cell = ''; // body text before a row does not belong to its first cell
      }
    }
  }
  return rows;
}
