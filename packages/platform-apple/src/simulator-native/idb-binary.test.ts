import { describe, expect, it } from 'vitest';

import { AppError } from '@agent-device/kernel/errors';

import { IDB_COMPANION_BIN_ENV } from './backend-config.ts';
import { resolveIdbCompanionBinary } from './idb-binary.ts';

function executable(matches: (filePath: string) => boolean) {
  return async (filePath: string): Promise<boolean> => matches(filePath);
}

function only(...allowed: readonly string[]) {
  return executable((filePath) => allowed.includes(filePath));
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error('Expected the promise to reject');
}

const DARWIN_EXECUTABLE = '/Applications/AgentDevice.app/Contents/MacOS/agent-device';
const HOME_BREW_COMPANION = '/opt/homebrew/bin/idb_companion';
const LOCAL_COMPANION = '/usr/local/bin/idb_companion';

describe('explicit companion override', () => {
  it('returns an executable override before any platform check', async () => {
    const binary = await resolveIdbCompanionBinary(
      { [IDB_COMPANION_BIN_ENV]: ' /opt/idb/bin/idb_companion ' },
      {
        accessExecutable: only('/opt/idb/bin/idb_companion'),
        platform: () => 'linux',
      },
    );

    expect(binary).toEqual({ path: '/opt/idb/bin/idb_companion', source: 'env' });
    expect(Object.isFrozen(binary)).toBe(true);
  });

  it('throws TOOL_MISSING when the override names no executable, even on linux', async () => {
    const error = await rejection(
      resolveIdbCompanionBinary(
        { [IDB_COMPANION_BIN_ENV]: '/opt/idb/bin/idb_companion' },
        { accessExecutable: executable(() => false), platform: () => 'linux' },
      ),
    );

    expect(error.code).toBe('TOOL_MISSING');
    expect(error.details).toMatchObject({
      reason: 'idb_companion_override_missing',
      dispatched: 'no',
      envVar: IDB_COMPANION_BIN_ENV,
      path: '/opt/idb/bin/idb_companion',
    });
  });

  it.each(['', '   '])('ignores the blank override %j', async (override) => {
    const binary = await resolveIdbCompanionBinary(
      { [IDB_COMPANION_BIN_ENV]: override },
      { accessExecutable: executable(() => true), platform: () => 'linux' },
    );
    expect(binary).toBeUndefined();
  });
});

describe('non-darwin discovery', () => {
  it.each(['linux', 'win32', 'freebsd'])(
    'returns undefined on %s without an override',
    async (platform) => {
      const binary = await resolveIdbCompanionBinary(
        { PATH: '/usr/bin:/bin' },
        { accessExecutable: executable(() => true), platform: () => platform },
      );
      expect(binary).toBeUndefined();
    },
  );
});

