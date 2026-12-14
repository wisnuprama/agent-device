import { Buffer } from 'node:buffer';

import type { AppError } from '@agent-device/kernel/errors';

import { SIMULATOR_NATIVE_REASONS, simulatorNativeError } from './errors.ts';

/** The protobuf wire types this codec reads and writes. Groups (3/4) are never produced. */
export const PROTOBUF_WIRE_TYPES = {
  varint: 0,
  fixed64: 1,
  lengthDelimited: 2,
  fixed32: 5,
} as const;

/** One protobuf wire type value. */
export type IdbProtobufWireType = (typeof PROTOBUF_WIRE_TYPES)[keyof typeof PROTOBUF_WIRE_TYPES];

/** One decoded field tag. */
export type IdbProtobufTag = Readonly<{ fieldNumber: number; wireType: number }>;

const MAX_FIELD_NUMBER = 0x1fff_ffff;
const MAX_TAG = 0xffff_ffffn;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);
const MAX_INT32 = 0x7fff_ffff;
const MIN_INT32 = -0x8000_0000;
const MAX_VARINT_BYTES = 10;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** One protobuf wire failure, classified as a protocol error that provably reached no device. */
function protocolFailure(message: string, cause?: unknown): AppError {
  return simulatorNativeError('COMMAND_FAILED', message, {
    reason: SIMULATOR_NATIVE_REASONS.protocolError.reason,
    dispatched: 'no',
    cause,
  });
}

function requireInteger(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw protocolFailure(`${label} must be an integer in [${min}, ${max}]; got ${String(value)}`);
  }
}

function toBigInt(value: bigint | number, label: string): bigint {
  if (typeof value === 'bigint') return value;
  if (!Number.isSafeInteger(value)) {
    throw protocolFailure(`${label} must be a safe integer; got ${String(value)}`);
  }
  return BigInt(value);
}

/**
 * A minimal protobuf v3 wire writer. Scalars take their field number and write their own tag, so a
 * message encoder reads as one method call per field. `finish` never mutates the writer, so a
 * builder that is embedded twice produces the same bytes.
 */
export class ProtobufWriter {
  private readonly chunks: Buffer[] = [];

  /** Writes one field tag. */
  writeTag(fieldNumber: number, wireType: number): this {
    requireInteger(fieldNumber, 1, MAX_FIELD_NUMBER, 'fieldNumber');
    if (!isWireType(wireType)) {
      throw protocolFailure(`Unsupported protobuf wire type ${wireType}`);
    }
    return this.writeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
  }

  /** Writes one raw base-128 varint with no tag. */
  writeVarint(value: bigint | number): this {
    const normalized = toBigInt(value, 'varint');
    if (normalized < 0n || normalized > MAX_UINT64) {
      throw protocolFailure(`Varint value ${normalized} is outside the uint64 range`);
    }
    const bytes: number[] = [];
    let remaining = normalized;
    do {
      const byte = Number(remaining & 0x7fn);
      remaining >>= 7n;
      bytes.push(remaining === 0n ? byte : byte | 0x80);
    } while (remaining !== 0n);
    this.chunks.push(Buffer.from(bytes));
    return this;
  }

