/**
 * The daily wall report's ONE_ADDRESS_ORIGIN row: the Worker forwards nothing
 * at the one address while it is unset with several origins
 * (`access-per-project.test.ts`), so unset matters only where the one
 * address's board paths are bound to the Worker.
 */
import { expect, it } from 'bun:test';
import { oneAddressRows } from '../../../infra/project-machine/wall-drift.ts';

const failing = (rows: Array<{ check: string; answer: string; ok: boolean }>) =>
  rows.filter((r) => !r.ok).map((r) => `${r.check}: ${r.answer}`);

it('needs ONE_ADDRESS_ORIGIN once the router answers there for a second origin', () => {
  const v = {
    project_origins: { riverbend: 'riverbend-origin.harborlight.test' },
    board_origins: { 'mac.harborlight.test': ['w-1'] },
    one_address_origin: '',
    bind_board_paths: true,
  };
  expect(failing(oneAddressRows(v))).toEqual([
    'ONE_ADDRESS_ORIGIN: unset with 2 origin(s): the router answers 404 for every board at the one address',
  ]);
  expect(failing(oneAddressRows({ ...v, one_address_origin: 'mac.harborlight.test' }))).toEqual([]);
  expect(failing(oneAddressRows({ ...v, project_origins: {} }))).toEqual([]);
  // No route at the one address: the Worker never sees it, so it needs no owner.
  const unbound = { ...v, bind_board_paths: false };
  expect(oneAddressRows(unbound)).toEqual([
    {
      project: '(all)',
      check: 'ONE_ADDRESS_ORIGIN',
      answer: 'unset, and the router has no route at the one address',
      ok: true,
    },
  ]);
  expect(
    failing(oneAddressRows({ ...unbound, one_address_origin: 'bob.harborlight.test' })),
  ).toEqual(['ONE_ADDRESS_ORIGIN: set to an origin the tables do not list']);
});