describe('darwin discovery priority', () => {
  it('ignores a sibling companion when the executable is a plain node runtime', async () => {
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin' },
      {
        accessExecutable: only('/custom/idb_companion', HOME_BREW_COMPANION),
        platform: () => 'darwin',
        execPath: () => '/custom/node',
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: HOME_BREW_COMPANION, source: 'homebrew' });
  });

  it('checks a sibling companion when the runtime is Bun', async () => {
    const globalScope = globalThis as { Bun?: unknown };
    globalScope.Bun = {};
    try {
      const binary = await resolveIdbCompanionBinary(
        { PATH: '/usr/bin' },
        {
          accessExecutable: only('/custom/idb_companion', HOME_BREW_COMPANION),
          platform: () => 'darwin',
          execPath: () => '/custom/node',
          findProjectRoot: () => '/Users/wizz/project',
        },
      );

      expect(binary).toEqual({ path: '/custom/idb_companion', source: 'executable-bundle' });
    } finally {
      delete globalScope.Bun;
    }
  });

  it('prefers a companion beside the running executable', async () => {
    const sibling = `${DARWIN_EXECUTABLE.slice(0, DARWIN_EXECUTABLE.lastIndexOf('/'))}/idb_companion`;
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin' },
      {
        accessExecutable: only(sibling, HOME_BREW_COMPANION, '/usr/bin/idb_companion'),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: sibling, source: 'executable-bundle' });
  });

  it('finds a Tauri Resources sibling layout', async () => {
    const resources = '/Applications/AgentDevice.app/Contents/Resources/idb/bin/idb_companion';
    const binary = await resolveIdbCompanionBinary(
      {},
      {
        accessExecutable: only(resources),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: resources, source: 'executable-bundle' });
  });

  it('prefers a project bundle over Homebrew and PATH', async () => {
    const projectCompanion = '/Users/wizz/project/vendor/idb/bin/idb_companion';
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin' },
      {
        accessExecutable: only(projectCompanion, HOME_BREW_COMPANION, '/usr/bin/idb_companion'),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: projectCompanion, source: 'project-bundle' });
  });

  it('prefers Homebrew over PATH', async () => {
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin' },
      {
        accessExecutable: only(HOME_BREW_COMPANION, '/usr/bin/idb_companion'),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: HOME_BREW_COMPANION, source: 'homebrew' });
  });

  it('falls back to the first companion on PATH', async () => {
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/local/bin:/custom/bin' },
      {
        accessExecutable: only('/custom/bin/idb_companion'),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: '/custom/bin/idb_companion', source: 'path' });
  });

  it('returns undefined when no candidate is executable', async () => {
    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin:/bin' },
      {
        accessExecutable: executable(() => false),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toBeUndefined();
  });

  it('accepts /usr/local Homebrew layout', async () => {
    const binary = await resolveIdbCompanionBinary(
      {},
      {
        accessExecutable: only(LOCAL_COMPANION),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );

    expect(binary).toEqual({ path: LOCAL_COMPANION, source: 'homebrew' });
  });

  it('finds the notarization Helpers layout under vendor/idb and beside a Bun executable', async () => {
    const projectHelpers = '/Users/wizz/project/vendor/idb/Helpers/idb_companion';
    const fromProject = await resolveIdbCompanionBinary(
      {},
      {
        accessExecutable: only(projectHelpers, HOME_BREW_COMPANION),
        platform: () => 'darwin',
        execPath: () => DARWIN_EXECUTABLE,
        findProjectRoot: () => '/Users/wizz/project',
      },
    );
    expect(fromProject).toEqual({ path: projectHelpers, source: 'project-bundle' });

    const execHelpers = '/opt/bun/idb/Helpers/idb_companion';
    const fromExec = await resolveIdbCompanionBinary(
      {},
      {
        accessExecutable: only(execHelpers, projectHelpers),
        platform: () => 'darwin',
        execPath: () => '/opt/bun/agent-device',
        findProjectRoot: () => '/Users/wizz/project',
      },
    );
    expect(fromExec).toEqual({ path: execHelpers, source: 'executable-bundle' });
  });

  it('survives project discovery throwing from a Bun compiled executable', async () => {
    const findProjectRoot = (() => {
      throw new Error('Cannot resolve the $bunfs virtual root');
    }) as () => string | undefined;

    const binary = await resolveIdbCompanionBinary(
      { PATH: '/usr/bin' },
      {
        accessExecutable: only(HOME_BREW_COMPANION),
        platform: () => 'darwin',
        execPath: () => '/opt/bun/agent-device',
        findProjectRoot,
      },
    );

    expect(binary).toEqual({ path: HOME_BREW_COMPANION, source: 'homebrew' });
  });

  it('survives executable path discovery throwing', async () => {
    const binary = await resolveIdbCompanionBinary(
      {},
      {
        accessExecutable: only(LOCAL_COMPANION),
        platform: () => 'darwin',
        execPath: () => {
          throw new Error('No executable path in this runtime');
        },
        findProjectRoot: () => undefined,
      },
    );

    expect(binary).toEqual({ path: LOCAL_COMPANION, source: 'homebrew' });
  });
});
