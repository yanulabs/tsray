import fs from "node:fs";
import { workerData } from "node:worker_threads";
import {
  TsReactIndexer,
  type ProjectWorkerTask,
} from "./indexer.js";

interface WorkerData extends ProjectWorkerTask {
  signal: SharedArrayBuffer;
  signalIndex: number;
  outputPath: string;
  queue: SharedArrayBuffer;
}

const data = workerData as WorkerData;
const signals = new Int32Array(data.signal);
const signalOffset = data.signalIndex * 2;
let outputFd: number | null = null;
let wrotePrefix = false;

try {
  Atomics.store(signals, signalOffset, 1);
  Atomics.notify(signals, signalOffset);

  const indexer = TsReactIndexer.fromBootstrap(data.bootstrap);
  indexer.restrictToProjects(data.projects.map((project) => project.path));

  outputFd = fs.openSync(data.outputPath, "w");
  fs.writeSync(outputFd, '{"results":[');
  wrotePrefix = true;

  const queue = new Int32Array(data.queue);
  let first = true;
  while (true) {
    const projectIndex = Atomics.add(queue, 0, 1);
    const project = data.projects[projectIndex];
    if (!project) break;
    const result = indexer.buildProjectIndex(project.path, data.fullDiagnostics);
    const serialized = JSON.stringify(result);
    fs.writeSync(outputFd, first ? serialized : `,${serialized}`);
    first = false;
  }
  fs.writeSync(outputFd, "]}");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    if (outputFd !== null) {
      if (wrotePrefix) {
        fs.writeSync(outputFd, `],"error":${JSON.stringify(message)}}`);
      } else {
        fs.writeSync(outputFd, JSON.stringify({ error: message }));
      }
    } else {
      fs.writeFileSync(data.outputPath, JSON.stringify({ error: message }));
    }
  } catch {
    // The parent indexes any missing project sequentially on unreadable output.
  }
} finally {
  if (outputFd !== null) {
    try {
      fs.closeSync(outputFd);
    } catch {
      // Ignore close failures; the parent will fall back for missing projects.
    }
  }
  Atomics.store(signals, signalOffset, 2);
  Atomics.notify(signals, signalOffset);
}