  /** Writes a `uint32` field. */
  writeUint32(fieldNumber: number, value: number): this {
    requireInteger(value, 0, 0xffff_ffff, 'uint32');
    return this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.varint).writeVarint(value);
  }

  /** Writes a `uint64` field; numbers must be safe integers, so a wide value must be a bigint. */
  writeUint64(fieldNumber: number, value: bigint | number): this {
    const normalized = toBigInt(value, 'uint64');
    if (normalized < 0n || normalized > MAX_UINT64) {
      throw protocolFailure(`uint64 value ${normalized} is outside the uint64 range`);
    }
    return this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.varint).writeVarint(normalized);
  }

  /** Writes an `int64` field as its two's complement 64-bit varint. */
  writeInt64(fieldNumber: number, value: bigint | number): this {
    const normalized = toBigInt(value, 'int64');
    if (normalized < MIN_INT64 || normalized > MAX_INT64) {
      throw protocolFailure(`int64 value ${normalized} is outside the int64 range`);
    }
    return this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.varint).writeVarint(
      BigInt.asUintN(64, normalized),
    );
  }

  /** Writes an `int32` field; a negative value is sign-extended to the 64-bit varint protobuf uses. */
  writeInt32(fieldNumber: number, value: number): this {
    requireInteger(value, MIN_INT32, MAX_INT32, 'int32');
    return this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.varint).writeVarint(
      BigInt.asUintN(64, BigInt(value)),
    );
  }

  /** Writes a `bool` field as 1 or 0. */
  writeBool(fieldNumber: number, value: boolean): this {
    return this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.varint).writeVarint(value ? 1 : 0);
  }

  /** Writes a `double` field as a little-endian fixed64. */
  writeDouble(fieldNumber: number, value: number): this {
    this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.fixed64);
    const chunk = Buffer.allocUnsafe(8);
    chunk.writeDoubleLE(value, 0);
    this.chunks.push(chunk);
    return this;
  }

  /** Writes a `string` field as UTF-8 length-delimited bytes. */
  writeString(fieldNumber: number, value: string): this {
    return this.writeBytes(fieldNumber, Buffer.from(value, 'utf8'));
  }

  /** Writes a `bytes` field as length-delimited bytes. */
  writeBytes(fieldNumber: number, value: Uint8Array): this {
    this.writeTag(fieldNumber, PROTOBUF_WIRE_TYPES.lengthDelimited);
    this.writeVarint(value.byteLength);
    this.chunks.push(
      Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength),
    );
    return this;
  }

  /** Writes an embedded message field from its bytes or from another builder. */
  writeMessage(fieldNumber: number, message: Buffer | ProtobufWriter): this {
    return this.writeBytes(
      fieldNumber,
      message instanceof ProtobufWriter ? message.finish() : message,
    );
  }

  /** Writes one `map<string, string>` entry as a length-delimited key/value message. */
  writeMapEntryStringString(fieldNumber: number, key: string, value: string): this {
    const entry = new ProtobufWriter();
    if (key.length > 0) entry.writeString(1, key);
    if (value.length > 0) entry.writeString(2, value);
    return this.writeMessage(fieldNumber, entry);
  }

  /** The encoded message. */
  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/**
 * A strict protobuf v3 wire reader. Every read checks the message bounds; a truncated varint, a
 * varint wider than 64 bits, an out-of-bounds length, or an unknown wire type is a protocol error.
 */
export class ProtobufReader {
  private readonly buffer: Buffer;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.buffer = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** Whether at least one byte remains unread. */
  hasMore(): boolean {
    return this.offset < this.buffer.length;
  }

