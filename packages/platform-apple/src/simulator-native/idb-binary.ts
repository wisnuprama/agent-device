import path from 'node:path';

import { hostFileStat } from '@agent-device/host-kit/host-file';
import { hostNodeExecutablePath, hostPlatform } from '@agent-device/host-kit/process';
import { findProjectRoot } from '@agent-device/host-kit/version';
import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { IDB_COMPANION_BIN_ENV } from './backend-config.ts';
import { SIMULATOR_NATIVE_REASONS } from './errors.ts';

/** Where a resolved companion came from, in the order discovery tried. */
export type IdbBinarySource = 'env' | 'executable-bundle' | 'project-bundle' | 'homebrew' | 'path';

/** An executable companion and the path that produced it. */
export type ResolvedIdbCompanionBinary = Readonly<{
  path: string;
  source: IdbBinarySource;
}>;

/** Host seams a caller may replace in tests; every one defaults to the real host. */
export type IdbBinaryDiscoveryDeps = Readonly<{
  accessExecutable?: (filePath: string) => Promise<boolean>;
  findProjectRoot?: () => string | undefined;
  execPath?: () => string | undefined;
  platform?: () => string;
}>;

const HOMEBREW_COMPANION_PATHS = [
  '/opt/homebrew/bin/idb_companion',
  '/usr/local/bin/idb_companion',
] as const;

/**
 * Resolves the bundled `idb_companion` executable for this host.
 *
 * The override is read first, before the platform check, so a caller on any host can name a
 * companion. On macOS the search then prefers paths beside the running executable, which is what
 * a Bun single-file executable or a Tauri app bundle supplies, and only then falls back to a
 * project checkout, Homebrew, and `PATH`. Returns `undefined` when no companion exists, so the
 * caller can degrade to XCTest; a missing override throws because the caller asked for that exact
 * binary.
 */
export async function resolveIdbCompanionBinary(
  env: Readonly<EnvMap>,
  deps: IdbBinaryDiscoveryDeps = {},
): Promise<ResolvedIdbCompanionBinary | undefined> {
  const accessExecutable = deps.accessExecutable ?? isExecutableFile;
  const override = env[IDB_COMPANION_BIN_ENV]?.trim();
  if (override) {
    if (await accessExecutable(override)) return frozenResult(override, 'env');
    throw new AppError(
      'TOOL_MISSING',
      `${IDB_COMPANION_BIN_ENV} names no executable file: ${override}`,
      {
        reason: SIMULATOR_NATIVE_REASONS.binaryOverrideMissing.reason,
        dispatched: 'no',
        envVar: IDB_COMPANION_BIN_ENV,
        path: override,
      },
    );
  }

  const platform = deps.platform?.() ?? hostPlatform();
  if (platform !== 'darwin') return undefined;

  // A sibling companion only belongs to a Bun app bundle or another packaged executable. Under a
  // plain `node`, its directory is a package-manager bin directory such as /usr/local/bin, where a
  // sibling companion is Homebrew's and must be found by the Homebrew step below (#L3).
  const executableBundles = usesExecutableBundleLayout(deps.execPath)
    ? executableBundleCandidates(deps.execPath)
    : [];
  const foundInBundle = await findFirstExecutable(executableBundles, accessExecutable);
  if (foundInBundle) return frozenResult(foundInBundle, 'executable-bundle');

  const projectBundles = projectBundleCandidates(deps.findProjectRoot);
  const foundInProject = await findFirstExecutable(projectBundles, accessExecutable);
  if (foundInProject) return frozenResult(foundInProject, 'project-bundle');

  const foundInHomebrew = await findFirstExecutable(HOMEBREW_COMPANION_PATHS, accessExecutable);
  if (foundInHomebrew) return frozenResult(foundInHomebrew, 'homebrew');

  const foundInPath = await findFirstExecutable(pathCandidates(env.PATH), accessExecutable);
  if (foundInPath) return frozenResult(foundInPath, 'path');

  return undefined;
}

function frozenResult(binaryPath: string, source: IdbBinarySource): ResolvedIdbCompanionBinary {
  return Object.freeze({ path: binaryPath, source });
}

async function findFirstExecutable(
  candidates: readonly string[],
  accessExecutable: (filePath: string) => Promise<boolean>,
): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.length === 0 || seen.has(candidate)) continue;
    seen.add(candidate);
    if (await accessExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** `true` for a regular file with any execute bit set for its owner, group, or others. */
async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stats = await hostFileStat(filePath);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function executableDir(execPath: (() => string | undefined) | undefined): string | undefined {
  const resolved = resolveExecutablePath(execPath);
  if (!resolved) return undefined;
  return path.dirname(resolved);
}

function resolveExecutablePath(
  execPath: (() => string | undefined) | undefined,
): string | undefined {
  try {
    return execPath ? execPath() : hostNodeExecutablePath();
  } catch {
    return undefined;
  }
}

/** Whether this runtime can ship a companion beside its executable. */
function usesExecutableBundleLayout(execPath: (() => string | undefined) | undefined): boolean {
  if ((globalThis as { Bun?: unknown }).Bun !== undefined) return true;
  const resolved = resolveExecutablePath(execPath);
  if (!resolved) return false;
  return !isNodeExecutableBasename(path.basename(resolved));
}

/** Whether a basename is the plain Node.js runtime, whose directory is not an app bundle. */
function isNodeExecutableBasename(basename: string): boolean {
  const lowered = basename.toLowerCase();
  return lowered === 'node' || lowered === 'node.exe';
}

/** Layouts a Tauri bundle or a Bun compiled executable can ship a companion in. */
function executableBundleCandidates(
  execPath: (() => string | undefined) | undefined,
): readonly string[] {
  const execDir = executableDir(execPath);
  if (!execDir) return [];
  return [
    path.join(execDir, 'idb_companion'),
    path.join(execDir, 'idb', 'Helpers', 'idb_companion'),
    path.join(execDir, 'idb', 'bin', 'idb_companion'),
    path.resolve(execDir, '..', 'Helpers', 'idb_companion'),
    path.resolve(execDir, '..', 'Resources', 'idb', 'bin', 'idb_companion'),
    path.resolve(execDir, '..', 'Resources', 'idb_companion'),
  ];
}

/**
 * Layouts a source checkout ships. The lookup stays inside `try` because a Bun compiled
 * executable reads a virtual `$bunfs` root, where project discovery cannot succeed.
 */
function projectBundleCandidates(
  findProjectRootDep: (() => string | undefined) | undefined,
): readonly string[] {
  let projectRoot: string | undefined;
  try {
    projectRoot = findProjectRootDep ? findProjectRootDep() : findProjectRoot();
  } catch {
    return [];
  }
  if (!projectRoot) return [];
  return [
    path.join(projectRoot, 'vendor', 'idb', 'Helpers', 'idb_companion'),
    path.join(projectRoot, 'vendor', 'idb', 'bin', 'idb_companion'),
    path.join(projectRoot, 'apple', 'idb', 'Helpers', 'idb_companion'),
    path.join(projectRoot, 'apple', 'idb', 'bin', 'idb_companion'),
  ];
}

function pathCandidates(envPath: string | undefined): readonly string[] {
  if (!envPath) return [];
  return envPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => path.join(entry, 'idb_companion'));
}
