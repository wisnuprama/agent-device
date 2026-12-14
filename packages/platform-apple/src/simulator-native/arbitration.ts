import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { SIMULATOR_NATIVE_REASONS } from './errors.ts';

/**
 * Which party may drive one simulator. `agent` is the automation default, `human` is an
 * interactive session in the host UI, and `handoff` is the window where a human has asked for
 * control while agent mutations are still settling.
 */
export type SimulatorControlLeaseState = 'agent' | 'human' | 'handoff';

/** One recorded lease transition, in order, for the operator transcript. */
export type SimulatorControlHandoffEvent = Readonly<{
  udid: string;
  from: SimulatorControlLeaseState;
  to: SimulatorControlLeaseState;
  actor: 'agent' | 'human' | 'system';
  reason: string;
  atMs: number;
  observationEpoch: number;
}>;

/** An immutable view of one simulator's lease. */
export type SimulatorControlLeaseSnapshot = Readonly<{
  udid: string;
  state: SimulatorControlLeaseState;
  requiresFreshObservation: boolean;
  observationEpoch: number;
  inFlightAgentMutations: number;
  lastUpdatedAtMs: number;
}>;

/** Construction options for {@link SimulatorControlArbitrator}. */
export type SimulatorControlArbitratorOptions = Readonly<{
  now?: () => number;
  onHandoff?: (event: SimulatorControlHandoffEvent) => void;
  maxTranscriptEvents?: number;
}>;

const DEFAULT_MAX_TRANSCRIPT_EVENTS = 200;

const HUMAN_CONTROL_REQUEST_REASON = 'human_requested_control';
const HUMAN_CONTROL_RELEASE_REASON = 'human_released_control';
const AGENT_MUTATIONS_SETTLED_REASON = 'agent_mutations_settled';

type LeaseRecord = {
  udid: string;
  state: SimulatorControlLeaseState;
  requiresFreshObservation: boolean;
  observationEpoch: number;
  inFlightAgentMutations: number;
  lastUpdatedAtMs: number;
  /**
   * Advances on every human request and release, so an observation that started before a handoff
   * cannot clear the fresh-observation requirement the handoff set.
   */
  handoffGeneration: number;
  controllers: Set<AbortController>;
};

/**
 * Arbitrates one simulator between a human in the host UI and the automation agent.
 *
 * A human request always wins: it moves the lease to `human`, or to `handoff` while agent
 * mutations are in flight, and it forces one fresh observation before agent mutations resume.
 * Agent mutations hold an {@link AbortSignal} so a human request can cancel work it did not ask
 * for.
 */
export class SimulatorControlArbitrator {
  private readonly now: () => number;
  private readonly onHandoff: ((event: SimulatorControlHandoffEvent) => void) | undefined;
  private readonly maxTranscriptEvents: number;
  private readonly leases = new Map<string, LeaseRecord>();
  private transcript: SimulatorControlHandoffEvent[] = [];

  constructor(options: SimulatorControlArbitratorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onHandoff = options.onHandoff;
    this.maxTranscriptEvents = normalizeTranscriptLimit(options.maxTranscriptEvents);
  }

  getLease(udid: string): SimulatorControlLeaseSnapshot {
    return this.snapshot(this.leaseFor(udid));
  }

  /**
   * Hands control to the human. In-flight agent mutations move the lease to `handoff`;
   * `cancelInFlight` aborts their signals so the agent stops promptly.
   */
  requestHumanControl(
    udid: string,
    options: { reason?: string; cancelInFlight?: boolean } = {},
  ): SimulatorControlLeaseSnapshot {
    const lease = this.leaseFor(udid);
    const from = lease.state;
    lease.handoffGeneration += 1;
    if (lease.inFlightAgentMutations > 0) {
      lease.state = 'handoff';
      if (options.cancelInFlight === true) {
        for (const controller of lease.controllers) {
          controller.abort(humanTookControlError(udid, lease.state));
        }
      }
    } else {
      lease.state = 'human';
    }
    lease.requiresFreshObservation = true;
    lease.lastUpdatedAtMs = this.now();
    this.recordTransition(
      lease,
      from,
      lease.state,
      'human',
      options.reason ?? HUMAN_CONTROL_REQUEST_REASON,
    );
    return this.snapshot(lease);
  }