  /** Reads one field tag. A tag for field 0 or an unsupported wire type is a protocol error. */
  readTag(): IdbProtobufTag {
    const tag = this.readVarint();
    if (tag < 1n || tag > MAX_TAG) {
      throw protocolFailure(`Field tag ${tag} is outside the valid tag range`);
    }
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) {
      throw protocolFailure(`Field number ${fieldNumber} is outside the valid range`);
    }
    if (!isWireType(wireType)) {
      throw protocolFailure(`Unsupported protobuf wire type ${wireType}`);
    }
    return { fieldNumber, wireType };
  }

  /** Reads one base-128 varint as an unsigned 64-bit value. */
  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
      if (this.offset >= this.buffer.length) {
        throw protocolFailure('Truncated varint');
      }
      const byte = this.buffer.readUInt8(this.offset);
      this.offset += 1;
      if (index === MAX_VARINT_BYTES - 1 && byte > 1) {
        throw protocolFailure('Varint exceeds 64 bits');
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw protocolFailure('Varint exceeds 10 bytes');
  }

  /** Reads a `uint32` varint; a value above 2^32-1 is a protocol error. */
  readUint32(): number {
    const value = this.readVarint();
    if (value > 0xffff_ffffn) {
      throw protocolFailure(`Varint value ${value} exceeds the uint32 range`);
    }
    return Number(value);
  }

  /** Reads a `uint64` varint as a JavaScript number, lossy above 2^53-1. */
  readUint64Number(): number {
    return Number(this.readVarint());
  }

  /** Reads an `int32` varint as its signed 32-bit value. */
  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarint()));
  }

  /** Reads a `bool` varint. */
  readBool(): boolean {
    return this.readVarint() !== 0n;
  }

  /** Reads a `double` as a little-endian fixed64. */
  readDouble(): number {
    this.requireBytes(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  /** Reads length-delimited bytes without copying. */
  readBytes(): Buffer {
    const length = this.readLength();
    const bytes = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }

  /** Reads a length-delimited string; invalid UTF-8 is a protocol error. */
  readString(): string {
    const bytes = this.readBytes();
    try {
      return UTF8_DECODER.decode(bytes);
    } catch (error) {
      throw protocolFailure('String field is not valid UTF-8', error);
    }
  }

  /** Reads a length-delimited embedded message as its own reader. */
  readSubReader(): ProtobufReader {
    return new ProtobufReader(this.readBytes());
  }

  /** Advances past one field of `wireType` without decoding it. */
  skipField(wireType: number): void {
    switch (wireType) {
      case PROTOBUF_WIRE_TYPES.varint:
        this.readVarint();
        return;
      case PROTOBUF_WIRE_TYPES.fixed64:
        this.requireBytes(8);
        this.offset += 8;
        return;
      case PROTOBUF_WIRE_TYPES.lengthDelimited:
        this.readBytes();
        return;
      case PROTOBUF_WIRE_TYPES.fixed32:
        this.requireBytes(4);
        this.offset += 4;
        return;
      default:
        throw protocolFailure(`Cannot skip unsupported protobuf wire type ${wireType}`);
    }
  }

  private readLength(): number {
    const raw = this.readVarint();
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw protocolFailure(`Length ${raw} exceeds the readable range`);
    }
    const length = Number(raw);
    if (length > this.buffer.length - this.offset) {
      throw protocolFailure(
        `Length ${length} exceeds the ${this.buffer.length - this.offset} bytes that remain`,
      );
    }
    return length;
  }

  private requireBytes(count: number): void {
    if (count > this.buffer.length - this.offset) {
      throw protocolFailure(
        `Need ${count} bytes but only ${this.buffer.length - this.offset} remain`,
      );
    }
  }
}

function isWireType(value: number): value is IdbProtobufWireType {
  return (
    value === PROTOBUF_WIRE_TYPES.varint ||
    value === PROTOBUF_WIRE_TYPES.fixed64 ||
    value === PROTOBUF_WIRE_TYPES.lengthDelimited ||
    value === PROTOBUF_WIRE_TYPES.fixed32
  );
}

/**
 * Checks one decoded tag's wire type. A field that arrives with another wire type is a protocol
 * error, and `label` names the field in the message so the reader can find the producer.
 */
export function expectProtobufWireType(
  tag: IdbProtobufTag,
  expected: IdbProtobufWireType,
  label: string,
): void {
  if (tag.wireType !== expected) {
    throw fieldFailure(label, `expected wire type ${expected}, read ${tag.wireType}`);
  }
}

/** Reads one length-delimited string field. */
export function readProtobufString(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): string {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.lengthDelimited, label);
  return reader.readString();
}

/** Reads one length-delimited bytes field. */
export function readProtobufBytes(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): Buffer {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.lengthDelimited, label);
  return reader.readBytes();
}

/** Reads one varint bool field. */
export function readProtobufBool(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): boolean {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  return reader.readBool();
}

/** Reads one varint uint32 field. */
export function readProtobufUint32(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): number {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  return reader.readUint32();
}

/** Reads one varint uint64 field as a JavaScript number, lossy above 2^53-1. */
export function readProtobufUint64(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): number {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  return reader.readUint64Number();
}

