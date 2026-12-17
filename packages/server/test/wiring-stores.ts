/**
 * Real stores on a throwaway data dir, for the unit tests of the modules
 * `createServer` composes: a doc store, a task store, the projection between
 * them and the SSE bus they publish on. No server, no port.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocStore } from '../src/doc-store.ts';
import { SseBus } from '../src/sse.ts';
import { TaskProjection } from '../src/task-projection.ts';
import { TaskStore } from '../src/tasks.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';

export interface WiringStores {
  dataDir: string;
  sse: SseBus;
  docStore: DocStore;
  taskStore: TaskStore;
  taskProjection: TaskProjection;
  close: () => void;
}

export function wiringStores(prefix: string): WiringStores {
  const dataDir = mkdtempSync(join(tmpdir(), `cw-${prefix}-`));
  const sse = new SseBus();
  const docStore = new DocStore({ dataDir, sse, webhooks: createWebhookDispatcher() });
  const taskStore = new TaskStore({ dataDir, debounceMs: 5 });
  const taskProjection = new TaskProjection({ docStore, tasks: taskStore });
  taskProjection.init();
  return {
    dataDir,
    sse,
    docStore,
    taskStore,
    taskProjection,
    close: () => {
      taskProjection.stop();
      taskStore.stop();
      docStore.stop();
      docStore.flush();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
