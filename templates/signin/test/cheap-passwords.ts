import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

/**
 * Better Auth hashes with scrypt at its production cost, 32MB and about 80ms
 * a time, and answers an unknown address only after hashing too. A test that
 * signs in twenty times to reach a rate limit pays that twenty times and
 * learns nothing from it. This lowers the cost and nothing else: the same
 * scrypt, salt and comparison run. `password.test.ts` keeps the real cost.
 *
 * Returns the undo.
 */
export function cheapPasswords(): () => void {
  const real = crypto.scrypt;
  const cheap = ((password, salt, keylen, options, done) =>
    real(password, salt, keylen, { ...options, N: 16 }, done)) as typeof crypto.scrypt;
  crypto.scrypt = cheap;
  syncBuiltinESMExports();
  return () => {
    crypto.scrypt = real;
    syncBuiltinESMExports();
  };
}
