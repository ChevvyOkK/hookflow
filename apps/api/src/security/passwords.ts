import argon2, { type HashOptions } from 'argon2';

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
  /** Burns the same CPU as a real check; used when the account does not exist, so timing does not reveal it. */
  verifyDummy(password: string): Promise<void>;
}

/** argon2id with the library defaults (64 MiB, 3 passes); `options` lets tests lower the cost. */
export function createPasswordHasher(options: HashOptions = {}): PasswordHasher {
  const opts: HashOptions & { raw?: false } = { ...options, type: argon2.argon2id };
  let dummy: Promise<string> | undefined;
  return {
    hash: (password) => argon2.hash(password, opts),
    async verify(hash, password) {
      try {
        return await argon2.verify(hash, password);
      } catch {
        return false;
      }
    },
    async verifyDummy(password) {
      dummy ??= argon2.hash('hookflow-dummy-password', opts);
      await argon2.verify(await dummy, password).catch(() => false);
    },
  };
}