/** Reads one varint int32 field as its signed 32-bit value. */
export function readProtobufInt32(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): number {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  return reader.readInt32();
}

/** Reads one varint int64 field as a JavaScript number, lossy above 2^53-1. */
export function readProtobufInt64(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): number {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  return Number(BigInt.asIntN(64, reader.readVarint()));
}

/** Reads one fixed64 double field. */
export function readProtobufDouble(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
): number {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.fixed64, label);
  return reader.readDouble();
}

/** Writes one double field unless it holds its proto3 default of 0. */
export function writeProtobufDouble(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: number | undefined,
): void {
  if (value !== undefined && value !== 0) writer.writeDouble(fieldNumber, value);
}

/** Writes one string field unless it holds its proto3 default of "". */
export function writeProtobufString(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: string | undefined,
): void {
  if (value !== undefined && value.length > 0) writer.writeString(fieldNumber, value);
}

/** Writes one bytes field unless it holds its proto3 default of no bytes. */
export function writeProtobufBytes(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: Uint8Array | undefined,
): void {
  if (value !== undefined && value.byteLength > 0) writer.writeBytes(fieldNumber, value);
}

/** Writes one bool field unless it holds its proto3 default of false. */
export function writeProtobufBool(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: boolean | undefined,
): void {
  if (value === true) writer.writeBool(fieldNumber, true);
}

/** Writes one uint32 field unless it holds its proto3 default of 0. */
export function writeProtobufUint32(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: number | undefined,
): void {
  if (value !== undefined && value !== 0) writer.writeUint32(fieldNumber, value);
}

/** Writes one uint64 field unless it holds its proto3 default of 0. */
export function writeProtobufUint64(
  writer: ProtobufWriter,
  fieldNumber: number,
  value: number | undefined,
): void {
  if (value !== undefined && value !== 0) writer.writeUint64(fieldNumber, value);
}

/** Writes one packed repeated-varint field, the proto3 encoding for repeated enums. */
export function writeProtobufPackedVarints(
  writer: ProtobufWriter,
  fieldNumber: number,
  values: readonly number[] | undefined,
): void {
  if (values === undefined || values.length === 0) return;
  const packed = new ProtobufWriter();
  for (const value of values) packed.writeVarint(value);
  writer.writeMessage(fieldNumber, packed);
}

function fieldFailure(label: string, message: string): Error {
  return protocolFailure(`Protobuf field ${label}: ${message}`);
}

/** One scalar protobuf field kind a schema table can describe. */
export type ProtobufScalarKind =
  | 'string'
  | 'bytes'
  | 'bool'
  | 'uint32'
  | 'uint64'
  | 'int32'
  | 'int64'
  | 'double';

/** A predicate that narrows an open proto3 enum value to its declared numbers. */
export type ProtobufEnumGuard = (value: number) => value is number;

/** Encodes one nested message value for a schema table. */
export type ProtobufMessageEncoder = (value: any) => Buffer;

/** Decodes one nested message value for a schema table. */
export type ProtobufMessageDecoder = (bytes: Uint8Array) => unknown;

/**
 * One field of a schema table: its state key, its wire field number, and its kind. A repeated
 * field appends each arriving value; a singular field replaces the previous one.
 */
export type ProtobufFieldSpec<K extends string = string> =
  | readonly [key: K, fieldNumber: number, kind: ProtobufScalarKind]
  | readonly [key: K, fieldNumber: number, kind: 'repeatedString']
  | readonly [key: K, fieldNumber: number, kind: 'enum' | 'repeatedEnum', guard: ProtobufEnumGuard]
  | readonly [
      key: K,
      fieldNumber: number,
      kind: 'message' | 'repeatedMessage',
      encode: ProtobufMessageEncoder,
      decode: ProtobufMessageDecoder,
    ];

/** Declares one scalar field of a schema table. */
export function protobufScalarField<K extends string>(
  key: K,
  fieldNumber: number,
  kind: ProtobufScalarKind,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, kind];
}