  /**
   * Returns control to the agent. The lease keeps `requiresFreshObservation` set until
   * {@link recordFreshObservation}, so the agent cannot mutate the surface the human left unseen.
   */
  releaseHumanControl(
    udid: string,
    options: { reason?: string } = {},
  ): SimulatorControlLeaseSnapshot {
    const lease = this.leaseFor(udid);
    const from = lease.state;
    if (from === 'agent') return this.snapshot(lease);
    lease.handoffGeneration += 1;
    lease.state = 'agent';
    lease.requiresFreshObservation = true;
    lease.lastUpdatedAtMs = this.now();
    this.recordTransition(
      lease,
      from,
      'agent',
      'human',
      options.reason ?? HUMAN_CONTROL_RELEASE_REASON,
    );
    return this.snapshot(lease);
  }

  /**
   * Marks the start of one agent observation and answers the handoff generation it started in.
   * Pass the answer to {@link recordFreshObservation} when the observation completes.
   */
  beginObservation(udid: string): number {
    return this.leaseFor(udid).handoffGeneration;
  }

  /**
   * Records one observation the agent made while it holds the lease. With `startedGeneration`
   * (from {@link beginObservation}), an observation that began before the latest human request or
   * release does not count: it may show the surface the human was still changing.
   */
  recordFreshObservation(udid: string, startedGeneration?: number): SimulatorControlLeaseSnapshot {
    const lease = this.leaseFor(udid);
    const current =
      startedGeneration === undefined || startedGeneration === lease.handoffGeneration;
    if (lease.state === 'agent' && current) {
      lease.observationEpoch += 1;
      lease.requiresFreshObservation = false;
      lease.lastUpdatedAtMs = this.now();
    }
    return this.snapshot(lease);
  }

  /** Refuses an agent mutation while a human owns control or a fresh observation is due. */
  assertAgentCanMutate(udid: string): void {
    const lease = this.leaseFor(udid);
    if (lease.state === 'human' || lease.state === 'handoff') {
      throw new AppError('DEVICE_IN_USE', 'Human user currently has control of the simulator.', {
        reason: SIMULATOR_NATIVE_REASONS.humanHasControl.reason,
        dispatched: 'no',
        udid,
        leaseState: lease.state,
      });
    }
    if (lease.requiresFreshObservation) {
      throw new AppError(
        'COMMAND_FAILED',
        'Fresh snapshot or frame is required after human control before agent mutations can resume.',
        {
          reason: SIMULATOR_NATIVE_REASONS.staleObservationRequired.reason,
          dispatched: 'no',
          udid,
          observationEpoch: lease.observationEpoch,
        },
      );
    }
  }

  /**
   * Runs one agent mutation under the lease. The task receives an abort signal that fires when a
   * human takes control with `cancelInFlight`, or when the caller's own signal aborts.
   */
  async runAgentMutation<T>(
    udid: string,
    task: (signal: AbortSignal) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    this.assertAgentCanMutate(udid);
    const lease = this.leaseFor(udid);
    const controller = new AbortController();
    const externalSignal = options.signal;
    const forwardAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    lease.controllers.add(controller);
    lease.inFlightAgentMutations += 1;
    lease.lastUpdatedAtMs = this.now();
    try {
      return await task(controller.signal);
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      lease.controllers.delete(controller);
      lease.inFlightAgentMutations = Math.max(0, lease.inFlightAgentMutations - 1);
      if (lease.inFlightAgentMutations === 0 && lease.state === 'handoff') {
        lease.state = 'human';
        lease.lastUpdatedAtMs = this.now();
        this.recordTransition(lease, 'handoff', 'human', 'system', AGENT_MUTATIONS_SETTLED_REASON);
      }
    }
  }

