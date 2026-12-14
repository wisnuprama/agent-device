import { Buffer } from 'node:buffer';

import {
  decodeProtobufMessage,
  encodeProtobufMessage,
  expectProtobufWireType,
  ProtobufReader,
  PROTOBUF_WIRE_TYPES,
  protobufEnumField,
  protobufMessage,
  protobufMessageField,
  protobufRepeatedEnumField,
  protobufRepeatedMessageField,
  protobufRepeatedStringField,
  protobufScalarField,
  protobufSchema,
  readProtobufBool,
  readProtobufBytes,
  readProtobufDouble,
  readProtobufString,
  writeProtobufBool,
  writeProtobufDouble,
  writeProtobufString,
  writeProtobufUint32,
  type IdbProtobufTag,
} from './protobuf.ts';
import { SIMULATOR_NATIVE_REASONS, simulatorNativeError } from './errors.ts';

export const IDB_METHODS = {
  connect: '/idb.CompanionService/connect',
  describe: '/idb.CompanionService/describe',
  screenshot: '/idb.CompanionService/screenshot',
  videoStream: '/idb.CompanionService/video_stream',
  record: '/idb.CompanionService/record',
  hid: '/idb.CompanionService/hid',
  setOrientation: '/idb.CompanionService/set_orientation',
  getOrientation: '/idb.CompanionService/get_orientation',
  hingeAngle: '/idb.CompanionService/hinge_angle',
  setHingeAngle: '/idb.CompanionService/set_hinge_angle',
  lockScreen: '/idb.CompanionService/lock_screen',
  focus: '/idb.CompanionService/focus',
} as const;
export type IdbMethodName = keyof typeof IDB_METHODS;
export type IdbMethodPath = (typeof IDB_METHODS)[IdbMethodName];

export const IDB_ORIENTATIONS = {
  UNKNOWN: 0,
  PORTRAIT: 1,
  PORTRAIT_UPSIDE_DOWN: 2,
  LANDSCAPE_LEFT: 3,
  LANDSCAPE_RIGHT: 4,
  FACE_UP: 5,
  FACE_DOWN: 6,
} as const;
export type IdbOrientation = (typeof IDB_ORIENTATIONS)[keyof typeof IDB_ORIENTATIONS];
export const IDB_HID_ORIENTATIONS = {
  PORTRAIT: 0,
  PORTRAIT_UPSIDE_DOWN: 1,
  LANDSCAPE_LEFT: 2,
  LANDSCAPE_RIGHT: 3,
} as const;
export type IdbHidOrientationType =
  (typeof IDB_HID_ORIENTATIONS)[keyof typeof IDB_HID_ORIENTATIONS];
export const IDB_POSTURE_CONFIRMATIONS = {
  UNSPECIFIED: 0,
  APPLIED: 1,
  UNOBSERVABLE: 2,
} as const;
export type IdbPostureConfirmation =
  (typeof IDB_POSTURE_CONFIRMATIONS)[keyof typeof IDB_POSTURE_CONFIRMATIONS];
export const IDB_PAYLOAD_COMPRESSIONS = { GZIP: 0, ZSTD: 1 } as const;
export type IdbPayloadCompression =
  (typeof IDB_PAYLOAD_COMPRESSIONS)[keyof typeof IDB_PAYLOAD_COMPRESSIONS];
export const IDB_INSTALL_DESTINATIONS = {
  APP: 0,
  XCTEST: 1,
  DYLIB: 2,
  DSYM: 3,
  FRAMEWORK: 4,
} as const;
export type IdbInstallDestination =
  (typeof IDB_INSTALL_DESTINATIONS)[keyof typeof IDB_INSTALL_DESTINATIONS];
export const IDB_SCREENSHOT_FORMATS = { PNG: 0, JPEG: 1, TIFF: 2 } as const;
export type IdbScreenshotFormat =
  (typeof IDB_SCREENSHOT_FORMATS)[keyof typeof IDB_SCREENSHOT_FORMATS];
export const IDB_SCREENSHOT_UNITS = { PIXELS: 0, POINTS: 1 } as const;
export type IdbScreenshotUnit = (typeof IDB_SCREENSHOT_UNITS)[keyof typeof IDB_SCREENSHOT_UNITS];
export const IDB_LOCK_SCREEN_ACTIONS = { STATE: 0, LOCK: 1, UNLOCK: 2 } as const;
export type IdbLockScreenAction =
  (typeof IDB_LOCK_SCREEN_ACTIONS)[keyof typeof IDB_LOCK_SCREEN_ACTIONS];
export const IDB_HID_DIRECTIONS = { DOWN: 0, UP: 1 } as const;
export type IdbHidDirection = (typeof IDB_HID_DIRECTIONS)[keyof typeof IDB_HID_DIRECTIONS];
export const IDB_HID_BUTTON_TYPES = {
  APPLE_PAY: 0,
  HOME: 1,
  LOCK: 2,
  SIDE_BUTTON: 3,
  SIRI: 4,
  PLAY_PAUSE: 5,
  VOLUME_UP: 6,
  VOLUME_DOWN: 7,
  EJECT: 8,
} as const;
export type IdbHidButtonType = (typeof IDB_HID_BUTTON_TYPES)[keyof typeof IDB_HID_BUTTON_TYPES];
export const IDB_VIDEO_FORMATS = {
  H264: 0,
  RBGA: 1,
  MJPEG: 2,
  MINICAP: 3,
  I420: 4,
} as const;
export type IdbVideoFormat = (typeof IDB_VIDEO_FORMATS)[keyof typeof IDB_VIDEO_FORMATS];
const isOrientation = enumGuard(IDB_ORIENTATIONS);
const isHidOrientation = enumGuard(IDB_HID_ORIENTATIONS);
const isPosture = enumGuard(IDB_POSTURE_CONFIRMATIONS);
const isCompression = enumGuard(IDB_PAYLOAD_COMPRESSIONS);
const isDestination = enumGuard(IDB_INSTALL_DESTINATIONS);
const isScreenshotFormat = enumGuard(IDB_SCREENSHOT_FORMATS);
const isScreenshotUnit = enumGuard(IDB_SCREENSHOT_UNITS);
const isLockAction = enumGuard(IDB_LOCK_SCREEN_ACTIONS);
const isDirection = enumGuard(IDB_HID_DIRECTIONS);
const isButton = enumGuard(IDB_HID_BUTTON_TYPES);
const isVideoFormat = enumGuard(IDB_VIDEO_FORMATS);
export type IdbEmptyMessage = Readonly<Record<string, never>>;
export type IdbPoint = Readonly<{ x: number; y: number }>;
export type IdbPayload =
  | Readonly<{ kind: 'filePath'; filePath: string }>
  | Readonly<{ kind: 'data'; data: Buffer }>
  | Readonly<{ kind: 'url'; url: string }>
  | Readonly<{ kind: 'compression'; compression: IdbPayloadCompression }>;