/** Declares one enum field of a schema table. */
export function protobufEnumField<K extends string>(
  key: K,
  fieldNumber: number,
  guard: ProtobufEnumGuard,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, 'enum', guard];
}

/** Declares one packed repeated-enum field of a schema table. */
export function protobufRepeatedEnumField<K extends string>(
  key: K,
  fieldNumber: number,
  guard: ProtobufEnumGuard,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, 'repeatedEnum', guard];
}

/** Declares one repeated string field of a schema table. */
export function protobufRepeatedStringField<K extends string>(
  key: K,
  fieldNumber: number,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, 'repeatedString'];
}

/** Declares one embedded message field of a schema table. */
export function protobufMessageField<K extends string>(
  key: K,
  fieldNumber: number,
  encode: ProtobufMessageEncoder,
  decode: ProtobufMessageDecoder,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, 'message', encode, decode];
}

/** Declares one repeated embedded message field of a schema table. */
export function protobufRepeatedMessageField<K extends string>(
  key: K,
  fieldNumber: number,
  encode: ProtobufMessageEncoder,
  decode: ProtobufMessageDecoder,
): ProtobufFieldSpec<K> {
  return [key, fieldNumber, 'repeatedMessage', encode, decode];
}

/** Types a schema table against a message type, so a misspelled key does not compile. */
export function protobufSchema<T>(
  specs: readonly ProtobufFieldSpec<keyof T & string>[],
): readonly ProtobufFieldSpec[] {
  return specs;
}

/** Builds one message buffer from a builder. */
export function protobufMessage(build: (writer: ProtobufWriter) => void): Buffer {
  const writer = new ProtobufWriter();
  build(writer);
  return writer.finish();
}

/** Encodes one message from its schema table. */
export function encodeProtobufMessage<T>(specs: readonly ProtobufFieldSpec[], value: T): Buffer {
  return protobufMessage((writer) => {
    const record = value as Record<string, unknown>;
    for (const spec of specs) writeProtobufField(writer, spec, record[spec[0]]);
  });
}

/**
 * Decodes one message from its schema table. Unknown fields are skipped; a repeated field appends
 * to the values already in `initial`, and every other field replaces its state entry. A proto3 enum
 * is open: a value the guard does not declare is kept as the enum's zero default, never rejected.
 */
export function decodeProtobufMessage<T>(
  bytes: Uint8Array,
  specs: readonly ProtobufFieldSpec[],
  initial: Record<string, unknown> = {},
): T {
  const state: Record<string, unknown> = { ...initial };
  const byField = new Map<number, ProtobufFieldSpec>(specs.map((spec) => [spec[1], spec]));
  const reader = new ProtobufReader(bytes);
  while (reader.hasMore()) {
    const tag = reader.readTag();
    const spec = byField.get(tag.fieldNumber);
    if (spec === undefined) reader.skipField(tag.wireType);
    else {
      const key = spec[0];
      const current = Array.isArray(state[key]) ? state[key] : [];
      if (spec[2] === 'repeatedEnum') {
        state[key] = [...(current as number[]), ...readSchemaEnumValues(spec, reader, tag)];
      } else if (spec[2] === 'repeatedMessage') {
        state[key] = [...(current as unknown[]), readSchemaField(spec, reader, tag)];
      } else if (spec[2] === 'repeatedString') {
        state[key] = [...(current as string[]), readProtobufString(reader, tag, key)];
      } else {
        state[key] = readSchemaField(spec, reader, tag);
      }
    }
  }
  return state as T;
}

