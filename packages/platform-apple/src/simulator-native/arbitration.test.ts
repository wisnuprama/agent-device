import { describe, expect, it } from 'vitest';

import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';

import {
  createSimulatorControlArbitrator,
  type SimulatorControlArbitrator,
} from './arbitration.ts';

function captureAppError(action: () => unknown): AppError {
  try {
    action();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('Expected an AppError to be thrown');
}

function deferred<T>(): Readonly<{
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function expectHumanHasControl(arbitrator: SimulatorControlArbitrator, udid: string): void {
  const error = captureAppError(() => arbitrator.assertAgentCanMutate(udid));
  expect(error.code).toBe('DEVICE_IN_USE');
  expect(error.details).toMatchObject({
    reason: 'human_has_control',
    dispatched: 'no',
    udid,
  });
}

function expectStaleObservation(arbitrator: SimulatorControlArbitrator, udid: string): AppError {
  const error = captureAppError(() => arbitrator.assertAgentCanMutate(udid));
  expect(error.code).toBe('COMMAND_FAILED');
  expect(error.details).toMatchObject({
    reason: 'human_handoff_observation_required',
    dispatched: 'no',
    udid,
  });
  return error;
}

describe('default lease', () => {
  it('starts with the agent in control at epoch 1', () => {
    const arbitrator = createSimulatorControlArbitrator({ now: () => 1_000 });

    const lease = arbitrator.getLease('SIM-UDID');
    expect(lease).toEqual({
      udid: 'SIM-UDID',
      state: 'agent',
      requiresFreshObservation: false,
      observationEpoch: 1,
      inFlightAgentMutations: 0,
      lastUpdatedAtMs: 1_000,
    });
    expect(Object.isFrozen(lease)).toBe(true);
    expect(() => arbitrator.assertAgentCanMutate('SIM-UDID')).not.toThrow();
  });

  it('freezes each snapshot so callers cannot mutate the lease', () => {
    const arbitrator = createSimulatorControlArbitrator();
    const lease = arbitrator.getLease('SIM-UDID');
    expect(Object.isFrozen(lease)).toBe(true);
  });
});

describe('requestHumanControl with no in-flight mutations', () => {
  it('enters human control immediately and refuses agent mutations', () => {
    const now = 10;
    const arbitrator = createSimulatorControlArbitrator({ now: () => now });
    const snapshot = arbitrator.requestHumanControl('SIM-UDID');
    expect(snapshot).toMatchObject({
      state: 'human',
      requiresFreshObservation: true,
      observationEpoch: 1,
      inFlightAgentMutations: 0,
    });

    const error = captureAppError(() => arbitrator.assertAgentCanMutate('SIM-UDID'));
    expect(error.code).toBe('DEVICE_IN_USE');
    expect(error.details).toMatchObject({
      reason: 'human_has_control',
      dispatched: 'no',
      udid: 'SIM-UDID',
      leaseState: 'human',
    });

    expect(arbitrator.getTranscript('SIM-UDID')).toEqual([
      {
        udid: 'SIM-UDID',
        from: 'agent',
        to: 'human',
        actor: 'human',
        reason: 'human_requested_control',
        atMs: now,
        observationEpoch: 1,
      },
    ]);
  });

  it('records the caller-supplied reason', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('SIM-UDID', { reason: 'operator clicked the simulator' });
    expect(arbitrator.getTranscript('SIM-UDID')[0]).toMatchObject({
      reason: 'operator clicked the simulator',
      actor: 'human',
    });
  });
});

describe('requestHumanControl during an in-flight agent mutation', () => {
  it('enters handoff, aborts the mutation signal on request, then settles to human', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    const gate = deferred<void>();
    let signal: AbortSignal | undefined;

    const mutation = arbitrator.runAgentMutation('SIM-UDID', async (mutationSignal) => {
      signal = mutationSignal;
      await gate.promise;
      return 'settled';
    });
    expect(arbitrator.getLease('SIM-UDID').inFlightAgentMutations).toBe(1);

    const handoff = arbitrator.requestHumanControl('SIM-UDID', { cancelInFlight: true });
    expect(handoff).toMatchObject({
      state: 'handoff',
      requiresFreshObservation: true,
      inFlightAgentMutations: 1,
    });
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(true);
    const abortReason: unknown = signal?.reason;
    if (!(abortReason instanceof AppError)) throw new Error('Expected an AppError abort reason');
    expect(abortReason.code).toBe('DEVICE_IN_USE');
    expect(abortReason.details).toMatchObject({
      reason: 'human_has_control',
      dispatched: 'no',
      udid: 'SIM-UDID',
      leaseState: 'handoff',
    });

    gate.resolve();
    await expect(mutation).resolves.toBe('settled');

    const settled = arbitrator.getLease('SIM-UDID');
    expect(settled).toMatchObject({
      state: 'human',
      requiresFreshObservation: true,
      inFlightAgentMutations: 0,
    });
    expect(arbitrator.getTranscript('SIM-UDID').at(-1)).toMatchObject({
      from: 'handoff',
      to: 'human',
      actor: 'system',
      reason: 'agent_mutations_settled',
    });
    expectHumanHasControl(arbitrator, 'SIM-UDID');
  });

  it('leaves the mutation signal alone unless cancelInFlight is true', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    const gate = deferred<void>();
    let signal: AbortSignal | undefined;

    const mutation = arbitrator.runAgentMutation('SIM-UDID', async (mutationSignal) => {
      signal = mutationSignal;
      await gate.promise;
      return 'settled';
    });

    expect(arbitrator.requestHumanControl('SIM-UDID').state).toBe('handoff');
    expect(signal?.aborted).toBe(false);

    gate.resolve();
    await mutation;
    expect(arbitrator.getLease('SIM-UDID').state).toBe('human');
  });
});