export type IdbCompanionInfo = Readonly<{
  udid?: string;
  isLocal?: boolean;
  metadata?: Buffer;
  supportedCompressions?: readonly IdbPayloadCompression[];
  zstdZipStreams?: boolean;
  zipStreamDestinations?: readonly IdbInstallDestination[];
  installConnectTo?: boolean;
  supportsNotificationServiceExtension?: boolean;
  screenshotAppContext?: boolean;
  hidText?: boolean;
}>;
export type IdbConnectRequest = Readonly<{
  metadata?: Readonly<Record<string, string>>;
  localFilePath?: string;
}>;
export type IdbConnectResponse = Readonly<{ companion?: IdbCompanionInfo }>;
export type IdbScreenDimensions = Readonly<{
  width?: number;
  height?: number;
  density?: number;
  widthPoints?: number;
  heightPoints?: number;
}>;
export type IdbDisplay = Readonly<{
  uniqueId?: string;
  name?: string;
  active?: boolean;
  integrated?: boolean;
  width?: number;
  height?: number;
  density?: number;
}>;
export type IdbTargetDescription = Readonly<{
  udid?: string;
  name?: string;
  screenDimensions?: IdbScreenDimensions;
  state?: string;
  targetType?: string;
  osVersion?: string;
  architecture?: string;
  extended?: Buffer;
  diagnostics?: Buffer;
  displays?: readonly IdbDisplay[];
}>;
export type IdbTargetDescriptionRequest = Readonly<{ fetchDiagnostics?: boolean }>;
export type IdbTargetDescriptionResponse = Readonly<{
  targetDescription?: IdbTargetDescription;
  companion?: IdbCompanionInfo;
}>;
export type IdbScreenshotRect = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;
export type IdbScreenshotFit = Readonly<{ maxWidth?: number; maxHeight?: number }>;
export type IdbScreenshotScale =
  | Readonly<{ kind: 'factor'; factor: number }>
  | Readonly<{ kind: 'fit'; fit: IdbScreenshotFit }>;
export type IdbScreenshotRequest = Readonly<{
  format?: IdbScreenshotFormat;
  compressionQuality?: number;
  crop?: IdbScreenshotRect;
  scale?: IdbScreenshotScale;
  unit?: IdbScreenshotUnit;
  includeAppContext?: boolean;
}>;
export type IdbScreenshotSize = Readonly<{ width: number; height: number }>;
export type IdbScreenshotResponse = Readonly<{
  imageData?: Buffer;
  imageFormat?: string;
  destination?: IdbScreenshotSize;
  source?: IdbScreenshotSize;
  screenScale?: number;
  appContext?: Buffer;
}>;
export type IdbGetOrientationRequest = IdbEmptyMessage;
export type IdbGetOrientationResponse = Readonly<{ orientation: IdbOrientation }>;
export type IdbSetOrientationRequest = Readonly<{
  orientation: IdbHidOrientationType;
  confirm?: boolean;
}>;
export type IdbSetOrientationResponse = Readonly<{ confirmation: IdbPostureConfirmation }>;
export type IdbHingeAngleRequest = IdbEmptyMessage;
export type IdbHingeAngleResponse = Readonly<{ angle: number }>;
export type IdbSetHingeAngleRequest = Readonly<{ angle: number; confirm?: boolean }>;
export type IdbSetHingeAngleResponse = Readonly<{ confirmation: IdbPostureConfirmation }>;
export type IdbFocusRequest = IdbEmptyMessage;
export type IdbFocusResponse = IdbEmptyMessage;
export type IdbLockScreenRequest = Readonly<{ action?: IdbLockScreenAction }>;
export type IdbLockScreenResponse = Readonly<{ locked: boolean }>;
export type IdbHidResponse = IdbEmptyMessage;
export type IdbHidTouch = Readonly<{ point: IdbPoint }>;
export type IdbHidButton = Readonly<{ button: IdbHidButtonType }>;
export type IdbHidKey = Readonly<{ keycode: number }>;
export type IdbHidText = Readonly<{ text: string; layout?: string }>;
export type IdbHidPressAction =
  | Readonly<{ kind: 'touch'; touch: IdbHidTouch }>
  | Readonly<{ kind: 'button'; button: IdbHidButton }>
  | Readonly<{ kind: 'key'; key: IdbHidKey }>;
export type IdbHidPress = Readonly<{ action: IdbHidPressAction; direction: IdbHidDirection }>;
export type IdbHidSwipe = Readonly<{
  start: IdbPoint;
  end: IdbPoint;
  delta?: number;
  duration?: number;
}>;
export type IdbHidDelay = Readonly<{ duration: number }>;
export type IdbHidPinch = Readonly<{
  center: IdbPoint;
  scale: number;
  duration?: number;
  radius?: number;
}>;
export type IdbHidOrientation = Readonly<{ orientation: IdbHidOrientationType }>;
export type IdbHidShake = IdbEmptyMessage;
export type IdbHidHinge = Readonly<{ angle: number }>;
export type IdbHidEvent =
  | Readonly<{ kind: 'press'; press: IdbHidPress }>
  | Readonly<{ kind: 'swipe'; swipe: IdbHidSwipe }>
  | Readonly<{ kind: 'delay'; delay: IdbHidDelay }>
  | Readonly<{ kind: 'pinch'; pinch: IdbHidPinch }>
  | Readonly<{ kind: 'orientation'; orientation: IdbHidOrientation }>
  | Readonly<{ kind: 'shake'; shake: IdbHidShake }>
  | Readonly<{ kind: 'hinge'; hinge: IdbHidHinge }>
  | Readonly<{ kind: 'text'; text: IdbHidText }>;
export type IdbVideoStreamStart = Readonly<{
  filePath?: string;
  fps?: number;
  format?: IdbVideoFormat;
  compressionQuality?: number;
  scaleFactor?: number;
  avgBitrate?: number;
  keyFrameRate?: number;
}>;
export type IdbVideoStreamStop = IdbEmptyMessage;
export type IdbVideoStreamRequest =
  | Readonly<{ kind: 'start'; start: IdbVideoStreamStart }>
  | Readonly<{ kind: 'stop'; stop: IdbVideoStreamStop }>;
