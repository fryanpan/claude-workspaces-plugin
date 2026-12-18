/**
 * The one-use token a board shows at `/userinfo`. What makes it one-use is its
 * row in D1. The signature only lets the service refuse a made-up token
 * before it asks the database, so a flood of them cannot hold up the one
 * database every board signs in through.
 */
import {
  type TokenFormat,
  mintToken,
  tokenClaims,
  tokenKey,
} from '../../../packages/server/src/auth/signed-token.ts';
import { randomValue } from './store.ts';

const FORMAT: TokenFormat<string> = {
  keyDomain: 'cw-signin-access-v1',
  tags: ['su1'],
  encode: (id) => `su1.${id}`,
  decode: (payload) => payload.slice('su1.'.length) || null,
  // Its row says when it ends.
  expiresAt: () => null,
};

export const newAccessToken = (masterKey: string): string =>
  mintToken(FORMAT, randomValue(), tokenKey(masterKey, FORMAT));

export const isAccessToken = (masterKey: string, token: string): boolean =>
  tokenClaims(FORMAT, token, tokenKey(masterKey, FORMAT)) !== null;
