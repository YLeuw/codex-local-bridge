import { EventEmitter } from 'node:events';

// Inspect JSONL only at complete record boundaries. Keep the original buffers
// for forwarding, including CRLF, non-UTF-8 bytes and the final unterminated
// record. Accumulate slices rather than copying the whole prefix per chunk.
export function nativeRecords(stream) {
  const records = new EventEmitter();
  let parts = [];
  function emit(last) {
    const bytes = parts.length ? Buffer.concat([...parts, last]) : last;
    parts = [];
    records.emit('line', bytes);
  }
  stream.on('data', (chunk) => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end === -1) break;
      emit(chunk.subarray(start, end + 1));
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  });
  stream.once('end', () => {
    if (parts.length) emit(Buffer.alloc(0));
  });
  return records;
}