export type IdbVideoStreamResponse =
  | Readonly<{ kind: 'logOutput'; logOutput: Buffer }>
  | Readonly<{ kind: 'payload'; payload: IdbPayload }>;
export type IdbRecordStart = Readonly<{
  filePath?: string;
  fps?: number;
  compressionQuality?: number;
  scaleFactor?: number;
  avgBitrate?: number;
  keyFrameRate?: number;
  audio?: boolean;
  uncutAudio?: boolean;
}>;
export type IdbRecordStop = IdbEmptyMessage;
export type IdbRecordRequest =
  | Readonly<{ kind: 'start'; start: IdbRecordStart }>
  | Readonly<{ kind: 'stop'; stop: IdbRecordStop }>;
export type IdbRecordApplied = Readonly<{
  fps?: number;
  scaleFactor?: number;
  avgBitrate?: number;
  keyFrameRate?: number;
  compressionQuality?: number;
  audio?: boolean;
  uncutAudio?: boolean;
}>;
export type IdbRecordAudioProcess = Readonly<{
  pid?: number;
  name?: string;
  frames?: number;
  droppedFrames?: number;
  unmixedFrames?: number;
  realignments?: number;
}>;
export type IdbRecordAudio = Readonly<{
  offset?: number;
  frames?: number;
  sampleRate?: number;
  wavFilePath?: string;
  processes?: readonly IdbRecordAudioProcess[];
  failures?: readonly string[];
}>;
export type IdbRecordResponse =
  | Readonly<{ kind: 'logOutput'; logOutput: Buffer }>
  | Readonly<{ kind: 'payload'; payload: IdbPayload }>
  | Readonly<{ kind: 'applied'; applied: IdbRecordApplied }>
  | Readonly<{ kind: 'audio'; audio: IdbRecordAudio }>
  | Readonly<{ kind: 'audioData'; audioData: Buffer }>;
const schema = protobufSchema;
const f = protobufScalarField;
const e = protobufEnumField;
const re = protobufRepeatedEnumField;
const rs = protobufRepeatedStringField;
const m = protobufMessageField;
const rm = protobufRepeatedMessageField;
const encodeWith = encodeProtobufMessage;
const decodeWith = decodeProtobufMessage;
const msg = protobufMessage;

const EMPTY = Buffer.alloc(0);
export const encodeEmptyMessage = (_message: IdbEmptyMessage = {}): Buffer => EMPTY;
export const decodeEmptyMessage = (bytes: Uint8Array): IdbEmptyMessage =>
  decodeWith<IdbEmptyMessage>(bytes, []);
export const encodeIdbGetOrientationRequest = encodeEmptyMessage;
export const decodeIdbGetOrientationRequest = decodeEmptyMessage;
export const encodeIdbHingeAngleRequest = encodeEmptyMessage;
export const decodeIdbHingeAngleRequest = decodeEmptyMessage;
export const encodeIdbFocusRequest = encodeEmptyMessage;
export const decodeIdbFocusRequest = decodeEmptyMessage;
export const encodeIdbFocusResponse = encodeEmptyMessage;
export const decodeIdbFocusResponse = decodeEmptyMessage;
export const encodeIdbHidResponse = encodeEmptyMessage;
export const decodeIdbHidResponse = decodeEmptyMessage;
export const encodeIdbHidShake = encodeEmptyMessage;
export const decodeIdbHidShake = decodeEmptyMessage;
export const encodeIdbVideoStreamStop = encodeEmptyMessage;
export const decodeIdbVideoStreamStop = decodeEmptyMessage;
export const encodeIdbRecordStop = encodeEmptyMessage;
export const decodeIdbRecordStop = decodeEmptyMessage;
const POINT = schema<IdbPoint>([f('x', 1, 'double'), f('y', 2, 'double')]);
export const encodeIdbPoint = (point: IdbPoint): Buffer => encodeWith(POINT, point);
export const decodeIdbPoint = (bytes: Uint8Array): IdbPoint =>
  decodeWith<IdbPoint>(bytes, POINT, { x: 0, y: 0 });

export const encodeIdbPayload = (payload: IdbPayload): Buffer =>
  msg((w) => {
    if (payload.kind === 'filePath') w.writeString(1, payload.filePath);
    else if (payload.kind === 'data') w.writeBytes(2, payload.data);
    else if (payload.kind === 'url') w.writeString(3, payload.url);
    else w.writeUint32(4, payload.compression);
  });
export const decodeIdbPayload = (bytes: Uint8Array): IdbPayload => {
  const s = {} as { payload?: IdbPayload };
  readFields(bytes, s, {
    1: (o, r, t) => (o.payload = { kind: 'filePath', filePath: rStr(r, t, 'file_path') }),
    2: (o, r, t) => (o.payload = { kind: 'data', data: rBin(r, t, 'data') }),
    3: (o, r, t) => (o.payload = { kind: 'url', url: rStr(r, t, 'url') }),
    4: (o, r, t) =>
      (o.payload = { kind: 'compression', compression: rEnum(r, t, isCompression, 'compression') }),
  });
  if (s.payload === undefined) throw fieldFailure('Payload', 'carries no source');
  return s.payload;
};

const COMPANION_INFO = schema<IdbCompanionInfo>([
  f('udid', 1, 'string'),
  f('isLocal', 4, 'bool'),
  f('metadata', 6, 'bytes'),
  re('supportedCompressions', 7, isCompression),
  f('zstdZipStreams', 8, 'bool'),
  re('zipStreamDestinations', 9, isDestination),
  f('installConnectTo', 10, 'bool'),
  f('supportsNotificationServiceExtension', 11, 'bool'),
  f('screenshotAppContext', 12, 'bool'),
  f('hidText', 13, 'bool'),
]);
export const encodeIdbCompanionInfo = (info: IdbCompanionInfo): Buffer =>
  encodeWith(COMPANION_INFO, info);
export const decodeIdbCompanionInfo = (bytes: Uint8Array): IdbCompanionInfo =>
  decodeWith<IdbCompanionInfo>(bytes, COMPANION_INFO);
export const encodeIdbConnectRequest = (request: IdbConnectRequest): Buffer =>
  msg((w) => {
    const metadata = request.metadata ?? {};
    for (const key of Object.keys(metadata).sort()) {
      const value = metadata[key];
      if (value !== undefined) w.writeMapEntryStringString(1, key, value);
    }
    wStr(w, 4, request.localFilePath);
  });
