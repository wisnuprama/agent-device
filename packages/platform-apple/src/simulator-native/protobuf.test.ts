import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import { AppError } from '@agent-device/kernel/errors';

import {
  ProtobufReader,
  ProtobufWriter,
  PROTOBUF_WIRE_TYPES,
  decodeProtobufMessage,
  encodeProtobufMessage,
  protobufEnumField,
  protobufRepeatedEnumField,
  protobufScalarField,
  readProtobufBool,
  readProtobufBytes,
  readProtobufDouble,
  readProtobufInt32,
  readProtobufInt64,
  readProtobufString,
  readProtobufUint32,
  writeProtobufDouble,
  writeProtobufPackedVarints,
} from './protobuf.ts';

function expectProtocolError(action: () => unknown): AppError {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AppError);
  const appError = thrown as AppError;
  expect(appError.details).toMatchObject({
    reason: 'idb_protocol_error',
    dispatched: 'no',
  });
  return appError;
}

function encodeVarint(value: bigint | number): Buffer {
  return new ProtobufWriter().writeVarint(value).finish();
}

function decodeVarint(bytes: Uint8Array): bigint {
  return new ProtobufReader(bytes).readVarint();
}

describe('ProtobufWriter varints', () => {
  it.each([
    [0, [0x00]],
    [1, [0x01]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [300, [0xac, 0x02]],
    [0xffff_ffff, [0xff, 0xff, 0xff, 0xff, 0x0f]],
  ])('encodes %d as the canonical base-128 bytes', (value, expected) => {
    expect([...encodeVarint(value)]).toEqual(expected);
    expect(decodeVarint(encodeVarint(value))).toBe(BigInt(value));
  });

  it('encodes a uint64 above the safe integer range only as a bigint', () => {
    const maxUint64 = (1n << 64n) - 1n;
    expect([...encodeVarint(maxUint64)]).toEqual([...Array<number>(9).fill(0xff), 0x01]);
    expect(decodeVarint(encodeVarint(maxUint64))).toBe(maxUint64);

    const beyondSafe = 2n ** 53n + 1n;
    expect(decodeVarint(encodeVarint(beyondSafe))).toBe(beyondSafe);
    expectProtocolError(() => encodeVarint(Number.MAX_SAFE_INTEGER + 1));
  });

  it.each([
    ['negative', -1n],
    ['wider than uint64', 1n << 64n],
  ])('rejects a %s varint', (_label, value) => {
    expectProtocolError(() => encodeVarint(value));
  });

  it('reads a ten-byte varint whose final byte is 0x01', () => {
    const maxUint64 = (1n << 64n) - 1n;
    expect(decodeVarint(encodeVarint(maxUint64))).toBe(maxUint64);
  });
});

describe('ProtobufWriter signed integers', () => {
  it('sign-extends a negative int32 to the 64-bit varint protobuf uses', () => {
    const writer = new ProtobufWriter().writeInt32(1, -1);
    const reader = new ProtobufReader(writer.finish());
    expect(reader.readTag()).toEqual({ fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.varint });
    expect(reader.readVarint()).toBe((1n << 64n) - 1n);
  });

  it('round-trips int32 extremes', () => {
    for (const value of [0, 1, -1, 2_147_483_647, -2_147_483_648]) {
      const bytes = new ProtobufWriter().writeInt32(1, value).finish();
      const reader = new ProtobufReader(bytes);
      expect(readProtobufInt32(reader, reader.readTag(), 'value')).toBe(value);
    }
  });

  it('round-trips negative and extreme int64 values', () => {
    const values = [0n, 1n, -1n, -2n, (1n << 63n) - 1n, -(1n << 63n)];
    for (const value of values) {
      const bytes = new ProtobufWriter().writeInt64(1, value).finish();
      const reader = new ProtobufReader(bytes);
      expect(readProtobufInt64(reader, reader.readTag(), 'value')).toBe(Number(value));
    }
  });

  it('rejects an int32 that is not a safe 32-bit integer', () => {
    expectProtocolError(() => new ProtobufWriter().writeInt32(1, 2_147_483_648));
    expectProtocolError(() => new ProtobufWriter().writeInt32(1, 0.5));
  });
});

describe('ProtobufWriter doubles, strings, bytes and booleans', () => {
  it.each([0, -0.5, 1.5, 3.141592653589793, Number.MAX_VALUE])(
    'round-trips the double %d',
    (value) => {
      const bytes = new ProtobufWriter().writeDouble(1, value).finish();
      const reader = new ProtobufReader(bytes);
      expect(readProtobufDouble(reader, reader.readTag(), 'value')).toBe(value);
    },
  );

  it('writes a double tag as fixed64', () => {
    const reader = new ProtobufReader(new ProtobufWriter().writeDouble(3, 1.25).finish());
    expect(reader.readTag()).toEqual({ fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.fixed64 });
  });

  it('omits a proto3 default double of 0 through the field helper', () => {
    const writer = new ProtobufWriter();
    writeProtobufDouble(writer, 1, 0);
    writeProtobufDouble(writer, 2, undefined);
    expect(writer.finish()).toHaveLength(0);
  });

  it.each(['plain ascii', 'héllo', 'emoji 👋🏽 in a string', ''])(
    'round-trips the string %j as UTF-8',
    (value) => {
      const bytes = new ProtobufWriter().writeString(1, value).finish();
      const reader = new ProtobufReader(bytes);
      expect(readProtobufString(reader, reader.readTag(), 'value')).toBe(value);
    },
  );

  it('round-trips arbitrary bytes without copying surprises', () => {
    const value = Buffer.from([0x00, 0xff, 0x80, 0x7f, 0x01]);
    const bytes = new ProtobufWriter().writeBytes(2, value).finish();
    const reader = new ProtobufReader(bytes);
    const tag = reader.readTag();
    expect(tag).toEqual({ fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited });
    expect(readProtobufBytes(reader, tag, 'value')).toEqual(value);
  });

  it('round-trips booleans', () => {
    for (const value of [true, false]) {
      const bytes = new ProtobufWriter().writeBool(4, value).finish();
      const reader = new ProtobufReader(bytes);
      expect(readProtobufBool(reader, reader.readTag(), 'flag')).toBe(value);
    }
  });

  it('round-trips uint32 through the typed reader', () => {
    const bytes = new ProtobufWriter().writeUint32(6, 0xffff_ffff).finish();
    const reader = new ProtobufReader(bytes);
    expect(readProtobufUint32(reader, reader.readTag(), 'value')).toBe(0xffff_ffff);
  });
});

describe('ProtobufWriter nested messages and maps', () => {
  it('embeds a writer-built message and reads it as a sub-reader', () => {
    const inner = new ProtobufWriter().writeString(1, 'inner').writeUint32(2, 9);
    const outer = new ProtobufWriter().writeMessage(3, inner).writeString(4, 'tail').finish();

    const reader = new ProtobufReader(outer);
    const first = reader.readTag();
    expect(first).toEqual({ fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited });
    const sub = reader.readSubReader();
    expect(readProtobufString(sub, sub.readTag(), 'name')).toBe('inner');
    expect(readProtobufUint32(sub, sub.readTag(), 'count')).toBe(9);
    expect(sub.hasMore()).toBe(false);

    expect(readProtobufString(reader, reader.readTag(), 'tail')).toBe('tail');
    expect(reader.hasMore()).toBe(false);
  });

  it('encodes a map<string, string> entry as key field 1 and value field 2', () => {
    const bytes = new ProtobufWriter().writeMapEntryStringString(1, 'env', 'production').finish();
    const reader = new ProtobufReader(bytes);
    expect(reader.readTag()).toEqual({
      fieldNumber: 1,
      wireType: PROTOBUF_WIRE_TYPES.lengthDelimited,
    });
    const entry = reader.readSubReader();
    expect(readProtobufString(entry, entry.readTag(), 'key')).toBe('env');
    expect(readProtobufString(entry, entry.readTag(), 'value')).toBe('production');
    expect(entry.hasMore()).toBe(false);
  });

  it('omits empty map keys and values, as proto3 does', () => {
    const bytes = new ProtobufWriter().writeMapEntryStringString(1, '', '').finish();
    const reader = new ProtobufReader(bytes);
    reader.readTag();
    expect(reader.readSubReader().hasMore()).toBe(false);
  });

  it('round-trips a packed repeated enum field', () => {
    const guard = (value: number): value is number => [0, 1, 2].includes(value);
    const specs = [protobufRepeatedEnumField('modes', 4, guard)];
    const bytes = encodeProtobufMessage(specs, { modes: [0, 1, 2] });

    const reader = new ProtobufReader(bytes);
    expect(reader.readTag()).toEqual({
      fieldNumber: 4,
      wireType: PROTOBUF_WIRE_TYPES.lengthDelimited,
    });

    const decoded = decodeProtobufMessage<{ modes: number[] }>(bytes, specs);
    expect(decoded).toEqual({ modes: [0, 1, 2] });
  });

  it('writes packed varints as one length-delimited field', () => {
    const writer = new ProtobufWriter();
    writeProtobufPackedVarints(writer, 7, [1, 127, 128]);
    const reader = new ProtobufReader(writer.finish());
    expect(reader.readTag()).toEqual({
      fieldNumber: 7,
      wireType: PROTOBUF_WIRE_TYPES.lengthDelimited,
    });
    const packed = reader.readSubReader();
    const values: bigint[] = [];
    while (packed.hasMore()) values.push(packed.readVarint());
    expect(values).toEqual([1n, 127n, 128n]);
  });

  it('decodes an unpacked repeated enum field too', () => {
    const guard = (value: number): value is number => [0, 1, 2].includes(value);
    const writer = new ProtobufWriter().writeUint32(4, 0).writeUint32(4, 2);
    const decoded = decodeProtobufMessage<{ modes: number[] }>(writer.finish(), [
      protobufRepeatedEnumField('modes', 4, guard),
    ]);
    expect(decoded).toEqual({ modes: [0, 2] });
  });
});

describe('proto3 open enum decoding', () => {
  const guard = (value: number): value is number => [0, 1].includes(value);

  it('drops an unknown value from a packed repeated enum instead of failing', () => {
    const writer = new ProtobufWriter();
    writeProtobufPackedVarints(writer, 4, [0, 1, 99]);
    const decoded = decodeProtobufMessage<{ modes?: number[] }>(writer.finish(), [
      protobufRepeatedEnumField('modes', 4, guard),
    ]);
    expect(decoded).toEqual({ modes: [0, 1] });
  });

  it('drops an unknown value from an unpacked repeated enum instead of failing', () => {
    const bytes = new ProtobufWriter().writeUint32(4, 1).writeUint32(4, 42).finish();
    const decoded = decodeProtobufMessage<{ modes?: number[] }>(bytes, [
      protobufRepeatedEnumField('modes', 4, guard),
    ]);
    expect(decoded).toEqual({ modes: [1] });
  });

  it('falls back to zero for an unknown scalar enum', () => {
    const bytes = new ProtobufWriter().writeUint32(1, 99).finish();
    const decoded = decodeProtobufMessage<{ mode?: number }>(bytes, [
      protobufEnumField('mode', 1, guard),
    ]);
    expect(decoded).toEqual({ mode: 0 });
  });

  it('keeps the encoding guards strict for unknown enum values', () => {
    expectProtocolError(() =>
      encodeProtobufMessage([protobufEnumField('mode', 1, guard)], { mode: 99 }),
    );
    expectProtocolError(() =>
      encodeProtobufMessage([protobufRepeatedEnumField('modes', 4, guard)], { modes: [0, 99] }),
    );
  });
});

describe('unknown field skipping', () => {
  it.each([
    ['varint', PROTOBUF_WIRE_TYPES.varint, Buffer.from([0x28, 0x96, 0x01])],
    [
      'fixed64',
      PROTOBUF_WIRE_TYPES.fixed64,
      Buffer.from([0x29, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
    ],
    [
      'length-delimited',
      PROTOBUF_WIRE_TYPES.lengthDelimited,
      Buffer.from([0x2a, 0x03, 0x41, 0x42, 0x43]),
    ],
    ['fixed32', PROTOBUF_WIRE_TYPES.fixed32, Buffer.from([0x2d, 0x01, 0x02, 0x03, 0x04])],
  ] as const)('skips a %s field', (_label, _wireType, bytes) => {
    const reader = new ProtobufReader(bytes);
    const tag = reader.readTag();
    reader.skipField(tag.wireType);
    expect(reader.hasMore()).toBe(false);
  });

  it('skips every unknown wire type inside a message that also carries a known field', () => {
    const writer = new ProtobufWriter()
      .writeUint64(10, 7)
      .writeDouble(11, 1.5)
      .writeString(12, 'skip me')
      .writeString(1, 'kept');
    const withFixed32 = Buffer.concat([
      writer.finish(),
      Buffer.from([0x6d, 0x01, 0x02, 0x03, 0x04]),
    ]);

    const decoded = decodeProtobufMessage<{ name?: string }>(withFixed32, [
      protobufScalarField('name', 1, 'string'),
    ]);
    expect(decoded).toEqual({ name: 'kept' });
  });
});

describe('malformed protobuf inputs', () => {
  it('rejects a truncated varint', () => {
    expectProtocolError(() => new ProtobufReader(Buffer.from([0x80])).readTag());
  });

  it('rejects a varint wider than ten bytes', () => {
    expectProtocolError(() => new ProtobufReader(Buffer.alloc(11, 0x80)).readVarint());
  });

  it('rejects a ten-byte varint whose last byte exceeds the 64-bit range', () => {
    const bytes = Buffer.from([...Array<number>(9).fill(0x80), 0x02]);
    expectProtocolError(() => new ProtobufReader(bytes).readVarint());
  });

  it('rejects length-delimited bytes that run past the message end', () => {
    expectProtocolError(() => {
      const reader = new ProtobufReader(Buffer.from([0x0a, 0x05, 0x01, 0x02]));
      reader.readTag();
      reader.readBytes();
    });
  });

  it('rejects a truncated fixed64', () => {
    expectProtocolError(() => {
      const reader = new ProtobufReader(Buffer.from([0x09, 0x01, 0x02, 0x03]));
      reader.readTag();
      reader.readDouble();
    });
  });

  it('rejects a truncated fixed32', () => {
    expectProtocolError(() => {
      const reader = new ProtobufReader(Buffer.from([0x0d, 0x01, 0x02]));
      reader.readTag();
      reader.skipField(PROTOBUF_WIRE_TYPES.fixed32);
    });
  });

  it.each([3, 4, 6, 7])('rejects invalid wire type %d on a tag', (wireType) => {
    expectProtocolError(() => new ProtobufReader(Buffer.from([(1 << 3) | wireType])).readTag());
  });

  it('rejects field number 0', () => {
    expectProtocolError(() => new ProtobufReader(Buffer.from([0x00])).readTag());
  });

  it('rejects a length-delimited string that is not valid UTF-8', () => {
    expectProtocolError(() => {
      const reader = new ProtobufReader(Buffer.from([0x0a, 0x01, 0xff]));
      readProtobufString(reader, reader.readTag(), 'value');
    });
  });

  it('rejects a field whose wire type does not match the schema', () => {
    const bytes = new ProtobufWriter().writeUint32(1, 5).finish();
    expectProtocolError(() => {
      const reader = new ProtobufReader(bytes);
      readProtobufString(reader, reader.readTag(), 'value');
    });
  });

  it('rejects an oversized uint32 varint on read', () => {
    const bytes = new ProtobufWriter().writeVarint((1n << 32n) + 1n).finish();
    expectProtocolError(() => {
      const reader = new ProtobufReader(bytes);
      readProtobufUint32(reader, reader.readTag(), 'value');
    });
  });
});

describe('ProtobufWriter argument validation', () => {
  it.each([
    ['field number 0', () => new ProtobufWriter().writeTag(0, PROTOBUF_WIRE_TYPES.varint)],
    ['field number above the maximum', () => new ProtobufWriter().writeTag(0x2000_0000, 0)],
    ['wire type 3', () => new ProtobufWriter().writeTag(1, 3)],
    ['negative uint32', () => new ProtobufWriter().writeUint32(1, -1)],
    ['fractional uint32', () => new ProtobufWriter().writeUint32(1, 1.5)],
    ['uint64 above the range', () => new ProtobufWriter().writeUint64(1, 1n << 64n)],
    ['int64 below the range', () => new ProtobufWriter().writeInt64(1, -(1n << 63n) - 1n)],
  ] as const)('rejects %s', (_label, action) => {
    expectProtocolError(action);
  });
});
