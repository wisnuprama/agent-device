import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import { AppError } from '@agent-device/kernel/errors';

import * as idb from './idb-proto.ts';
import { PROTOBUF_WIRE_TYPES, ProtobufReader, ProtobufWriter } from './protobuf.ts';

type RawTag = Readonly<{ fieldNumber: number; wireType: number }>;

function topLevelTags(bytes: Uint8Array): RawTag[] {
  const reader = new ProtobufReader(bytes);
  const tags: RawTag[] = [];
  while (reader.hasMore()) {
    const tag = reader.readTag();
    tags.push(tag);
    reader.skipField(tag.wireType);
  }
  return tags;
}

function fieldNumbers(bytes: Uint8Array): number[] {
  return topLevelTags(bytes).map((tag) => tag.fieldNumber);
}

function bytesOfField(bytes: Uint8Array, fieldNumber: number): Buffer[] {
  const reader = new ProtobufReader(bytes);
  const found: Buffer[] = [];
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (tag.fieldNumber === fieldNumber && tag.wireType === PROTOBUF_WIRE_TYPES.lengthDelimited) {
      found.push(reader.readBytes());
    } else {
      reader.skipField(tag.wireType);
    }
  }
  return found;
}

describe('wire field numbers match proto/idb.proto', () => {
  it('places HIDEvent.hinge at field 8', () => {
    const bytes = idb.encodeIdbHidEvent({ kind: 'hinge', hinge: { angle: 45 } });
    expect(topLevelTags(bytes)).toEqual([
      { fieldNumber: 8, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
    ]);
    const [hinge] = bytesOfField(bytes, 8);
    expect(hinge).toBeDefined();
    expect(topLevelTags(hinge ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
    ]);
  });

  it('places HIDEvent.text at field 9', () => {
    const bytes = idb.encodeIdbHidEvent({ kind: 'text', text: { text: 'hi', layout: 'us' } });
    expect(topLevelTags(bytes)).toEqual([
      { fieldNumber: 9, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
    ]);
    const [text] = bytesOfField(bytes, 9);
    expect(text).toBeDefined();
    expect(topLevelTags(text ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
    ]);
  });

  it('places CompanionInfo.screenshotAppContext at 12 and hidText at 13', () => {
    const bytes = idb.encodeIdbCompanionInfo({ screenshotAppContext: true, hidText: true });
    expect(topLevelTags(bytes)).toEqual([
      { fieldNumber: 12, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 13, wireType: PROTOBUF_WIRE_TYPES.varint },
    ]);
  });

  it('places TargetDescription.displays at field 11', () => {
    const bytes = idb.encodeIdbTargetDescription({
      udid: 'SIM-UDID',
      displays: [
        {
          uniqueId: 'display-1',
          name: 'Primary',
          active: true,
          width: 390,
          height: 844,
          density: 3,
        },
      ],
    });
    expect(fieldNumbers(bytes)).toEqual([1, 11]);
    const [display] = bytesOfField(bytes, 11);
    expect(display).toBeDefined();
    expect(topLevelTags(display ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
      { fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 5, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 6, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 7, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
    ]);
  });

  it('places every ScreenshotRequest field including crop, scaleFactor, fit and unit', () => {
    const factor = idb.encodeIdbScreenshotRequest({
      format: idb.IDB_SCREENSHOT_FORMATS.JPEG,
      compressionQuality: 0.5,
      crop: { x: 1, y: 2, width: 3, height: 4 },
      scale: { kind: 'factor', factor: 2 },
      unit: idb.IDB_SCREENSHOT_UNITS.POINTS,
      includeAppContext: true,
    });
    expect(topLevelTags(factor)).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
      { fieldNumber: 4, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 6, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 7, wireType: PROTOBUF_WIRE_TYPES.varint },
    ]);
    const [crop] = bytesOfField(factor, 3);
    expect(crop).toBeDefined();
    expect(topLevelTags(crop ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 4, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
    ]);

    const fit = idb.encodeIdbScreenshotRequest({
      scale: { kind: 'fit', fit: { maxWidth: 100, maxHeight: 50 } },
    });
    expect(fieldNumbers(fit)).toEqual([5]);
    const [fitMessage] = bytesOfField(fit, 5);
    expect(fitMessage).toBeDefined();
    expect(topLevelTags(fitMessage ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.varint },
    ]);
  });

  it('places every VideoStreamRequest.Start field at its declared number', () => {
    const bytes = idb.encodeIdbVideoStreamRequest({
      kind: 'start',
      start: {
        filePath: '/tmp/stream.h264',
        fps: 30,
        format: idb.IDB_VIDEO_FORMATS.MJPEG,
        compressionQuality: 0.75,
        scaleFactor: 2,
        avgBitrate: 1_000_000,
        keyFrameRate: 2,
      },
    });
    expect(topLevelTags(bytes)).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
    ]);
    const [start] = bytesOfField(bytes, 1);
    expect(start).toBeDefined();
    expect(topLevelTags(start ?? Buffer.alloc(0))).toEqual([
      { fieldNumber: 1, wireType: PROTOBUF_WIRE_TYPES.lengthDelimited },
      { fieldNumber: 2, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 3, wireType: PROTOBUF_WIRE_TYPES.varint },
      { fieldNumber: 4, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 5, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 6, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
      { fieldNumber: 7, wireType: PROTOBUF_WIRE_TYPES.fixed64 },
    ]);
  });

  it('skips field 3 in RecordRequest.Start', () => {
    const bytes = idb.encodeIdbRecordRequest({
      kind: 'start',
      start: {
        filePath: '/tmp/record.mp4',
        fps: 60,
        compressionQuality: 0.4,
        scaleFactor: 1,
        avgBitrate: 8_000_000,
        keyFrameRate: 60,
        audio: true,
        uncutAudio: true,
      },
    });
    const [start] = bytesOfField(bytes, 1);
    expect(start).toBeDefined();
    expect(fieldNumbers(start ?? Buffer.alloc(0))).toEqual([1, 2, 4, 5, 6, 7, 8, 9]);
  });
});