export const decodeIdbConnectRequest = (bytes: Uint8Array): IdbConnectRequest => {
  const s = { entries: [] as Array<[string, string]>, localFilePath: '' };
  readFields(bytes, s, {
    1: (o, r, t) => (o.entries = [...o.entries, rMapEntry(r, t, 'metadata')]),
    4: (o, r, t) => (o.localFilePath = rStr(r, t, 'local_file_path')),
  });
  return { metadata: Object.fromEntries(s.entries), localFilePath: s.localFilePath };
};

const CONNECT_RESPONSE = schema<IdbConnectResponse>([
  m('companion', 1, encodeIdbCompanionInfo, decodeIdbCompanionInfo),
]);
export const encodeIdbConnectResponse = (response: IdbConnectResponse): Buffer =>
  encodeWith(CONNECT_RESPONSE, response);
export const decodeIdbConnectResponse = (bytes: Uint8Array): IdbConnectResponse =>
  decodeWith<IdbConnectResponse>(bytes, CONNECT_RESPONSE);

const SCREEN_DIMENSIONS = schema<IdbScreenDimensions>([
  f('width', 1, 'uint64'),
  f('height', 2, 'uint64'),
  f('density', 3, 'double'),
  f('widthPoints', 4, 'uint64'),
  f('heightPoints', 5, 'uint64'),
]);
export const encodeIdbScreenDimensions = (dimensions: IdbScreenDimensions): Buffer =>
  encodeWith(SCREEN_DIMENSIONS, dimensions);
export const decodeIdbScreenDimensions = (bytes: Uint8Array): IdbScreenDimensions =>
  decodeWith<IdbScreenDimensions>(bytes, SCREEN_DIMENSIONS);

const DISPLAY = schema<IdbDisplay>([
  f('uniqueId', 1, 'string'),
  f('name', 2, 'string'),
  f('active', 3, 'bool'),
  f('integrated', 4, 'bool'),
  f('width', 5, 'uint64'),
  f('height', 6, 'uint64'),
  f('density', 7, 'double'),
]);
export const encodeIdbDisplay = (display: IdbDisplay): Buffer => encodeWith(DISPLAY, display);
export const decodeIdbDisplay = (bytes: Uint8Array): IdbDisplay =>
  decodeWith<IdbDisplay>(bytes, DISPLAY);
const TARGET_DESCRIPTION = schema<IdbTargetDescription>([
  f('udid', 1, 'string'),
  f('name', 2, 'string'),
  m('screenDimensions', 3, encodeIdbScreenDimensions, decodeIdbScreenDimensions),
  f('state', 4, 'string'),
  f('targetType', 5, 'string'),
  f('osVersion', 6, 'string'),
  f('architecture', 7, 'string'),
  f('extended', 9, 'bytes'),
  f('diagnostics', 10, 'bytes'),
  rm('displays', 11, encodeIdbDisplay, decodeIdbDisplay),
]);
export const encodeIdbTargetDescription = (target: IdbTargetDescription): Buffer =>
  encodeWith(TARGET_DESCRIPTION, target);
export const decodeIdbTargetDescription = (bytes: Uint8Array): IdbTargetDescription =>
  decodeWith<IdbTargetDescription>(bytes, TARGET_DESCRIPTION);

const TARGET_DESCRIPTION_REQUEST = schema<IdbTargetDescriptionRequest>([
  f('fetchDiagnostics', 1, 'bool'),
]);
export const encodeIdbTargetDescriptionRequest = (request: IdbTargetDescriptionRequest): Buffer =>
  encodeWith(TARGET_DESCRIPTION_REQUEST, request);
export const decodeIdbTargetDescriptionRequest = (bytes: Uint8Array): IdbTargetDescriptionRequest =>
  decodeWith<IdbTargetDescriptionRequest>(bytes, TARGET_DESCRIPTION_REQUEST);

const TARGET_DESCRIPTION_RESPONSE = schema<IdbTargetDescriptionResponse>([
  m('targetDescription', 1, encodeIdbTargetDescription, decodeIdbTargetDescription),
  m('companion', 2, encodeIdbCompanionInfo, decodeIdbCompanionInfo),
]);
export const encodeIdbTargetDescriptionResponse = (
  response: IdbTargetDescriptionResponse,
): Buffer => encodeWith(TARGET_DESCRIPTION_RESPONSE, response);
export const decodeIdbTargetDescriptionResponse = (
  bytes: Uint8Array,
): IdbTargetDescriptionResponse =>
  decodeWith<IdbTargetDescriptionResponse>(bytes, TARGET_DESCRIPTION_RESPONSE);

const SCREENSHOT_RECT = schema<IdbScreenshotRect>([
  f('x', 1, 'double'),
  f('y', 2, 'double'),
  f('width', 3, 'double'),
  f('height', 4, 'double'),
]);
export const encodeIdbScreenshotRect = (rect: IdbScreenshotRect): Buffer =>
  encodeWith(SCREENSHOT_RECT, rect);
export const decodeIdbScreenshotRect = (bytes: Uint8Array): IdbScreenshotRect =>
  decodeWith<IdbScreenshotRect>(bytes, SCREENSHOT_RECT, { x: 0, y: 0, width: 0, height: 0 });
const SCREENSHOT_FIT = schema<IdbScreenshotFit>([
  f('maxWidth', 1, 'uint32'),
  f('maxHeight', 2, 'uint32'),
]);
export const encodeIdbScreenshotFit = (fit: IdbScreenshotFit): Buffer =>
  encodeWith(SCREENSHOT_FIT, fit);
export const decodeIdbScreenshotFit = (bytes: Uint8Array): IdbScreenshotFit =>
  decodeWith<IdbScreenshotFit>(bytes, SCREENSHOT_FIT);

const SCREENSHOT_SIZE = schema<IdbScreenshotSize>([
  f('width', 1, 'uint32'),
  f('height', 2, 'uint32'),
]);
export const encodeIdbScreenshotSize = (size: IdbScreenshotSize): Buffer =>
  encodeWith(SCREENSHOT_SIZE, size);
export const decodeIdbScreenshotSize = (bytes: Uint8Array): IdbScreenshotSize =>
  decodeWith<IdbScreenshotSize>(bytes, SCREENSHOT_SIZE, { width: 0, height: 0 });

export const encodeIdbScreenshotRequest = (request: IdbScreenshotRequest): Buffer =>
  msg((w) => {
    wU32(w, 1, request.format);
    wNum(w, 2, request.compressionQuality);
    if (request.crop !== undefined) w.writeMessage(3, encodeIdbScreenshotRect(request.crop));
    if (request.scale?.kind === 'factor') w.writeDouble(4, request.scale.factor);
    else if (request.scale !== undefined)
      w.writeMessage(5, encodeIdbScreenshotFit(request.scale.fit));
    wU32(w, 6, request.unit);
    wFlag(w, 7, request.includeAppContext);
  });
