/**
 * Install the owned runtime.
 *
 * This is the one place that publishes our globals, and it is deliberately
 * never called at import time. An embedder that already has `Buffer`, `fs` or
 * `Uint8Array` objects keeps them; a portable embedder calls this before loading
 * the compiler to get our substrate instead.
 *
 * Order matters: the process record and the stream/worker modules are written
 * against the owned classes and the plain-object `process`, so the classes go
 * in first. `installProcess` then replaces the process record, and the stream
 * and worker APIs are already usable because they do not depend on globals.
 *
 * Nothing here reads the environment or argv on its own: the caller passes
 * the argument vector it wants installed.
 */

import {
  ArrayBuffer,
  DataView,
  File,
  Map,
  Set,
  Uint8Array,
  installCore,
} from './core.js';
import {
  Function,
  defineFunctionAddress,
  defineFunctionBody,
  installFunction,
  invokeFunction,
} from './function.js';
import { Module, installModule } from './module.js';
import {
  addTask,
  advanceSchedule,
  createSchedule,
  nextDeadline,
  removeTask,
  scheduleOnce,
  schedulePeriodic,
} from './schedule.js';
import { OwnedProcess, installProcess } from './process.js';
import { EventEmitter, Readable, Writable, Duplex, Transform, PassThrough } from './pipe.js';
import { Worker, parentPort, threadsAvailable } from './worker.js';

/**
 * @typedef {{
 *   core: any,
 *   process: OwnedProcess|null,
 *   schedule: any,
 *   streams: any,
 *   worker: any,
 *   classes: {ArrayBuffer: any, DataView: any, File: any, Function: any,
 *             Map: any, Module: any, Set: any, Uint8Array: any},
 *   functions: any,
 * }} InstalledRuntime
 */

/**
 * Publish the requested owned globals on `target`.
 *
 * @param {any} [target] object to install onto (defaults to `globalThis`)
 * @param {{core?: boolean, process?: boolean, streams?: boolean,
 *          argv?: string[]}} [options]
 * @returns {InstalledRuntime}
 */
export function installRuntime(target = globalThis, options = {}) {
  const installCoreGlobal = options.core !== false;
  const installProcessGlobal = options.process !== false;

  const functions = { defineFunctionAddress, defineFunctionBody, invokeFunction };
  const schedule = {
    addTask, advanceSchedule, createSchedule, nextDeadline, removeTask,
    scheduleOnce, schedulePeriodic,
  };
  const result = /** @type {InstalledRuntime} */ ({
    core: null,
    functions,
    process: null,
    schedule,
    streams: null,
    worker: null,
  });

  if (installCoreGlobal) result.core = installCore(target);
  // The file container is one of our runtime primitives even when a caller
  // keeps existing typed-array globals. It never consults an external File or
  // filesystem.
  target.File = File;
  // A Module is our module definition, not a borrowed one. Install it with the
  // same authority as File and Uint8Array.
  installModule(target);
  installFunction(target);
  target.functions = functions;
  target.schedule = schedule;
  if (installProcessGlobal) result.process = installProcess(target, options.argv);

  if (options.streams !== false) {
    // The stream classes are the owned ones by definition; exposing them on
    // the target is what makes a module that reads `Readable` at global scope
    // keep working after the install.
    result.streams = { EventEmitter, Readable, Writable, Duplex, Transform, PassThrough };
    for (const [name, value] of Object.entries(result.streams)) target[name] = value;
  }

  if (options.worker !== false) {
    result.worker = { Worker, parentPort, threadsAvailable };
    target.Worker = Worker;
  }

  // The classes stay reachable under their own names even when a target only
  // asked for the process record.
  result.classes = { ArrayBuffer, DataView, File, Function, Map, Module, Set, Uint8Array };
  return result;
}