describe('RPC round-trips', () => {
  it('connect: request metadata map and companion response', () => {
    const request = {
      metadata: { device: 'SIM-UDID', mode: 'local' },
      localFilePath: '/tmp/managed',
    };
    expect(idb.decodeIdbConnectRequest(idb.encodeIdbConnectRequest(request))).toEqual(request);

    const response = {
      companion: {
        udid: 'SIM-UDID',
        isLocal: true,
        metadata: Buffer.from([0x01, 0x02]),
        supportedCompressions: [
          idb.IDB_PAYLOAD_COMPRESSIONS.GZIP,
          idb.IDB_PAYLOAD_COMPRESSIONS.ZSTD,
        ],
        zstdZipStreams: true,
        zipStreamDestinations: [
          idb.IDB_INSTALL_DESTINATIONS.APP,
          idb.IDB_INSTALL_DESTINATIONS.DSYM,
        ],
        installConnectTo: true,
        supportsNotificationServiceExtension: true,
        screenshotAppContext: true,
        hidText: true,
      },
    };
    expect(idb.decodeIdbConnectResponse(idb.encodeIdbConnectResponse(response))).toEqual(response);
  });

  it('describe: request flag and target-description response with displays', () => {
    const request = { fetchDiagnostics: true };
    expect(
      idb.decodeIdbTargetDescriptionRequest(idb.encodeIdbTargetDescriptionRequest(request)),
    ).toEqual(request);

    const response = {
      targetDescription: {
        udid: 'SIM-UDID',
        name: 'iPhone 17',
        screenDimensions: {
          width: 1179,
          height: 2556,
          density: 3,
          widthPoints: 393,
          heightPoints: 852,
        },
        state: 'Booted',
        targetType: 'simulator',
        osVersion: '26.0',
        architecture: 'arm64',
        extended: Buffer.from([0x03]),
        diagnostics: Buffer.from([0x04]),
        displays: [
          {
            uniqueId: 'display-1',
            name: 'Primary',
            active: true,
            integrated: true,
            width: 1179,
            height: 2556,
            density: 3,
          },
        ],
      },
      companion: { udid: 'SIM-UDID', screenshotAppContext: true },
    };
    expect(
      idb.decodeIdbTargetDescriptionResponse(idb.encodeIdbTargetDescriptionResponse(response)),
    ).toEqual(response);
  });

  it('screenshot: request crop/scale/unit and response metadata', () => {
    const request = {
      format: idb.IDB_SCREENSHOT_FORMATS.JPEG,
      compressionQuality: 0.8,
      crop: { x: 10, y: 20, width: 300, height: 400 },
      scale: { kind: 'factor' as const, factor: 2 },
      unit: idb.IDB_SCREENSHOT_UNITS.POINTS,
      includeAppContext: true,
    };
    expect(idb.decodeIdbScreenshotRequest(idb.encodeIdbScreenshotRequest(request))).toEqual(
      request,
    );

    const fitRequest = {
      format: idb.IDB_SCREENSHOT_FORMATS.PNG,
      scale: { kind: 'fit' as const, fit: { maxWidth: 200, maxHeight: 400 } },
      unit: idb.IDB_SCREENSHOT_UNITS.PIXELS,
    };
    expect(idb.decodeIdbScreenshotRequest(idb.encodeIdbScreenshotRequest(fitRequest))).toEqual(
      fitRequest,
    );

    const response = {
      imageData: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      imageFormat: 'png',
      destination: { width: 393, height: 852 },
      source: { width: 1179, height: 2556 },
      screenScale: 3,
      appContext: Buffer.from([0x01]),
    };
    expect(idb.decodeIdbScreenshotResponse(idb.encodeIdbScreenshotResponse(response))).toEqual(
      response,
    );
  });

  it('video stream: start/stop requests and both response variants', () => {
    const start = {
      kind: 'start' as const,
      start: {
        filePath: '/tmp/stream.h264',
        fps: 30,
        format: idb.IDB_VIDEO_FORMATS.H264,
        compressionQuality: 0.6,
        scaleFactor: 2,
        avgBitrate: 4_000_000,
        keyFrameRate: 30,
      },
    };
    expect(idb.decodeIdbVideoStreamRequest(idb.encodeIdbVideoStreamRequest(start))).toEqual(start);
    const stop = { kind: 'stop' as const, stop: {} };
    expect(idb.decodeIdbVideoStreamRequest(idb.encodeIdbVideoStreamRequest(stop))).toEqual(stop);

    const log = { kind: 'logOutput' as const, logOutput: Buffer.from('started') };
    expect(idb.decodeIdbVideoStreamResponse(idb.encodeIdbVideoStreamResponse(log))).toEqual(log);
    const payload = {
      kind: 'payload' as const,
      payload: { kind: 'data' as const, data: Buffer.from([0x01, 0x02, 0x03]) },
    };
    expect(idb.decodeIdbVideoStreamResponse(idb.encodeIdbVideoStreamResponse(payload))).toEqual(
      payload,
    );
  });

  it('record: start/stop requests and every response variant', () => {
    const start = {
      kind: 'start' as const,
      start: {
        filePath: '/tmp/record.mp4',
        fps: 60,
        compressionQuality: 0.5,
        scaleFactor: 1,
        avgBitrate: 8_000_000,
        keyFrameRate: 60,
        audio: true,
        uncutAudio: true,
      },
    };
    expect(idb.decodeIdbRecordRequest(idb.encodeIdbRecordRequest(start))).toEqual(start);
    const stop = { kind: 'stop' as const, stop: {} };
    expect(idb.decodeIdbRecordRequest(idb.encodeIdbRecordRequest(stop))).toEqual(stop);

    const applied = {
      kind: 'applied' as const,
      applied: {
        fps: 60,
        scaleFactor: 1,
        avgBitrate: 8_000_000,
        keyFrameRate: 60,
        compressionQuality: 0.5,
        audio: true,
        uncutAudio: true,
      },
    };
    expect(idb.decodeIdbRecordResponse(idb.encodeIdbRecordResponse(applied))).toEqual(applied);

    const audio = {
      kind: 'audio' as const,
      audio: {
        offset: 1.5,
        frames: 48_000,
        sampleRate: 48_000,
        wavFilePath: '/tmp/audio.wav',
        processes: [
          {
            pid: 42,
            name: 'SpringBoard',
            frames: 48_000,
            droppedFrames: -3,
            unmixedFrames: 2,
            realignments: 1,
          },
        ],
        failures: ['microphone unavailable', 'route changed'],
      },
    };
    expect(idb.decodeIdbRecordResponse(idb.encodeIdbRecordResponse(audio))).toEqual(audio);

    const audioData = { kind: 'audioData' as const, audioData: Buffer.from([0xaa, 0xbb]) };
    expect(idb.decodeIdbRecordResponse(idb.encodeIdbRecordResponse(audioData))).toEqual(audioData);

    const log = { kind: 'logOutput' as const, logOutput: Buffer.from('recording') };
    expect(idb.decodeIdbRecordResponse(idb.encodeIdbRecordResponse(log))).toEqual(log);

    const payload = {
      kind: 'payload' as const,
      payload: { kind: 'filePath' as const, filePath: '/tmp/record.mp4' },
    };
    expect(idb.decodeIdbRecordResponse(idb.encodeIdbRecordResponse(payload))).toEqual(payload);
  });

  it('hid: every event variant and the empty response', () => {
    const events = [
      {
        kind: 'press' as const,
        press: {
          action: { kind: 'touch' as const, touch: { point: { x: 10, y: 20 } } },
          direction: idb.IDB_HID_DIRECTIONS.DOWN,
        },
      },
      {
        kind: 'press' as const,
        press: {
          action: { kind: 'button' as const, button: { button: idb.IDB_HID_BUTTON_TYPES.HOME } },
          direction: idb.IDB_HID_DIRECTIONS.UP,
        },
      },
      {
        kind: 'press' as const,
        press: {
          action: { kind: 'key' as const, key: { keycode: 36 } },
          direction: idb.IDB_HID_DIRECTIONS.DOWN,
        },
      },
      {
        kind: 'swipe' as const,
        swipe: {
          start: { x: 100, y: 200 },
          end: { x: 100, y: 500 },
          delta: 0.25,
          duration: 0.4,
        },
      },
      { kind: 'delay' as const, delay: { duration: 0.5 } },
      {
        kind: 'pinch' as const,
        pinch: { center: { x: 200, y: 400 }, scale: 2, duration: 0.6, radius: 40 },
      },
      {
        kind: 'orientation' as const,
        orientation: { orientation: idb.IDB_HID_ORIENTATIONS.LANDSCAPE_RIGHT },
      },
      { kind: 'shake' as const, shake: {} },
      { kind: 'hinge' as const, hinge: { angle: 135 } },
      { kind: 'text' as const, text: { text: 'hello', layout: 'us' } },
    ];

    for (const event of events) {
      expect(idb.decodeIdbHidEvent(idb.encodeIdbHidEvent(event))).toEqual(event);
    }

    expect(idb.decodeIdbHidResponse(idb.encodeIdbHidResponse())).toEqual({});
  });

  it('set orientation and get orientation', () => {
    const request = {
      orientation: idb.IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT,
      confirm: true,
    };
    expect(idb.decodeIdbSetOrientationRequest(idb.encodeIdbSetOrientationRequest(request))).toEqual(
      request,
    );
    const response = { confirmation: idb.IDB_POSTURE_CONFIRMATIONS.APPLIED };
    expect(
      idb.decodeIdbSetOrientationResponse(idb.encodeIdbSetOrientationResponse(response)),
    ).toEqual(response);

    expect(idb.decodeIdbGetOrientationRequest(idb.encodeIdbGetOrientationRequest())).toEqual({});
    const observed = { orientation: idb.IDB_ORIENTATIONS.LANDSCAPE_RIGHT };
    expect(
      idb.decodeIdbGetOrientationResponse(idb.encodeIdbGetOrientationResponse(observed)),
    ).toEqual(observed);
  });

  it('hinge angle and set hinge angle', () => {
    expect(idb.decodeIdbHingeAngleRequest(idb.encodeIdbHingeAngleRequest())).toEqual({});
    const observed = { angle: 92.5 };
    expect(idb.decodeIdbHingeAngleResponse(idb.encodeIdbHingeAngleResponse(observed))).toEqual(
      observed,
    );

    const request = { angle: 120, confirm: true };
    expect(idb.decodeIdbSetHingeAngleRequest(idb.encodeIdbSetHingeAngleRequest(request))).toEqual(
      request,
    );
    const response = { confirmation: idb.IDB_POSTURE_CONFIRMATIONS.UNOBSERVABLE };
    expect(
      idb.decodeIdbSetHingeAngleResponse(idb.encodeIdbSetHingeAngleResponse(response)),
    ).toEqual(response);
  });

  it('lock screen and focus', () => {
    const request = { action: idb.IDB_LOCK_SCREEN_ACTIONS.UNLOCK };
    expect(idb.decodeIdbLockScreenRequest(idb.encodeIdbLockScreenRequest(request))).toEqual(
      request,
    );
    const response = { locked: true };
    expect(idb.decodeIdbLockScreenResponse(idb.encodeIdbLockScreenResponse(response))).toEqual(
      response,
    );

    expect(idb.decodeIdbFocusRequest(idb.encodeIdbFocusRequest())).toEqual({});
    expect(idb.decodeIdbFocusResponse(idb.encodeIdbFocusResponse())).toEqual({});
  });
});

