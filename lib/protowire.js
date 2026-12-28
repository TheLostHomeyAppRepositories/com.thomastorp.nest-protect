'use strict';

// Just enough protobuf for the Foyer calls. A full library (protobufjs) would pull
// in hundreds of kilobytes and a schema that has to be loaded at startup, on a
// Homey that already runs with a few percent of free memory. We need three small
// requests and two responses, and read the responses field by field.
//
// The wire format: each field is a key (field number << 3 | type) followed by the
// value. Type 0 is varint, 1 is 64 bit, 2 is length-prefixed (strings, bytes and
// sub-messages), 5 is 32 bit.

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

// ---- encoding ----

function varint(value) {
  const bytes = [];
  let rest = value >>> 0;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function key(field, type) {
  return varint((field << 3) | type);
}

function encodeVarint(field, value) {
  return Buffer.concat([key(field, VARINT), varint(value)]);
}

function encodeBytes(field, buffer) {
  return Buffer.concat([key(field, LENGTH), varint(buffer.length), buffer]);
}

function encodeString(field, text) {
  return encodeBytes(field, Buffer.from(String(text), 'utf8'));
}

function encodeMessage(field, parts) {
  return encodeBytes(field, Buffer.concat(parts));
}

// ---- decoding ----

// Reads a varint and returns [value, new position]. Values above 2^53 are not
// needed here (Foyer sends large numbers as strings), so ordinary number
// arithmetic is enough, and without bit operators that would cut at 32 bits.
function readVarint(buffer, offset) {
  let result = 0;
  let multiplier = 1;
  let position = offset;
  for (;;) {
    if (position >= buffer.length) throw new Error('Truncated varint');
    const byte = buffer[position];
    position += 1;
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return [result, position];
    multiplier *= 128;
    if (multiplier > 2 ** 63) throw new Error('Varint too long');
  }
}

// All fields in a message, grouped by field number. Length-delimited fields are
// kept as Buffer, so the caller decides whether it is text or a sub-message.
// Fields we do not know are skipped by the right length, so new fields from Google
// never break reading the ones we use.
function decode(buffer) {
  const fields = new Map();
  const add = (field, value) => {
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  };

  let offset = 0;
  while (offset < buffer.length) {
    const [tag, afterKey] = readVarint(buffer, offset);
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    offset = afterKey;

    if (type === VARINT) {
      const [value, next] = readVarint(buffer, offset);
      add(field, value);
      offset = next;
    } else if (type === FIXED64) {
      if (offset + 8 > buffer.length) throw new Error('Truncated fixed64');
      add(field, buffer.subarray(offset, offset + 8));
      offset += 8;
    } else if (type === LENGTH) {
      const [length, start] = readVarint(buffer, offset);
      if (start + length > buffer.length) throw new Error('Truncated length-delimited field');
      add(field, buffer.subarray(start, start + length));
      offset = start + length;
    } else if (type === FIXED32) {
      if (offset + 4 > buffer.length) throw new Error('Truncated fixed32');
      add(field, buffer.subarray(offset, offset + 4));
      offset += 4;
    } else {
      throw new Error(`Unsupported wire type ${type}`);
    }
  }
  return fields;
}

// ---- JSPB (application/json+protobuf) ----
//
// The cookie route to Google Home (clients6.google.com) only accepts the JSON
// variant of protobuf, not the binary format. It is a pure transcription: a
// message is a list where field n is at position n-1, a sub-message is a new list
// and a repeated field is a list of values. The field numbers are the same, so the
// parsers below can read both formats when we give them the same shape.
//
// High field numbers can be in an object at the end of the list ({"100": …}). We
// have not seen it in the Foyer responses, but handle it, so such a response does
// not shift everything.
class JspbFields extends Map {}

function fromJspb(array) {
  const fields = new JspbFields();
  if (!Array.isArray(array)) return fields;
  array.forEach((value, index) => {
    if (value === null || value === undefined) return;
    if (index === array.length - 1 && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, extra] of Object.entries(value)) {
        if (extra !== null && extra !== undefined && /^\d+$/.test(field)) fields.set(Number(field), [extra]);
      }
      return;
    }
    fields.set(index + 1, [value]);
  });
  return fields;
}

const isJspb = (fields) => fields instanceof JspbFields;

// Helpers for picking out values. All tolerate a missing field, and all read both
// binary fields (Buffer) and JSPB fields (text, numbers and lists).
const first = (fields, field) => (fields.get(field) || [])[0];
const all = (fields, field) => fields.get(field) || [];
const text = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) return typeof value === 'string' ? value : null;
  return Buffer.isBuffer(value) ? value.toString('utf8') : null;
};
const message = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) return Array.isArray(value) ? fromJspb(value) : null;
  return Buffer.isBuffer(value) ? decode(value) : null;
};
// In JSPB a repeated field is one list with all the elements; in binary it is one
// field per element.
const messages = (fields, field) => {
  if (isJspb(fields)) {
    const value = first(fields, field);
    return Array.isArray(value) ? value.filter(Array.isArray).map(fromJspb) : [];
  }
  return all(fields, field).filter(Buffer.isBuffer).map(decode);
};
const double = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) {
    // JSON has no NaN or infinity; JSPB writes them as text.
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value !== '' && !Number.isNaN(Number(value))) return Number(value);
    return null;
  }
  return Buffer.isBuffer(value) && value.length === 8 ? value.readDoubleLE(0) : null;
};
// In binary a bool is varint 1. JSPB writes 1 in the Foyer responses, but true is
// just as valid.
const bool = (fields, field) => {
  const value = first(fields, field);
  return value === 1 || value === true;
};

module.exports = {
  encodeVarint,
  encodeString,
  encodeBytes,
  encodeMessage,
  decode,
  fromJspb,
  JspbFields,
  first,
  all,
  text,
  message,
  messages,
  double,
  bool,
};