export const decodeIdbScreenshotRequest = (bytes: Uint8Array): IdbScreenshotRequest => {
  const s: {
    format: IdbScreenshotFormat;
    compressionQuality?: number;
    crop?: IdbScreenshotRect;
    scale?: IdbScreenshotScale;
    unit: IdbScreenshotUnit;
    includeAppContext?: boolean;
  } = {
    format: IDB_SCREENSHOT_FORMATS.PNG,
    unit: IDB_SCREENSHOT_UNITS.PIXELS,
  };
  readFields(bytes, s, {
    1: (o, r, t) => (o.format = rEnum(r, t, isScreenshotFormat, 'format')),
    2: (o, r, t) => (o.compressionQuality = rNum(r, t, 'compression_quality')),
    3: (o, r, t) => (o.crop = rMsg(r, t, 'crop', decodeIdbScreenshotRect)),
    4: (o, r, t) => (o.scale = { kind: 'factor', factor: rNum(r, t, 'scale_factor') }),
    5: (o, r, t) => (o.scale = { kind: 'fit', fit: rMsg(r, t, 'fit', decodeIdbScreenshotFit) }),
    6: (o, r, t) => (o.unit = rEnum(r, t, isScreenshotUnit, 'unit')),
    7: (o, r, t) => (o.includeAppContext = rFlag(r, t, 'include_app_context')),
  });
  return s;
};

const SCREENSHOT_RESPONSE = schema<IdbScreenshotResponse>([
  f('imageData', 1, 'bytes'),
  f('imageFormat', 2, 'string'),
  m('destination', 3, encodeIdbScreenshotSize, decodeIdbScreenshotSize),
  m('source', 4, encodeIdbScreenshotSize, decodeIdbScreenshotSize),
  f('screenScale', 5, 'double'),
  f('appContext', 6, 'bytes'),
]);
export const encodeIdbScreenshotResponse = (response: IdbScreenshotResponse): Buffer =>
  encodeWith(SCREENSHOT_RESPONSE, response);
export const decodeIdbScreenshotResponse = (bytes: Uint8Array): IdbScreenshotResponse =>
  decodeWith<IdbScreenshotResponse>(bytes, SCREENSHOT_RESPONSE);

const GET_ORIENTATION_RESPONSE = schema<IdbGetOrientationResponse>([
  e('orientation', 1, isOrientation),
]);
export const encodeIdbGetOrientationResponse = (response: IdbGetOrientationResponse): Buffer =>
  encodeWith(GET_ORIENTATION_RESPONSE, response);
export const decodeIdbGetOrientationResponse = (bytes: Uint8Array): IdbGetOrientationResponse =>
  decodeWith<IdbGetOrientationResponse>(bytes, GET_ORIENTATION_RESPONSE, {
    orientation: IDB_ORIENTATIONS.UNKNOWN,
  });

const SET_ORIENTATION_REQUEST = schema<IdbSetOrientationRequest>([
  e('orientation', 1, isHidOrientation),
  f('confirm', 2, 'bool'),
]);
export const encodeIdbSetOrientationRequest = (request: IdbSetOrientationRequest): Buffer =>
  encodeWith(SET_ORIENTATION_REQUEST, request);
export const decodeIdbSetOrientationRequest = (bytes: Uint8Array): IdbSetOrientationRequest =>
  decodeWith<IdbSetOrientationRequest>(bytes, SET_ORIENTATION_REQUEST, {
    orientation: IDB_HID_ORIENTATIONS.PORTRAIT,
  });

const SET_ORIENTATION_RESPONSE = schema<IdbSetOrientationResponse>([
  e('confirmation', 1, isPosture),
]);
export const encodeIdbSetOrientationResponse = (response: IdbSetOrientationResponse): Buffer =>
  encodeWith(SET_ORIENTATION_RESPONSE, response);
export const decodeIdbSetOrientationResponse = (bytes: Uint8Array): IdbSetOrientationResponse =>
  decodeWith<IdbSetOrientationResponse>(bytes, SET_ORIENTATION_RESPONSE, {
    confirmation: IDB_POSTURE_CONFIRMATIONS.UNSPECIFIED,
  });

const HINGE_ANGLE_RESPONSE = schema<IdbHingeAngleResponse>([f('angle', 1, 'double')]);
export const encodeIdbHingeAngleResponse = (response: IdbHingeAngleResponse): Buffer =>
  encodeWith(HINGE_ANGLE_RESPONSE, response);
export const decodeIdbHingeAngleResponse = (bytes: Uint8Array): IdbHingeAngleResponse =>
  decodeWith<IdbHingeAngleResponse>(bytes, HINGE_ANGLE_RESPONSE, { angle: 0 });

const SET_HINGE_ANGLE_REQUEST = schema<IdbSetHingeAngleRequest>([
  f('angle', 1, 'double'),
  f('confirm', 2, 'bool'),
]);
export const encodeIdbSetHingeAngleRequest = (request: IdbSetHingeAngleRequest): Buffer =>
  encodeWith(SET_HINGE_ANGLE_REQUEST, request);
export const decodeIdbSetHingeAngleRequest = (bytes: Uint8Array): IdbSetHingeAngleRequest =>
  decodeWith<IdbSetHingeAngleRequest>(bytes, SET_HINGE_ANGLE_REQUEST, { angle: 0 });

const SET_HINGE_ANGLE_RESPONSE = schema<IdbSetHingeAngleResponse>([
  e('confirmation', 1, isPosture),
]);
export const encodeIdbSetHingeAngleResponse = (response: IdbSetHingeAngleResponse): Buffer =>
  encodeWith(SET_HINGE_ANGLE_RESPONSE, response);
export const decodeIdbSetHingeAngleResponse = (bytes: Uint8Array): IdbSetHingeAngleResponse =>
  decodeWith<IdbSetHingeAngleResponse>(bytes, SET_HINGE_ANGLE_RESPONSE, {
    confirmation: IDB_POSTURE_CONFIRMATIONS.UNSPECIFIED,
  });

const LOCK_SCREEN_REQUEST = schema<IdbLockScreenRequest>([e('action', 1, isLockAction)]);
export const encodeIdbLockScreenRequest = (request: IdbLockScreenRequest): Buffer =>
  encodeWith(LOCK_SCREEN_REQUEST, request);
