'use strict';
// Development-only interoperability check: parse literal protobuf field metadata
// from the installed Cursor build. No Cursor application code is executed.
const fs = require('node:fs');

function readArray(source, start) {
  let depth = 0, quote = null, escaped = false;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[') depth++;
    else if (char === ']' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error('Unterminated schema metadata');
}

function extract(source) {
  const definitions = new Map(), byName = new Map();
  // Cursor minifies the protobuf runtime import to different local aliases across
  // releases (for example E, v, or another short identifier). Match the factory
  // method rather than assuming a particular alias.
  const pattern = /([\w$]+)=([\w$]+)\.make(MessageType|Enum)\("([^"]+)",/g;
  for (const match of source.matchAll(pattern)) {
    let start = match.index + match[0].length;
    if (source.startsWith('()=>', start)) start += 4;
    if (source[start] !== '[') continue;
    const literal = readArray(source, start)
      .replace(/T:([\w$]+)\.getEnumType\(([\w$]+)\)/g, 'T:{"_enum":"$2"}')
      .replace(/T:([A-Za-z_$][\w$]*)/g, 'T:{"_ref":"$1"}')
      .replace(/!0/g, 'true').replace(/!1/g, 'false')
      .replace(/([{,])([A-Za-z_$][\w$]*):/g, '$1"$2":');
    try {
      const definition = {
        symbol: match[1],
        kind: match[3],
        name: match[4],
        fields: JSON.parse(literal),
      };
      definitions.set(match[1], definition);
      byName.set(match[4], definition);
    } catch {}
  }
  return { definitions, byName };
}

function compile(source) {
  const { proto3, Struct, Value, ListValue, Timestamp, Duration } = require('@bufbuild/protobuf');
  const metadata = extract(source), types = new Map(), enums = new Map();
  const known = new Map([['rJ', Struct]]);
  for (const [symbol, definition] of metadata.definitions) {
    if (definition.kind === 'Enum') enums.set(symbol, proto3.makeEnum(definition.name, definition.fields));
  }
  function convert(field) {
    const result = { ...field };
    if (field.T?._enum) {
      result.T = proto3.getEnumType(enums.get(field.T._enum) || proto3.makeEnum('unknown.' + field.T._enum, [{ no: 0, name: 'UNSPECIFIED' }]));
    }
    if (field.T?._ref) result.T = types.get(field.T._ref) || known.get(field.T._ref) || proto3.makeMessageType('unknown.' + field.T._ref, []);
    if (field.V) result.V = convert(field.V);
    return result;
  }
  for (const [symbol, definition] of metadata.definitions) {
    if (definition.kind === 'MessageType') types.set(symbol, proto3.makeMessageType(definition.name, () => definition.fields.map(convert)));
  }
  return {
    ...metadata,
    type(name) {
      const definition = metadata.byName.get(name);
      if (!definition) throw new Error('Missing Cursor schema: ' + name);
      return types.get(definition.symbol);
    },
  };
}

module.exports = { extract, compile };