  /** Recent lease transitions, newest last, optionally for one simulator. */
  getTranscript(udid?: string): readonly SimulatorControlHandoffEvent[] {
    const events =
      udid === undefined
        ? this.transcript.slice()
        : this.transcript.filter((event) => event.udid === udid);
    return Object.freeze(events);
  }

  /** Drops one simulator's lease and transcript, or all of them. In-flight mutations abort. */
  clear(udid?: string): void {
    if (udid === undefined) {
      for (const lease of this.leases.values()) abortCleared(lease);
      this.leases.clear();
      this.transcript = [];
      return;
    }
    const lease = this.leases.get(udid);
    if (lease) {
      abortCleared(lease);
      this.leases.delete(udid);
    }
    this.transcript = this.transcript.filter((event) => event.udid !== udid);
  }

  private leaseFor(udid: string): LeaseRecord {
    const existing = this.leases.get(udid);
    if (existing) return existing;
    const created: LeaseRecord = {
      udid,
      state: 'agent',
      requiresFreshObservation: false,
      observationEpoch: 1,
      inFlightAgentMutations: 0,
      lastUpdatedAtMs: this.now(),
      handoffGeneration: 0,
      controllers: new Set(),
    };
    this.leases.set(udid, created);
    return created;
  }

  private snapshot(lease: LeaseRecord): SimulatorControlLeaseSnapshot {
    return Object.freeze({
      udid: lease.udid,
      state: lease.state,
      requiresFreshObservation: lease.requiresFreshObservation,
      observationEpoch: lease.observationEpoch,
      inFlightAgentMutations: lease.inFlightAgentMutations,
      lastUpdatedAtMs: lease.lastUpdatedAtMs,
    });
  }

  private recordTransition(
    lease: LeaseRecord,
    from: SimulatorControlLeaseState,
    to: SimulatorControlLeaseState,
    actor: SimulatorControlHandoffEvent['actor'],
    reason: string,
  ): void {
    if (from === to) return;
    const event: SimulatorControlHandoffEvent = Object.freeze({
      udid: lease.udid,
      from,
      to,
      actor,
      reason,
      atMs: lease.lastUpdatedAtMs,
      observationEpoch: lease.observationEpoch,
    });
    this.transcript.push(event);
    if (this.transcript.length > this.maxTranscriptEvents) {
      this.transcript.splice(0, this.transcript.length - this.maxTranscriptEvents);
    }
    this.invokeHandoff(event);
  }

  private invokeHandoff(event: SimulatorControlHandoffEvent): void {
    const handler = this.onHandoff;
    if (!handler) return;
    try {
      handler(event);
    } catch {
      // An observer failure must not corrupt the lease state machine.
    }
  }
}

export function createSimulatorControlArbitrator(
  options: SimulatorControlArbitratorOptions = {},
): SimulatorControlArbitrator {
  return new SimulatorControlArbitrator(options);
}

/** The abort reason of an in-flight agent mutation a human request canceled. */
function humanTookControlError(udid: string, leaseState: SimulatorControlLeaseState): AppError {
  return new AppError('DEVICE_IN_USE', 'Human user took control of the simulator.', {
    reason: SIMULATOR_NATIVE_REASONS.humanHasControl.reason,
    dispatched: 'no',
    udid,
    leaseState,
  });
}

/** Aborts every in-flight agent mutation of `lease` as a canceled request. */
function abortCleared(lease: LeaseRecord): void {
  for (const controller of lease.controllers) {
    controller.abort(
      createRequestCanceledError({
        udid: lease.udid,
        canceledBy: 'Simulator control arbitrator cleared',
      }),
    );
  }
}

function normalizeTranscriptLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_TRANSCRIPT_EVENTS;
  return Math.max(1, Math.floor(value));
}