export const decodeIdbLockScreenRequest = (bytes: Uint8Array): IdbLockScreenRequest =>
  decodeWith<IdbLockScreenRequest>(bytes, LOCK_SCREEN_REQUEST, {
    action: IDB_LOCK_SCREEN_ACTIONS.STATE,
  });

const LOCK_SCREEN_RESPONSE = schema<IdbLockScreenResponse>([f('locked', 1, 'bool')]);
export const encodeIdbLockScreenResponse = (response: IdbLockScreenResponse): Buffer =>
  encodeWith(LOCK_SCREEN_RESPONSE, response);
export const decodeIdbLockScreenResponse = (bytes: Uint8Array): IdbLockScreenResponse =>
  decodeWith<IdbLockScreenResponse>(bytes, LOCK_SCREEN_RESPONSE, { locked: false });

const HID_TOUCH = schema<IdbHidTouch>([m('point', 1, encodeIdbPoint, decodeIdbPoint)]);
export const encodeIdbHidTouch = (touch: IdbHidTouch): Buffer => encodeWith(HID_TOUCH, touch);
export const decodeIdbHidTouch = (bytes: Uint8Array): IdbHidTouch =>
  decodeWith<IdbHidTouch>(bytes, HID_TOUCH, { point: { x: 0, y: 0 } });

const HID_BUTTON = schema<IdbHidButton>([e('button', 1, isButton)]);
export const encodeIdbHidButton = (button: IdbHidButton): Buffer => encodeWith(HID_BUTTON, button);
export const decodeIdbHidButton = (bytes: Uint8Array): IdbHidButton =>
  decodeWith<IdbHidButton>(bytes, HID_BUTTON, { button: IDB_HID_BUTTON_TYPES.APPLE_PAY });

const HID_KEY = schema<IdbHidKey>([f('keycode', 1, 'uint64')]);
export const encodeIdbHidKey = (key: IdbHidKey): Buffer => encodeWith(HID_KEY, key);
export const decodeIdbHidKey = (bytes: Uint8Array): IdbHidKey =>
  decodeWith<IdbHidKey>(bytes, HID_KEY, { keycode: 0 });

const HID_TEXT = schema<IdbHidText>([f('text', 1, 'string'), f('layout', 2, 'string')]);
export const encodeIdbHidText = (text: IdbHidText): Buffer => encodeWith(HID_TEXT, text);
export const decodeIdbHidText = (bytes: Uint8Array): IdbHidText =>
  decodeWith<IdbHidText>(bytes, HID_TEXT, { text: '' });

const HID_DELAY = schema<IdbHidDelay>([f('duration', 1, 'double')]);
export const encodeIdbHidDelay = (delay: IdbHidDelay): Buffer => encodeWith(HID_DELAY, delay);
export const decodeIdbHidDelay = (bytes: Uint8Array): IdbHidDelay =>
  decodeWith<IdbHidDelay>(bytes, HID_DELAY, { duration: 0 });

const HID_HINGE = schema<IdbHidHinge>([f('angle', 1, 'double')]);
export const encodeIdbHidHinge = (hinge: IdbHidHinge): Buffer => encodeWith(HID_HINGE, hinge);
export const decodeIdbHidHinge = (bytes: Uint8Array): IdbHidHinge =>
  decodeWith<IdbHidHinge>(bytes, HID_HINGE, { angle: 0 });

const HID_ORIENTATION = schema<IdbHidOrientation>([e('orientation', 1, isHidOrientation)]);
export const encodeIdbHidOrientation = (orientation: IdbHidOrientation): Buffer =>
  encodeWith(HID_ORIENTATION, orientation);
export const decodeIdbHidOrientation = (bytes: Uint8Array): IdbHidOrientation =>
  decodeWith<IdbHidOrientation>(bytes, HID_ORIENTATION, {
    orientation: IDB_HID_ORIENTATIONS.PORTRAIT,
  });

const HID_PINCH = schema<IdbHidPinch>([
  m('center', 1, encodeIdbPoint, decodeIdbPoint),
  f('scale', 2, 'double'),
  f('duration', 3, 'double'),
  f('radius', 4, 'double'),
]);
export const encodeIdbHidPinch = (pinch: IdbHidPinch): Buffer => encodeWith(HID_PINCH, pinch);
export const decodeIdbHidPinch = (bytes: Uint8Array): IdbHidPinch =>
  decodeWith<IdbHidPinch>(bytes, HID_PINCH, { center: { x: 0, y: 0 }, scale: 0 });

const HID_SWIPE = schema<IdbHidSwipe>([
  m('start', 1, encodeIdbPoint, decodeIdbPoint),
  m('end', 2, encodeIdbPoint, decodeIdbPoint),
  f('delta', 5, 'double'),
  f('duration', 6, 'double'),
]);
export const encodeIdbHidSwipe = (swipe: IdbHidSwipe): Buffer => encodeWith(HID_SWIPE, swipe);
export const decodeIdbHidSwipe = (bytes: Uint8Array): IdbHidSwipe =>
  decodeWith<IdbHidSwipe>(bytes, HID_SWIPE, { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } });

export const encodeIdbHidPressAction = (action: IdbHidPressAction): Buffer =>
  msg((w) => {
    if (action.kind === 'touch') w.writeMessage(1, encodeIdbHidTouch(action.touch));
    else if (action.kind === 'button') w.writeMessage(2, encodeIdbHidButton(action.button));
    else w.writeMessage(3, encodeIdbHidKey(action.key));
  });
export const decodeIdbHidPressAction = (bytes: Uint8Array): IdbHidPressAction => {
  const s = {} as { action?: IdbHidPressAction };
  readFields(bytes, s, {
    1: (o, r, t) => (o.action = { kind: 'touch', touch: rMsg(r, t, 'touch', decodeIdbHidTouch) }),
    2: (o, r, t) =>
      (o.action = { kind: 'button', button: rMsg(r, t, 'button', decodeIdbHidButton) }),
    3: (o, r, t) => (o.action = { kind: 'key', key: rMsg(r, t, 'key', decodeIdbHidKey) }),
  });
  if (s.action === undefined) throw fieldFailure('HIDPressAction', 'carries no action');
  return s.action;
};

const HID_PRESS = schema<IdbHidPress>([
  m('action', 1, encodeIdbHidPressAction, decodeIdbHidPressAction),
  e('direction', 2, isDirection),
]);
export const encodeIdbHidPress = (press: IdbHidPress): Buffer => encodeWith(HID_PRESS, press);
export const decodeIdbHidPress = (bytes: Uint8Array): IdbHidPress => {
  const press = decodeWith<IdbHidPress>(bytes, HID_PRESS, {
    direction: IDB_HID_DIRECTIONS.DOWN,
  });
  if (press.action === undefined) throw fieldFailure('HIDPress', 'carries no action');
  return press;
};

