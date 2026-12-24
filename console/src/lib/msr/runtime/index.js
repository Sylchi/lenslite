/**
 * Owned runtime primitives.
 *
 * `core.js` is the memory, collection and `File` substrate, `function.js` the
 * callable descriptor, `schedule.js` explicit time and ordering, `module.js` the
 * owned `Module` container, `process.js` the process record, `pipe.js` the stream
 * model, `worker.js` the thread/loopback worker and `require.js` the synchronous
 * module registry. {@link installRuntime} is the explicit opt-in that publishes
 * our globals; importing this barrel never mutates the environment.
 */

export {
  ArrayBuffer,
  DataView,
  File,
  Map,
  Set,
  Uint8Array,
  installCore,
  sameValueZero,
} from './core.js';

export {
  Function,
  FunctionError,
  defineFunction,
  defineFunctionAddress,
  defineFunctionBody,
  installFunction,
  invokeFunction,
} from './function.js';

export {
  ScheduleError,
  addTask,
  advanceSchedule,
  createSchedule,
  nextDeadline,
  removeTask,
  scheduleOnce,
  schedulePeriodic,
} from './schedule.js';

export { Module, installModule } from './module.js';

export {
  OwnedProcess,
  ProcessExit,
  installProcess,
} from './process.js';

export {
  Duplex,
  EventEmitter,
  PassThrough,
  Readable,
  Transform,
  Writable,
  finished,
  pipeline,
} from './pipe.js';

export {
  Worker,
  parentPort,
  threadsAvailable,
} from './worker.js';

export {
  ModuleNotFoundError,
  createRequire,
  hasFallback,
  hasModule,
  installRequire,
  moduleIds,
  registerFactory,
  registerModule,
  requireModule,
  setFallback,
  unregisterModule,
} from './require.js';

export { installRuntime } from './install.js';
