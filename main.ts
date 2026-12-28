'use strict';
// JSONL object filter (Node 22, standard library only).
// Usage: node main.ts <path-to-jsonl-file>
// Keeps only lines that parse (RFC 8259) as a single JSON value whose
// top level is an object. Passing lines are written byte-for-byte
// unchanged, each followed by "\n". Everything else is dropped.
//
// A hand-written iterative byte-level validator is used instead of
// JSON.parse so that (a) deeply nested values cannot overflow the call
// stack, (b) invalid UTF-8 inside strings is rejected rather than
// silently replaced, and (c) the original bytes are never re-encoded.

const fs = require('fs');

const B = {
  tab: 0x09, lf: 0x0a, cr: 0x0d, space: 0x20,
  quote: 0x22, comma: 0x2c, minus: 0x2d, dot: 0x2e, slash: 0x2f,
  colon: 0x3a, lbracket: 0x5b, backslash: 0x5c, rbracket: 0x5d,
  lbrace: 0x7b, rbrace: 0x7d,
};

function isWs(c) {
  return c === B.space || c === B.tab || c === B.cr || c === B.lf;
}
function isDigit(c) {
  return c >= 0x30 && c <= 0x39;
}
function isHex(c) {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

// Validate a JSON string starting at buf[i] === '"'. Returns the index
// just past the closing quote, or -1 if invalid.
function scanString(buf, i, n) {
  i++; // opening quote
  while (i < n) {
    const c = buf[i];
    if (c === B.quote) return i + 1;
    if (c === B.backslash) {
      if (i + 1 >= n) return -1;
      const e = buf[i + 1];
      if (e === 0x75) { // \uXXXX
        if (i + 5 >= n) return -1;
        for (let k = i + 2; k <= i + 5; k++) {
          if (!isHex(buf[k])) return -1;
        }
        i += 6;
      } else if (
        e === B.quote || e === B.backslash || e === B.slash ||
        e === 0x62 || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74
      ) { // \" \\ \/ \b \f \n \r \t
        i += 2;
      } else {
        return -1;
      }
    } else if (c < 0x20) {
      return -1; // unescaped control character
    } else if (c < 0x80) {
      i++;
    } else {
      // Validate one multi-byte UTF-8 sequence (reject overlong forms,
      // UTF-8-encoded surrogates, and code points above U+10FFFF).
      let extra, min, cp;
      if (c >= 0xc2 && c <= 0xdf) { extra = 1; min = 0x80; cp = c & 0x1f; }
      else if (c >= 0xe0 && c <= 0xef) { extra = 2; min = 0x800; cp = c & 0x0f; }
      else if (c >= 0xf0 && c <= 0xf4) { extra = 3; min = 0x10000; cp = c & 0x07; }
      else return -1;
      if (i + extra >= n) return -1;
      for (let k = 1; k <= extra; k++) {
        const cc = buf[i + k];
        if ((cc & 0xc0) !== 0x80) return -1;
        cp = (cp << 6) | (cc & 0x3f);
      }
      if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
      i += extra + 1;
    }
  }
  return -1; // unterminated
}

// Validate a JSON number starting at buf[i]. Returns index past it or -1.
function scanNumber(buf, i, n) {
  if (buf[i] === B.minus) i++;
  if (i >= n) return -1;
  if (buf[i] === 0x30) {
    i++;
  } else if (buf[i] >= 0x31 && buf[i] <= 0x39) {
    i++;
    while (i < n && isDigit(buf[i])) i++;
  } else {
    return -1;
  }
  if (i < n && buf[i] === B.dot) {
    i++;
    if (i >= n || !isDigit(buf[i])) return -1;
    while (i < n && isDigit(buf[i])) i++;
  }
  if (i < n && (buf[i] === 0x65 || buf[i] === 0x45)) { // e / E
    i++;
    if (i < n && (buf[i] === 0x2b || buf[i] === B.minus)) i++;
    if (i >= n || !isDigit(buf[i])) return -1;
    while (i < n && isDigit(buf[i])) i++;
  }
  return i;
}

function scanLiteral(buf, i, n, word) {
  if (i + word.length > n) return -1;
  for (let k = 0; k < word.length; k++) {
    if (buf[i + k] !== word.charCodeAt(k)) return -1;
  }
  return i + word.length;
}

// True iff buf[start..end) is exactly one JSON object (plus surrounding
// JSON whitespace). Iterative: nesting depth is bounded only by input size.
function isJsonObjectLine(buf, start, end) {
  let i = start;
  while (i < end && isWs(buf[i])) i++;
  if (i >= end || buf[i] !== B.lbrace) return false;
  i++;

  // Stack frames: {obj:boolean, state:string}
  // object states: keyOrEnd -> colon -> value -> commaOrEnd -> key ...
  // array states:  valueOrEnd -> commaOrEnd -> value ...
  const stack = [{ obj: true, state: 'keyOrEnd' }];

  // Called after a complete value inside the current top frame.
  // Returns false when the top-level object has closed and only
  // whitespace remains (success is decided by the caller via `done`).
  let done = false;
  function afterValue() {
    if (stack.length === 0) { done = true; return; }
    stack[stack.length - 1].state = 'commaOrEnd';
  }

  while (!done) {
    while (i < end && isWs(buf[i])) i++;
    if (i >= end) return false;
    const frame = stack[stack.length - 1];
    const c = buf[i];

    if (frame.state === 'keyOrEnd' || frame.state === 'key') {
      if (c === B.rbrace && frame.state === 'keyOrEnd') {
        i++; stack.pop(); afterValue();
      } else if (c === B.quote) {
        i = scanString(buf, i, end);
        if (i < 0) return false;
        frame.state = 'colon';
      } else {
        return false;
      }
    } else if (frame.state === 'colon') {
      if (c !== B.colon) return false;
      i++;
      frame.state = 'value';
    } else if (frame.state === 'value' || frame.state === 'valueOrEnd') {
      if (c === B.rbracket && frame.state === 'valueOrEnd') {
        i++; stack.pop(); afterValue();
      } else if (c === B.lbrace) {
        i++; stack.push({ obj: true, state: 'keyOrEnd' });
      } else if (c === B.lbracket) {
        i++; stack.push({ obj: false, state: 'valueOrEnd' });
      } else if (c === B.quote) {
        i = scanString(buf, i, end);
        if (i < 0) return false;
        afterValue();
      } else if (c === 0x74) { // true
        i = scanLiteral(buf, i, end, 'true');
        if (i < 0) return false;
        afterValue();
      } else if (c === 0x66) { // false
        i = scanLiteral(buf, i, end, 'false');
        if (i < 0) return false;
        afterValue();
      } else if (c === 0x6e) { // null
        i = scanLiteral(buf, i, end, 'null');
        if (i < 0) return false;
        afterValue();
      } else if (c === B.minus || isDigit(c)) {
        i = scanNumber(buf, i, end);
        if (i < 0) return false;
        afterValue();
      } else {
        return false;
      }
    } else { // commaOrEnd
      if (c === B.comma) {
        i++;
        frame.state = frame.obj ? 'key' : 'value';
      } else if (frame.obj && c === B.rbrace) {
        i++; stack.pop(); afterValue();
      } else if (!frame.obj && c === B.rbracket) {
        i++; stack.pop(); afterValue();
      } else {
        return false;
      }
    }
  }

  while (i < end && isWs(buf[i])) i++;
  return i === end;
}

function filterBuffer(data) {
  const out = [];
  let lineStart = 0;
  for (let i = 0; i <= data.length; i++) {
    if (i === data.length || data[i] === B.lf) {
      // A trailing "\n" does not create an extra empty line; an empty
      // final segment would be dropped anyway, so this is equivalent.
      if (isJsonObjectLine(data, lineStart, i)) {
        out.push(data.subarray(lineStart, i), Buffer.from('\n'));
      }
      lineStart = i + 1;
    }
  }
  return Buffer.concat(out);
}

function main() {
  const path = process.argv[2];
  if (path) {
    // Local/manual mode: node main.ts <file> writes to stdout.
    const result = filterBuffer(fs.readFileSync(path));
    if (result.length) process.stdout.write(result);
    return;
  }
  // Grader mode: no arguments; transform every /input/<id>.in into
  // /output/<id>.out (writing an empty file when nothing passes).
  const fsPath = require('path');
  let names = [];
  try {
    names = fs.readdirSync('/input').filter((n) => n.endsWith('.in')).sort();
  } catch (e) {
    names = [];
  }
  if (names.length) {
    fs.mkdirSync('/output', { recursive: true });
    for (const name of names) {
      const data = fs.readFileSync(fsPath.join('/input', name));
      const outName = name.slice(0, -3) + '.out';
      fs.writeFileSync(fsPath.join('/output', outName), filterBuffer(data));
    }
  }
}

main();