describe('releaseHumanControl and fresh observation', () => {
  it('returns to the agent but requires a fresh observation before mutations', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('SIM-UDID');

    const released = arbitrator.releaseHumanControl('SIM-UDID');
    expect(released).toMatchObject({
      state: 'agent',
      requiresFreshObservation: true,
      observationEpoch: 1,
      inFlightAgentMutations: 0,
    });

    const stale = expectStaleObservation(arbitrator, 'SIM-UDID');
    expect(stale.details?.observationEpoch).toBe(1);

    await expect(
      arbitrator.runAgentMutation('SIM-UDID', async () => 'must not run'),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'human_handoff_observation_required' },
    });

    const observed = arbitrator.recordFreshObservation('SIM-UDID');
    expect(observed).toMatchObject({
      state: 'agent',
      requiresFreshObservation: false,
      observationEpoch: 2,
    });

    expect(() => arbitrator.assertAgentCanMutate('SIM-UDID')).not.toThrow();
  });

  it('is a no-op when the agent already holds the lease', () => {
    const arbitrator = createSimulatorControlArbitrator({ now: () => 42 });
    const snapshot = arbitrator.releaseHumanControl('SIM-UDID');
    expect(snapshot).toMatchObject({
      state: 'agent',
      requiresFreshObservation: false,
      observationEpoch: 1,
      lastUpdatedAtMs: 42,
    });
    expect(arbitrator.getTranscript('SIM-UDID')).toEqual([]);
  });

  it('does not advance the epoch for an observation taken while a human holds control', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('SIM-UDID');
    const observed = arbitrator.recordFreshObservation('SIM-UDID');
    expect(observed).toMatchObject({
      state: 'human',
      requiresFreshObservation: true,
      observationEpoch: 1,
    });
    expectHumanHasControl(arbitrator, 'SIM-UDID');
  });
});