export const encodeIdbHidEvent = (event: IdbHidEvent): Buffer =>
  msg((w) => {
    switch (event.kind) {
      case 'press':
        w.writeMessage(1, encodeIdbHidPress(event.press));
        break;
      case 'swipe':
        w.writeMessage(2, encodeIdbHidSwipe(event.swipe));
        break;
      case 'delay':
        w.writeMessage(3, encodeIdbHidDelay(event.delay));
        break;
      case 'pinch':
        w.writeMessage(4, encodeIdbHidPinch(event.pinch));
        break;
      case 'orientation':
        w.writeMessage(5, encodeIdbHidOrientation(event.orientation));
        break;
      case 'shake':
        w.writeMessage(6, encodeIdbHidShake(event.shake));
        break;
      case 'hinge':
        w.writeMessage(8, encodeIdbHidHinge(event.hinge));
        break;
      case 'text':
        w.writeMessage(9, encodeIdbHidText(event.text));
        break;
    }
  });
export const decodeIdbHidEvent = (bytes: Uint8Array): IdbHidEvent => {
  const s = {} as { event?: IdbHidEvent };
  readFields(bytes, s, {
    1: (o, r, t) => (o.event = { kind: 'press', press: rMsg(r, t, 'press', decodeIdbHidPress) }),
    2: (o, r, t) => (o.event = { kind: 'swipe', swipe: rMsg(r, t, 'swipe', decodeIdbHidSwipe) }),
    3: (o, r, t) => (o.event = { kind: 'delay', delay: rMsg(r, t, 'delay', decodeIdbHidDelay) }),
    4: (o, r, t) => (o.event = { kind: 'pinch', pinch: rMsg(r, t, 'pinch', decodeIdbHidPinch) }),
    5: (o, r, t) =>
      (o.event = {
        kind: 'orientation',
        orientation: rMsg(r, t, 'orientation', decodeIdbHidOrientation),
      }),
    6: (o, r, t) => (o.event = { kind: 'shake', shake: rMsg(r, t, 'shake', decodeIdbHidShake) }),
    8: (o, r, t) => (o.event = { kind: 'hinge', hinge: rMsg(r, t, 'hinge', decodeIdbHidHinge) }),
    9: (o, r, t) => (o.event = { kind: 'text', text: rMsg(r, t, 'text', decodeIdbHidText) }),
  });
  if (s.event === undefined) throw fieldFailure('HIDEvent', 'carries no event');
  return s.event;
};

const VIDEO_START = schema<IdbVideoStreamStart>([
  f('filePath', 1, 'string'),
  f('fps', 2, 'uint64'),
  e('format', 3, isVideoFormat),
  f('compressionQuality', 4, 'double'),
  f('scaleFactor', 5, 'double'),
  f('avgBitrate', 6, 'double'),
  f('keyFrameRate', 7, 'double'),
]);
export const encodeIdbVideoStreamStart = (start: IdbVideoStreamStart): Buffer =>
  encodeWith(VIDEO_START, start);
export const decodeIdbVideoStreamStart = (bytes: Uint8Array): IdbVideoStreamStart =>
  decodeWith<IdbVideoStreamStart>(bytes, VIDEO_START, { format: IDB_VIDEO_FORMATS.H264 });

export const encodeIdbVideoStreamRequest = (request: IdbVideoStreamRequest): Buffer =>
  msg((w) => {
    if (request.kind === 'start') w.writeMessage(1, encodeIdbVideoStreamStart(request.start));
    else w.writeMessage(2, encodeIdbVideoStreamStop(request.stop));
  });
export const decodeIdbVideoStreamRequest = (bytes: Uint8Array): IdbVideoStreamRequest => {
  const s = {} as { request?: IdbVideoStreamRequest };
  readFields(bytes, s, {
    1: (o, r, t) =>
      (o.request = { kind: 'start', start: rMsg(r, t, 'start', decodeIdbVideoStreamStart) }),
    2: (o, r, t) =>
      (o.request = { kind: 'stop', stop: rMsg(r, t, 'stop', decodeIdbVideoStreamStop) }),
  });
  if (s.request === undefined) throw fieldFailure('VideoStreamRequest', 'carries no control');
  return s.request;
};

export const encodeIdbVideoStreamResponse = (response: IdbVideoStreamResponse): Buffer =>
  msg((w) => {
    if (response.kind === 'logOutput') w.writeBytes(1, response.logOutput);
    else w.writeMessage(2, encodeIdbPayload(response.payload));
  });
export const decodeIdbVideoStreamResponse = (bytes: Uint8Array): IdbVideoStreamResponse => {
  const s = {} as { response?: IdbVideoStreamResponse };
  readFields(bytes, s, {
    1: (o, r, t) => (o.response = { kind: 'logOutput', logOutput: rBin(r, t, 'log_output') }),
    2: (o, r, t) =>
      (o.response = { kind: 'payload', payload: rMsg(r, t, 'payload', decodeIdbPayload) }),
  });
  if (s.response === undefined) throw fieldFailure('VideoStreamResponse', 'carries no output');
  return s.response;
};

const RECORD_START = schema<IdbRecordStart>([
  f('filePath', 1, 'string'),
  f('fps', 2, 'uint64'),
  f('compressionQuality', 4, 'double'),
  f('scaleFactor', 5, 'double'),
  f('avgBitrate', 6, 'double'),
  f('keyFrameRate', 7, 'double'),
  f('audio', 8, 'bool'),
  f('uncutAudio', 9, 'bool'),
]);
export const encodeIdbRecordStart = (start: IdbRecordStart): Buffer =>
  encodeWith(RECORD_START, start);
export const decodeIdbRecordStart = (bytes: Uint8Array): IdbRecordStart =>
  decodeWith<IdbRecordStart>(bytes, RECORD_START);

export const encodeIdbRecordRequest = (request: IdbRecordRequest): Buffer =>
  msg((w) => {
    if (request.kind === 'start') w.writeMessage(1, encodeIdbRecordStart(request.start));
    else w.writeMessage(2, encodeIdbRecordStop(request.stop));
  });
