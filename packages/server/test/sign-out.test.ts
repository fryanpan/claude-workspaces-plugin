/** The sign-out answer on its own, for the cases a real server cannot hold at
 *  once: two proofs on one request, and a door with no list to return to. */
import { describe, expect, it } from 'bun:test';
import { type SignOutContext, handleSignOut } from '../src/routes/sign-out.ts';

const ORIGIN = 'https://workspaces.harborlight.test';

function setup(over: Partial<SignOutContext> = {}) {
  const ended: string[] = [];
  const ctx: SignOutContext = {
    emailSessionKey: () => 'test-key',
    sessionRevocations: { revoke: (id) => ended.push(id) },
    isSecureRequest: () => true,
    policyFor: () => ({ requestOrigin: ORIGIN }),
    sessionIdentityFor: () => null,
    emailCodeSignIn: false,
    signInAgainPath: async () => null,
    endSignInSession: async () => [],
    ...over,
  };
  return { ctx, ended };
}
const post = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/auth/logout`, {
    method: 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const nextOf = async (res: Response) => ((await res.json()) as { next: string | null }).next;

describe('handleSignOut', () => {
  it('ends the board’s own sign-in even when Access is what proved the person', async () => {
    const { ctx } = setup({
      endSignInSession: async () => ['__Host-cw-ba.session_token=; Path=/; Max-Age=0'],
    });
    const res = await handleSignOut(ctx, {
      req: post(),
      provenByAccess: () => true,
      hasList: true,
    });
    expect(res.headers.getSetCookie().join('\n')).toContain('__Host-cw-ba.session_token=;');
    expect(await nextOf(res)).toBe(
      `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${ORIGIN}/`)}`,
    );
  });

  it('asks the board’s own sign-in first, since its people also read as proven', async () => {
    const { ctx } = setup({ signInAgainPath: async () => '/auth/sign-in?next=%2F&again=1' });
    const res = await handleSignOut(ctx, {
      req: post(),
      provenByAccess: () => true,
      hasList: true,
    });
    expect(await nextOf(res)).toBe('/auth/sign-in?next=%2F');
  });

  it('returns to the same page on a door with no list of boards', async () => {
    const { ctx } = setup();
    const rq = { provenByAccess: () => true };
    const page = '/workspaces/w-1/home';
    const at = async (hasList: boolean) =>
      nextOf(await handleSignOut(ctx, { ...rq, req: post({ page }), hasList }));
    expect(await at(false)).toContain(encodeURIComponent(page));
    expect(await at(true)).not.toContain(encodeURIComponent(page));
  });

  it('says it failed when the session could not be ended', async () => {
    const { ctx } = setup({
      endSignInSession: async () => {
        throw new Error('database is locked');
      },
    });
    const res = await handleSignOut(ctx, {
      req: post(),
      provenByAccess: () => false,
      hasList: true,
    });
    expect(res.status).toBe(503);
  });
});
