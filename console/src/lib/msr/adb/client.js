/**
 * High-level ADB client: shell, exec, file transfer and package install.
 *
 * Everything here runs over one authenticated `AdbConnection`; there is no
 * platform adb server or subprocess.  Path handling on the local filesystem is
 * kept in `files.ms` so this layer stays transport/protocol focused and can be
 * exercised with in-memory byte arrays.
 */

import { concatBytes, toBytes, utf8Decode } from '../stdlib/bytes.js';
import { AdbError } from './protocol.js';
import {
  SHELL_PACKET, createShellParser, execService,
  shellService, shellV2Service,
} from './shell.js';
import { SyncClient } from './sync.js';

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Quote one argument for the device shell (`sh`).
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a command through `shell,v2,raw:` and split stdout/stderr/exit status.
 * Falls back to the old `shell:` service when the device is too old for v2.
 *
 * @param {import('./connection.js').AdbConnection} connection
 * @param {string} command
 * @param {{timeout?: number, onStdout?: (chunk: Uint8Array) => void,
 *   onStderr?: (chunk: Uint8Array) => void, v2?: boolean}} [options]
 * @returns {Promise<{stdout: Uint8Array, stderr: Uint8Array,
 *   exitCode: number|null, shellV2: boolean}>}
 */
export async function runShell(connection, command, options = {}) {
  const timeout = options.timeout;
  if (options.v2 === false) {
    const stream = await connection.openService(shellService(command), { timeout });
    const output = await stream.collect({ timeout });
    options.onStdout?.(output);
    return {
      stdout: output, stderr: new Uint8Array(0), exitCode: null, shellV2: false,
    };
  }

  let stream;
  try {
    stream = await connection.openService(shellV2Service(command), { timeout });
  } catch (error) {
    if (!(error instanceof AdbError) || error.code !== 'EOPEN') throw error;
    return runShell(connection, command, { ...options, v2: false });
  }

  const parser = createShellParser();
  const stdout = [];
  const stderr = [];
  let exitCode = null;
  const deadline = timeout && timeout > 0 ? Date.now() + timeout : 0;
  while (true) {
    const remaining = deadline ? Math.max(1, deadline - Date.now()) : undefined;
    const chunk = await stream.read({ timeout: remaining });
    if (!chunk) break;
    for (const packet of parser.push(chunk)) {
      if (packet.id === SHELL_PACKET.STDOUT) {
        stdout.push(packet.data);
        options.onStdout?.(packet.data);
      } else if (packet.id === SHELL_PACKET.STDERR) {
        stderr.push(packet.data);
        options.onStderr?.(packet.data);
      } else if (packet.id === SHELL_PACKET.EXIT && packet.data.length > 0) {
        exitCode = packet.data[0];
      }
    }
  }
  if (!parser.finish()) throw new AdbError('truncated shell protocol from the device');
  return {
    stdout: concatBytes(...stdout),
    stderr: concatBytes(...stderr),
    exitCode,
    shellV2: true,
  };
}

/**
 * Client facade over a connected transport.
 */
export class AdbClient {
  /** @param {import('./connection.js').AdbConnection} connection */
  constructor(connection) {
    this.connection = connection;
    /** @type {SyncClient|null} */
    this.sync = null;
  }

  get banner() {
    return this.connection.banner;
  }

  get maxPayload() {
    return this.connection.maxPayload;
  }

  /** @returns {Promise<SyncClient>} */
  async syncClient() {
    if (!this.sync || this.sync.closed) {
      const stream = await this.connection.openService('sync:');
      this.sync = new SyncClient(stream);
    }
    return this.sync;
  }

  /** Close the sync service (leaving the transport open). */
  async closeSync() {
    if (!this.sync) return;
    const sync = this.sync;
    this.sync = null;
    await sync.quit().catch(() => {});
  }

  /**
   * @param {string} command
   * @param {Parameters<typeof runShell>[2]} [options]
   * @returns {Promise<{stdout: Uint8Array, stderr: Uint8Array,
   *   exitCode: number|null, shellV2: boolean}>}
   */
  shell(command, options = {}) {
    return runShell(this.connection, command, options);
  }