export const decodeIdbRecordRequest = (bytes: Uint8Array): IdbRecordRequest => {
  const s = {} as { request?: IdbRecordRequest };
  readFields(bytes, s, {
    1: (o, r, t) =>
      (o.request = { kind: 'start', start: rMsg(r, t, 'start', decodeIdbRecordStart) }),
    2: (o, r, t) => (o.request = { kind: 'stop', stop: rMsg(r, t, 'stop', decodeIdbRecordStop) }),
  });
  if (s.request === undefined) throw fieldFailure('RecordRequest', 'carries no control');
  return s.request;
};

const RECORD_APPLIED = schema<IdbRecordApplied>([
  f('fps', 1, 'uint64'),
  f('scaleFactor', 2, 'double'),
  f('avgBitrate', 3, 'double'),
  f('keyFrameRate', 4, 'double'),
  f('compressionQuality', 5, 'double'),
  f('audio', 6, 'bool'),
  f('uncutAudio', 7, 'bool'),
]);
export const encodeIdbRecordApplied = (applied: IdbRecordApplied): Buffer =>
  encodeWith(RECORD_APPLIED, applied);
export const decodeIdbRecordApplied = (bytes: Uint8Array): IdbRecordApplied =>
  decodeWith<IdbRecordApplied>(bytes, RECORD_APPLIED);

const RECORD_AUDIO_PROCESS = schema<IdbRecordAudioProcess>([
  f('pid', 1, 'int32'),
  f('name', 2, 'string'),
  f('frames', 3, 'uint64'),
  f('droppedFrames', 4, 'int64'),
  f('unmixedFrames', 5, 'uint64'),
  f('realignments', 6, 'uint64'),
]);
export const encodeIdbRecordAudioProcess = (process: IdbRecordAudioProcess): Buffer =>
  encodeWith(RECORD_AUDIO_PROCESS, process);
export const decodeIdbRecordAudioProcess = (bytes: Uint8Array): IdbRecordAudioProcess =>
  decodeWith<IdbRecordAudioProcess>(bytes, RECORD_AUDIO_PROCESS);

const RECORD_AUDIO = schema<IdbRecordAudio>([
  f('offset', 1, 'double'),
  f('frames', 2, 'uint64'),
  f('sampleRate', 3, 'double'),
  f('wavFilePath', 4, 'string'),
  rm('processes', 5, encodeIdbRecordAudioProcess, decodeIdbRecordAudioProcess),
  rs('failures', 6),
]);
export const encodeIdbRecordAudio = (audio: IdbRecordAudio): Buffer =>
  encodeWith(RECORD_AUDIO, audio);
export const decodeIdbRecordAudio = (bytes: Uint8Array): IdbRecordAudio =>
  decodeWith<IdbRecordAudio>(bytes, RECORD_AUDIO);

export const encodeIdbRecordResponse = (response: IdbRecordResponse): Buffer =>
  msg((w) => {
    switch (response.kind) {
      case 'logOutput':
        w.writeBytes(1, response.logOutput);
        break;
      case 'payload':
        w.writeMessage(2, encodeIdbPayload(response.payload));
        break;
      case 'applied':
        w.writeMessage(3, encodeIdbRecordApplied(response.applied));
        break;
      case 'audio':
        w.writeMessage(4, encodeIdbRecordAudio(response.audio));
        break;
      case 'audioData':
        w.writeBytes(5, response.audioData);
        break;
    }
  });
export const decodeIdbRecordResponse = (bytes: Uint8Array): IdbRecordResponse => {
  const s = {} as { response?: IdbRecordResponse };
  readFields(bytes, s, {
    1: (o, r, t) => (o.response = { kind: 'logOutput', logOutput: rBin(r, t, 'log_output') }),
    2: (o, r, t) =>
      (o.response = { kind: 'payload', payload: rMsg(r, t, 'payload', decodeIdbPayload) }),
    3: (o, r, t) =>
      (o.response = { kind: 'applied', applied: rMsg(r, t, 'applied', decodeIdbRecordApplied) }),
    4: (o, r, t) =>
      (o.response = { kind: 'audio', audio: rMsg(r, t, 'audio', decodeIdbRecordAudio) }),
    5: (o, r, t) => (o.response = { kind: 'audioData', audioData: rBin(r, t, 'audio_data') }),
  });
  if (s.response === undefined) throw fieldFailure('RecordResponse', 'carries no output');
  return s.response;
};

const rStr = readProtobufString;
const rBin = readProtobufBytes;
const rFlag = readProtobufBool;
const rNum = readProtobufDouble;
const wStr = writeProtobufString;
const wFlag = writeProtobufBool;
const wU32 = writeProtobufUint32;
const wNum = writeProtobufDouble;

type FieldReaders<State> = Readonly<{
  [fieldNumber: number]: (state: State, reader: ProtobufReader, tag: IdbProtobufTag) => void;
}>;
function readFields<State>(bytes: Uint8Array, state: State, fields: FieldReaders<State>): State {
  const reader = new ProtobufReader(bytes);
  while (reader.hasMore()) {
    const tag = reader.readTag();
    const field = fields[tag.fieldNumber];
    if (field === undefined) reader.skipField(tag.wireType);
    else field(state, reader, tag);
  }
  return state;
}
function rMsg<T>(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  label: string,
  decode: (bytes: Uint8Array) => T,
): T {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.lengthDelimited, label);
  return decode(reader.readBytes());
}
function rMapEntry(reader: ProtobufReader, tag: IdbProtobufTag, label: string): [string, string] {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.lengthDelimited, label);
  const entry = { key: '', value: '' };
  readFields(reader.readBytes(), entry, {
    1: (o, r, t) => (o.key = rStr(r, t, `${label}.key`)),
    2: (o, r, t) => (o.value = rStr(r, t, `${label}.value`)),
  });
  return [entry.key, entry.value];
}
function rEnum<T extends number>(
  reader: ProtobufReader,
  tag: IdbProtobufTag,
  guard: (value: number) => value is T,
  label: string,
): T {
  expectProtobufWireType(tag, PROTOBUF_WIRE_TYPES.varint, label);
  const value = reader.readUint32();
  // Proto3 enums are open: a value a newer companion added falls back to the zero default.
  return guard(value) ? value : (0 as T);
}
function fieldFailure(label: string, message: string): Error {
  return simulatorNativeError('COMMAND_FAILED', `idb.${label}: ${message}`, {
    reason: SIMULATOR_NATIVE_REASONS.protocolError.reason,
    dispatched: 'no',
  });
}
function enumGuard<T extends number>(
  values: Readonly<Record<string, T>>,
): (value: number) => value is T {
  const allowed = new Set<number>(Object.values(values));
  return (value): value is T => allowed.has(value);
}