function readSchemaField(
  spec: ProtobufFieldSpec,
  reader: ProtobufReader,
  tag: IdbProtobufTag,
): unknown {
  const label = spec[0];
  switch (spec[2]) {
    case 'string':
      return readProtobufString(reader, tag, label);
    case 'bytes':
      return readProtobufBytes(reader, tag, label);
    case 'bool':
      return readProtobufBool(reader, tag, label);
    case 'uint32':
      return readProtobufUint32(reader, tag, label);
    case 'uint64':
      return readProtobufUint64(reader, tag, label);
    case 'int32':
      return readProtobufInt32(reader, tag, label);
    case 'int64':
      return readProtobufInt64(reader, tag, label);
    case 'double':
      return readProtobufDouble(reader, tag, label);
    case 'repeatedString':
      return readProtobufString(reader, tag, label);
    case 'enum':
      return readSchemaEnum(spec, reader, tag);
    case 'message':
    case 'repeatedMessage':
      expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.lengthDelimited, label);
      return spec[4](reader.readBytes());
    case 'repeatedEnum':
      throw protocolFailure(`Protobuf field ${label}: repeated enum read out of its table`);
  }
}

/**
 * Reads one scalar open enum. The wire may carry a value a newer companion added, so an
 * unrecognized value falls back to `0`, the proto3 zero default, instead of failing the decode.
 */
function readSchemaEnum(
  spec: ProtobufFieldSpec,
  reader: ProtobufReader,
  tag: IdbProtobufTag,
): number {
  const guard = spec[3] as ProtobufEnumGuard;
  const label = spec[0];
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  const value = reader.readUint32();
  return guard(value) ? value : 0;
}

/**
 * Reads one repeated open enum, packed or not. The varints stay in the field; only values the
 * guard does not declare are dropped, so a newer companion's additions cannot fail a decode.
 */
function readSchemaEnumValues(
  spec: ProtobufFieldSpec,
  reader: ProtobufReader,
  tag: IdbProtobufTag,
): number[] {
  const guard = spec[3] as ProtobufEnumGuard;
  const label = spec[0];
  if (tag.wireType === PROTOBUF_WIRE_TYPES.lengthDelimited) {
    const packed = reader.readSubReader();
    const values: number[] = [];
    while (packed.hasMore()) {
      const value = packed.readUint32();
      if (guard(value)) values.push(value);
    }
    return values;
  }
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  const value = reader.readUint32();
  return guard(value) ? [value] : [];
}

function requireEnumValue(spec: ProtobufFieldSpec, value: number): void {
  const guard = spec[3] as ProtobufEnumGuard;
  if (!guard(value)) throw fieldFailure(spec[0], `unknown enum value ${String(value)}`);
}

function writeProtobufField(writer: ProtobufWriter, spec: ProtobufFieldSpec, value: unknown): void {
  if (value === undefined) return;
  switch (spec[2]) {
    case 'string':
      writeProtobufString(writer, spec[1], value as string);
      return;
    case 'bytes':
      writeProtobufBytes(writer, spec[1], value as Uint8Array);
      return;
    case 'bool':
      writeProtobufBool(writer, spec[1], value as boolean);
      return;
    case 'uint32':
      writeProtobufUint32(writer, spec[1], value as number);
      return;
    case 'uint64':
      writeProtobufUint64(writer, spec[1], value as number);
      return;
    case 'int32':
      if (value !== 0) writer.writeInt32(spec[1], value as number);
      return;
    case 'int64':
      if (value !== 0) writer.writeInt64(spec[1], value as number);
      return;
    case 'double':
      writeProtobufDouble(writer, spec[1], value as number);
      return;
    case 'enum': {
      requireEnumValue(spec, value as number);
      writeProtobufUint32(writer, spec[1], value as number);
      return;
    }
    case 'repeatedEnum': {
      for (const item of value as readonly number[]) requireEnumValue(spec, item);
      writeProtobufPackedVarints(writer, spec[1], value as readonly number[]);
      return;
    }
    case 'repeatedString':
      for (const item of value as readonly string[]) writer.writeString(spec[1], item);
      return;
    case 'message':
      writer.writeMessage(spec[1], spec[3](value));
      return;
    case 'repeatedMessage':
      for (const item of value as readonly unknown[]) writer.writeMessage(spec[1], spec[3](item));
      return;
  }
}