describe('proto3 open enums from a newer companion', () => {
  it('accepts future supported compressions and zip stream destinations', () => {
    const info = new ProtobufWriter()
      .writeString(1, 'SIM-FUTURE')
      .writeMessage(7, new ProtobufWriter().writeVarint(99))
      .writeMessage(9, new ProtobufWriter().writeVarint(42))
      .finish();
    const bytes = new ProtobufWriter().writeMessage(1, info).finish();

    const decoded = idb.decodeIdbConnectResponse(bytes);

    expect(decoded.companion?.udid).toBe('SIM-FUTURE');
    expect(decoded.companion?.supportedCompressions).toEqual([]);
    expect(decoded.companion?.zipStreamDestinations).toEqual([]);
  });

  it('decodes an unknown orientation as UNKNOWN', () => {
    const bytes = new ProtobufWriter().writeUint32(1, 99).finish();

    expect(idb.decodeIdbGetOrientationResponse(bytes)).toEqual({
      orientation: idb.IDB_ORIENTATIONS.UNKNOWN,
    });
  });
});

describe('empty messages and oneof requirements', () => {
  it('encodes every empty message pair as zero bytes', () => {
    const pairs = [
      [idb.encodeIdbGetOrientationRequest, idb.decodeIdbGetOrientationRequest],
      [idb.encodeIdbHingeAngleRequest, idb.decodeIdbHingeAngleRequest],
      [idb.encodeIdbFocusRequest, idb.decodeIdbFocusRequest],
      [idb.encodeIdbFocusResponse, idb.decodeIdbFocusResponse],
      [idb.encodeIdbHidResponse, idb.decodeIdbHidResponse],
      [idb.encodeIdbHidShake, idb.decodeIdbHidShake],
      [idb.encodeIdbVideoStreamStop, idb.decodeIdbVideoStreamStop],
      [idb.encodeIdbRecordStop, idb.decodeIdbRecordStop],
    ] as const;

    for (const [encode, decode] of pairs) {
      const bytes = encode();
      expect(bytes).toHaveLength(0);
      expect(decode(bytes)).toEqual({});
    }
  });

  it('refuses a payload, HID event, HID press action or record request with no variant', () => {
    const empty = Buffer.alloc(0);
    expect(() => idb.decodeIdbPayload(empty)).toThrow(AppError);
    expect(() => idb.decodeIdbHidEvent(empty)).toThrow(AppError);
    expect(() => idb.decodeIdbHidPressAction(empty)).toThrow(AppError);
    expect(() => idb.decodeIdbRecordRequest(empty)).toThrow(AppError);
    expect(() => idb.decodeIdbVideoStreamRequest(empty)).toThrow(AppError);
    expect(() => idb.decodeIdbRecordResponse(empty)).toThrow(AppError);
  });
});