  /**
   * Return stdout only, the way `adb exec-out` does.
   * @param {string} command
   * @param {{timeout?: number}} [options]
   * @returns {Promise<Uint8Array>}
   */
  async execOut(command, options = {}) {
    const stream = await this.connection.openService(execService(command), options);
    return stream.collect(options);
  }

  /** @param {string} path */
  async stat(path) {
    return (await this.syncClient()).stat(path);
  }

  /** @param {string} path */
  async list(path) {
    return (await this.syncClient()).list(path);
  }

  /**
   * @param {string} path
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} data
   * @param {{mode?: number, mtime?: number}} [options]
   */
  async pushBytes(path, data, options = {}) {
    const sync = await this.syncClient();
    await sync.push(path, toBytes(data), {
      mode: options.mode ?? 0o100644,
      mtime: options.mtime ?? nowSeconds(),
    });
  }

  /** @param {string} path @returns {Promise<Uint8Array>} */
  async pullBytes(path) {
    return (await this.syncClient()).pull(path);
  }

  /**
   * Push an APK and install it with `pm install`, then remove the temporary
   * copy.  Streaming installs (`cmd package install -S`) are not used so the
   * approach also works on older Android releases.
   *
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} apk
   * @param {{name?: string, replace?: boolean, downgrade?: boolean,
   *   grant?: boolean, user?: string|number, timeout?: number,
   *   remote?: string}} [options]
   * @returns {Promise<{success: boolean, output: string, remote: string}>}
   */
  async installApk(apk, options = {}) {
    const bytes = toBytes(apk);
    const name = (options.name || `app-${Date.now()}.apk`).replace(/[^A-Za-z0-9._-]/g, '_');
    const remote = options.remote || `/data/local/tmp/msr-${name}`;
    await this.pushBytes(remote, bytes, { mode: 0o100644 });
    const flags = [];
    if (options.replace !== false) flags.push('-r');
    if (options.downgrade) flags.push('-d');
    if (options.grant) flags.push('-g');
    if (options.user !== undefined && options.user !== null && options.user !== '') {
      flags.push('--user', String(options.user));
    }
    const command = ['pm', 'install', ...flags, shellQuote(remote)].join(' ');
    let result;
    try {
      result = await this.shell(command, { timeout: options.timeout ?? 300000 });
    } finally {
      await this.shell(`rm -f ${shellQuote(remote)}`, { timeout: 15000 }).catch(() => {});
    }
    const output = utf8Decode(result.stdout) + utf8Decode(result.stderr);
    const success = result.exitCode === 0 || /\bSuccess\b/.test(output);
    if (!success) {
      throw new AdbError(`package install failed: ${output.trim() || 'unknown error'}`);
    }
    return { success, output, remote };
  }

  /**
   * @param {string} packageName
   * @param {{keepData?: boolean, user?: string|number, timeout?: number}} [options]
   * @returns {Promise<{success: boolean, output: string}>}
   */
  async uninstall(packageName, options = {}) {
    const flags = [];
    if (options.keepData) flags.push('-k');
    if (options.user !== undefined && options.user !== null && options.user !== '') {
      flags.push('--user', String(options.user));
    }
    const command = ['pm', 'uninstall', ...flags, shellQuote(packageName)].join(' ');
    const result = await this.shell(command, { timeout: options.timeout ?? 120000 });
    const output = utf8Decode(result.stdout) + utf8Decode(result.stderr);
    const success = result.exitCode === 0 || /\bSuccess\b/.test(output);
    if (!success) {
      throw new AdbError(`package uninstall failed: ${output.trim() || 'unknown error'}`);
    }
    return { success, output };
  }

  /**
   * @param {string} [mode] `recovery`, `bootloader`, `sideload`, ...
   * @returns {Promise<void>}
   */
  async reboot(mode = '') {
    try {
      const stream = await this.connection.openService(`reboot:${mode || ''}`, { timeout: 10000 });
      await stream.collect({ timeout: 10000 }).catch(() => {});
    } catch (error) {
      // A device that reboots immediately may drop the transport first.
      if (!(error instanceof AdbError)) throw error;
    }
  }

  /** @param {string} name @returns {Promise<string>} */
  async getProp(name) {
    const result = await this.shell(`getprop ${shellQuote(name)}`);
    return utf8Decode(result.stdout).trim();
  }

  /** Close the sync service and the transport. */
  async close() {
    await this.closeSync();
    await this.connection.close();
  }
}
