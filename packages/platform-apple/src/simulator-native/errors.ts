import {
  AppError,
  isRequestCanceledError,
  type AppErrorCode,
  type AppErrorDetails,
  type DispatchDisclosure,
  type ReasonTable,
} from '@agent-device/kernel/errors';

/**
 * The published reasons of the bundled `idb_companion` simulator backend. One row per failure the
 * companion manager, the gRPC transport, the protobuf codec, and their callers classify, so a
 * reader that must decide whether a retry is safe dispatches on the reason, never on prose.
 */
export const SIMULATOR_NATIVE_REASONS = {
  // No `idb_companion` executable could be found, so the native backend is unavailable.
  binaryNotFound: { reason: 'idb_companion_not_found' },
  // The configured companion override names no executable file.
  binaryOverrideMissing: { reason: 'idb_companion_override_missing' },
  // The companion started but reported no usable gRPC endpoint, or exited while starting.
  companionStartFailed: { reason: 'idb_companion_start_failed' },
  // The companion process or its gRPC session is not available for this request.
  companionUnavailable: { reason: 'idb_companion_unavailable' },
  // The companion answered with a non-zero gRPC status.
  grpcError: { reason: 'idb_grpc_error' },
  // The gRPC frames, protobuf payload, or response headers broke the wire protocol.
  protocolError: { reason: 'idb_protocol_error' },
  // The companion did not answer within the request budget.
  timeout: { reason: 'idb_request_timeout' },
  // The companion cannot perform the requested operation for this target.
  unsupportedOperation: { reason: 'idb_operation_unsupported' },
  // HID text was sent, but the focused field does not show it; the text may have landed.
  textEntryUnverified: { reason: 'idb_text_entry_unverified' },
  // A human holds the simulator lease, so an agent mutation must not run.
  humanHasControl: { reason: 'human_has_control' },
  // A human handoff needs one fresh observation before agent mutations can resume.
  staleObservationRequired: { reason: 'human_handoff_observation_required' },
  // The gRPC call or its response stream closed before the exchange completed.
  streamClosed: { reason: 'idb_stream_closed' },
} as const satisfies ReasonTable<'ios simulator native'>;

/** The wire spelling of one {@link SIMULATOR_NATIVE_REASONS} row. */
export type SimulatorNativeReason =
  (typeof SIMULATOR_NATIVE_REASONS)[keyof typeof SIMULATOR_NATIVE_REASONS]['reason'];

/**
 * What a native attempt proved about reaching the device. `no` provably reached nothing, `unknown`
 * may have landed, and `yes` was confirmed to land. The wire carries no `yes`: it travels as
 * `unknown`, because a reader must still observe the device before it resends.
 */
export type SimulatorNativeDispatchState = 'no' | 'unknown' | 'yes';

/** The typed inputs of {@link simulatorNativeError}. */
export type SimulatorNativeErrorOptions = Readonly<{
  /** The published reason row this failure classifies under. */
  reason: SimulatorNativeReason;
  /** What the attempt proved about reaching the device; omitted when nothing classified it. */
  dispatched?: SimulatorNativeDispatchState;
  /** Overrides the default hint for the error code. */
  hint?: string;
  /** Extra context merged into `details`; `reason` and `dispatched` always win. */
  details?: Readonly<Record<string, unknown>>;
  /** The underlying failure, kept as the error's cause. */
  cause?: unknown;
}>;

/**
 * Builds an {@link AppError} whose `details` carry a declared reason and, when the caller classifies
 * it, the dispatch disclosure. Every native backend failure goes through this factory so an
 * undeclared reason cannot reach the wire.
 */
export function simulatorNativeError(
  code: AppErrorCode,
  message: string,
  options: SimulatorNativeErrorOptions,
): AppError {
  const { reason, dispatched, hint, details, cause } = options;
  const detailsBag: AppErrorDetails = {
    ...details,
    reason,
    ...(hint === undefined ? {} : { hint }),
    ...(dispatched === undefined ? {} : { dispatched: wireDispatched(dispatched) }),
  };
  return new AppError(code, message, detailsBag, cause);
}

/**
 * The reasons that prove the companion path was never reached: the binary is absent, the companion
 * could not start or is not available, or the companion cannot serve this operation. Only these may
 * fall back to XCTest. A gRPC failure, a timeout, a stream or protocol break, a human-control
 * refusal, or a cancellation never does, even with `dispatched: 'no'`.
 */
const FALLBACK_ELIGIBLE_REASONS: ReadonlySet<string> = new Set<SimulatorNativeReason>([
  SIMULATOR_NATIVE_REASONS.binaryNotFound.reason,
  SIMULATOR_NATIVE_REASONS.companionUnavailable.reason,
  SIMULATOR_NATIVE_REASONS.companionStartFailed.reason,
  SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
]);

/**
 * Whether a failed native attempt may safely run again on the XCTest/simctl path. Only a typed
 * `AppError` that provably reached nothing (`dispatched: 'no'`) and carries one of the
 * fallback-eligible availability reasons qualifies. Every other failure, a cancellation and a
 * human-control refusal included, must surface to the caller.
 */
export function isSafeToFallbackToXctest(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (isRequestCanceledError(error)) return false;
  const details = error.details;
  if (details?.dispatched !== 'no') return false;
  const reason = details.reason;
  return typeof reason === 'string' && FALLBACK_ELIGIBLE_REASONS.has(reason);
}

function wireDispatched(state: SimulatorNativeDispatchState): DispatchDisclosure {
  return state === 'yes' ? 'unknown' : state;
}
