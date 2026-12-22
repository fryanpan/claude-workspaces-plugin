/**
 * What `board-copy-browser-driver.ts` reads off one load of a board whose doc
 * is about 180 KB compressed, and the table a CI log carries. Every time is
 * milliseconds from navigation start.
 */
import { median } from './first-content-reading.ts';

/** What was done to the page's early copy of the board doc. */
export type CopyArm = 'copy sent' | 'copy refused' | 'copy stalled';

export interface BoardCopyLoad {
  /** The last task's row was on the page; null when it never was. */
  tasksMs: number | null;
  /** The board socket opened, and its first full sync arrived. */
  socketOpenMs: number | null;
  socketSyncMs: number | null;
  /** The bytes that first sync carried, uncompressed. */
  socketSyncBytes: number | null;
  /** The early copy's last byte; null when it never finished. */
  copyEndMs: number | null;
  /** The page's own load report, as the server kept it. */
  report: {
    msToBoot?: number;
    msToContent?: number;
    resourceCount?: number;
    transferBytes?: number;
    earlyCopy?: string;
  } | null;
}

export interface BoardCopyGroup {
  mbps: number;
  roundTripMs: number;
  cache: 'cold' | 'warm';
  arm: CopyArm;
  loads: BoardCopyLoad[];
}

export interface BoardCopyRun {
  /** The board doc's bytes, plain and as the page is sent them. */
  docBytes: number;
  docGzipBytes: number;
  groups: BoardCopyGroup[];
}

/** The socket opened before the early copy had arrived. */
export const socketFirst = (l: BoardCopyLoad): boolean =>
  l.socketOpenMs !== null && (l.copyEndMs === null || l.socketOpenMs < l.copyEndMs);

/** The socket carried the whole board doc and not only what had changed. */
export const sentWhole = (l: BoardCopyLoad, docBytes: number): boolean =>
  (l.socketSyncBytes ?? 0) > docBytes / 2;

const present = (values: Array<number | null | undefined>): number[] =>
  values.filter((v): v is number => typeof v === 'number');

const spread = (values: Array<number | null | undefined>): string => {
  const v = present(values);
  if (v.length === 0) return 'none';
  return `${Math.round(median(v))} (${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))})`;
};

export function boardCopyTable(run: BoardCopyRun): string {
  const rows = run.groups.map(({ mbps, roundTripMs, cache, arm, loads }) => {
    const reports = loads.map((l) => l.report);
    return (
      `| ${mbps} / ${roundTripMs} | ${cache} | ${arm} | ` +
      `${present(loads.map((l) => l.tasksMs)).length}/${loads.length} | ` +
      `${spread(loads.map((l) => l.tasksMs))} | ` +
      `${spread(reports.map((r) => (r?.msToContent ?? Number.NaN) - (r?.msToBoot ?? 0)))} | ` +
      `${loads.filter(socketFirst).length} | ` +
      `${loads.filter((l) => sentWhole(l, run.docBytes)).length} | ` +
      `${spread(loads.map((l) => l.copyEndMs))} | ${spread(loads.map((l) => l.socketOpenMs))} | ` +
      `${spread(reports.map((r) => r?.resourceCount))} | ` +
      `${spread(reports.map((r) => (r?.transferBytes ?? Number.NaN) / 1000))} | ` +
      `${[...new Set(reports.map((r) => r?.earlyCopy ?? 'unsaid'))].join(' ')} |`
    );
  });
  return [
    `Board doc: ${run.docBytes} bytes, ${run.docGzipBytes} compressed. Medians, with the range.`,
    '| Mbps / RTT ms | cache | early copy | shown | tasks ms | after boot ms | socket opened first | ' +
      'whole doc by socket | copy ended ms | socket opened ms | resources | KB received | report says |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}