describe('transcript', () => {
  it('filters by UDID and keeps transition order', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('A');
    arbitrator.releaseHumanControl('A');
    arbitrator.requestHumanControl('B');

    expect(arbitrator.getTranscript('A')).toHaveLength(2);
    expect(arbitrator.getTranscript('A').map((event) => event.to)).toEqual(['human', 'agent']);
    expect(arbitrator.getTranscript('B')).toHaveLength(1);
    expect(arbitrator.getTranscript()).toHaveLength(3);
    expect(arbitrator.getTranscript()[2]).toMatchObject({ udid: 'B', to: 'human' });
  });

  it('caps the ring buffer at maxTranscriptEvents, dropping the oldest events', () => {
    let now = 0;
    const arbitrator = createSimulatorControlArbitrator({
      now: () => (now += 1),
      maxTranscriptEvents: 3,
    });

    arbitrator.requestHumanControl('SIM-UDID');
    arbitrator.releaseHumanControl('SIM-UDID');
    arbitrator.requestHumanControl('SIM-UDID');
    arbitrator.releaseHumanControl('SIM-UDID');

    const transcript = arbitrator.getTranscript();
    expect(transcript).toHaveLength(3);
    expect(transcript.map((event) => event.to)).toEqual(['agent', 'human', 'agent']);
    expect(transcript.at(-1)).toMatchObject({
      from: 'human',
      to: 'agent',
      actor: 'human',
      reason: 'human_released_control',
    });
    expect(arbitrator.getTranscript('SIM-UDID')).toHaveLength(3);
  });

  it('normalizes a non-finite or fractional limit', () => {
    const arbitrator = createSimulatorControlArbitrator({ maxTranscriptEvents: 2.9 });
    arbitrator.requestHumanControl('A');
    arbitrator.releaseHumanControl('A');
    arbitrator.requestHumanControl('A');
    expect(arbitrator.getTranscript()).toHaveLength(2);

    const infinite = createSimulatorControlArbitrator({
      maxTranscriptEvents: Number.POSITIVE_INFINITY,
    });
    infinite.requestHumanControl('A');
    expect(infinite.getTranscript()).toHaveLength(1);
  });

  it('clears one simulator without touching the other', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('A');
    arbitrator.requestHumanControl('B');

    arbitrator.clear('A');
    expect(arbitrator.getTranscript('A')).toEqual([]);
    expect(arbitrator.getTranscript('B')).toHaveLength(1);
    expect(arbitrator.getLease('A')).toMatchObject({ state: 'agent', observationEpoch: 1 });

    arbitrator.clear();
    expect(arbitrator.getTranscript()).toEqual([]);
    expect(arbitrator.getLease('B')).toMatchObject({ state: 'agent', observationEpoch: 1 });
  });

  it('aborts in-flight mutations when the simulator is cleared', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    const gate = deferred<void>();
    let signal: AbortSignal | undefined;

    const mutation = arbitrator.runAgentMutation('SIM-UDID', async (mutationSignal) => {
      signal = mutationSignal;
      await gate.promise;
      return 'settled';
    });

    arbitrator.clear('SIM-UDID');
    expect(signal?.aborted).toBe(true);
    expect(isRequestCanceledError(signal?.reason)).toBe(true);

    gate.resolve();
    await mutation;
    expect(arbitrator.getLease('SIM-UDID')).toMatchObject({ state: 'agent', observationEpoch: 1 });
  });
});

describe('external abort forwarding', () => {
  it('forwards the caller abort reason to the mutation signal', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    const external = new AbortController();
    const gate = deferred<void>();
    let signal: AbortSignal | undefined;

    const mutation = arbitrator.runAgentMutation(
      'SIM-UDID',
      async (mutationSignal) => {
        signal = mutationSignal;
        await gate.promise;
      },
      { signal: external.signal },
    );
    const reason = new Error('caller canceled');
    external.abort(reason);
    expect(signal?.reason).toBe(reason);

    gate.resolve();
    await mutation;
  });

  it('forwards the reason of a caller signal that is already aborted', async () => {
    const arbitrator = createSimulatorControlArbitrator();
    const external = new AbortController();
    const reason = new Error('already canceled');
    external.abort(reason);

    const seen = await arbitrator.runAgentMutation(
      'SIM-UDID',
      async (mutationSignal) => mutationSignal.reason as unknown,
      { signal: external.signal },
    );
    expect(seen).toBe(reason);
  });
});

describe('observation generations', () => {
  it('does not clear the requirement with an observation that started under human control', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('SIM-UDID');
    const started = arbitrator.beginObservation('SIM-UDID');

    arbitrator.releaseHumanControl('SIM-UDID');
    const lease = arbitrator.recordFreshObservation('SIM-UDID', started);

    expect(lease).toMatchObject({ state: 'agent', requiresFreshObservation: true });
    expectStaleObservation(arbitrator, 'SIM-UDID');
  });

  it('does not clear the requirement when a handoff happened during the observation', () => {
    const arbitrator = createSimulatorControlArbitrator();
    const started = arbitrator.beginObservation('SIM-UDID');

    arbitrator.requestHumanControl('SIM-UDID');
    arbitrator.releaseHumanControl('SIM-UDID');
    arbitrator.recordFreshObservation('SIM-UDID', started);

    expect(arbitrator.getLease('SIM-UDID').requiresFreshObservation).toBe(true);
  });

  it('clears the requirement with an observation that started after the release', () => {
    const arbitrator = createSimulatorControlArbitrator();
    arbitrator.requestHumanControl('SIM-UDID');
    arbitrator.releaseHumanControl('SIM-UDID');
    const started = arbitrator.beginObservation('SIM-UDID');

    const lease = arbitrator.recordFreshObservation('SIM-UDID', started);

    expect(lease).toMatchObject({ state: 'agent', requiresFreshObservation: false });
    expect(() => arbitrator.assertAgentCanMutate('SIM-UDID')).not.toThrow();
  });
});
