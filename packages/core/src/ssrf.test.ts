import { describe, expect, it } from 'vitest';
import {
  SsrfError,
  checkUrlSyntax,
  classifyIp,
  createSsrfGuard,
  isAddressAllowed,
  type IpClass,
  type Resolver,
} from './ssrf.js';

const prod = { allowInsecure: false };
const dev = { allowInsecure: true };

describe('classifyIp', () => {
  const table: Array<[string, IpClass]> = [
    // IPv4
    ['8.8.8.8', 'public'],
    ['93.184.216.34', 'public'],
    ['1.1.1.1', 'public'],
    ['172.15.255.255', 'public'], // just below 172.16/12
    ['172.32.0.1', 'public'], // just above 172.16/12
    ['100.63.255.255', 'public'], // just below CGNAT
    ['100.128.0.1', 'public'], // just above CGNAT
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.0.1', 'private'],
    ['192.168.255.255', 'private'],
    ['100.64.0.1', 'private'],
    ['100.127.255.255', 'private'],
    ['169.254.0.1', 'link-local'],
    ['169.254.169.254', 'metadata'], // AWS, GCP, Azure, DigitalOcean
    ['100.100.100.200', 'metadata'], // Alibaba
    ['192.0.0.192', 'metadata'], // Oracle
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'reserved'],
    ['192.0.2.1', 'reserved'],
    ['198.51.100.7', 'reserved'],
    ['203.0.113.9', 'reserved'],
    ['198.18.0.1', 'reserved'],
    // IPv6
    ['2606:4700:4700::1111', 'public'],
    ['2001:4860:4860::8888', 'public'],
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['febf::1', 'link-local'],
    ['fc00::1', 'private'],
    ['fd12:3456:789a::1', 'private'],
    ['fd00:ec2::254', 'metadata'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'reserved'],
    ['100::1', 'reserved'],
    ['4000::1', 'reserved'], // outside 2000::/3
    // Tunnels that carry an IPv4 destination are judged by that destination
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:10.1.2.3', 'private'],
    ['::ffff:169.254.169.254', 'metadata'],
    ['::ffff:8.8.8.8', 'public'],
    ['64:ff9b::7f00:1', 'loopback'], // NAT64 to 127.0.0.1
    ['64:ff9b::808:808', 'public'], // NAT64 to 8.8.8.8
    ['2002:7f00:1::1', 'loopback'], // 6to4 of 127.0.0.1
    ['2002:808:808::1', 'public'],
    // Not an address
    ['example.com', 'invalid'],
    ['999.1.1.1', 'invalid'],
    ['', 'invalid'],
    ['1.2.3', 'invalid'],
  ];
  it.each(table)('%s is %s', (ip, expected) => {
    expect(classifyIp(ip)).toBe(expected);
  });
});

describe('isAddressAllowed', () => {
  const table: Array<[string, boolean, boolean]> = [
    // address, allowed in production, allowed in development
    ['8.8.8.8', true, true],
    ['127.0.0.1', false, true],
    ['::1', false, true],
    ['10.0.0.5', false, true],
    ['fd12::1', false, true],
    ['::ffff:127.0.0.1', false, true],
    ['169.254.169.254', false, false], // metadata stays blocked in development
    ['169.254.1.1', false, false],
    ['fe80::1', false, false],
    ['0.0.0.0', false, false],
    ['224.0.0.1', false, false],
    ['240.0.0.1', false, false],
  ];
  it.each(table)('%s: production %s, development %s', (ip, inProd, inDev) => {
    expect(isAddressAllowed(ip, prod)).toBe(inProd);
    expect(isAddressAllowed(ip, dev)).toBe(inDev);
  });
});

describe('checkUrlSyntax', () => {
  const table: Array<
    [string, 'ok' | 'invalid-url' | 'scheme' | 'credentials' | 'blocked-address', 'ok' | string]
  > = [
    // url, production verdict, development verdict ('ok' or the same code as production)
    ['https://example.com/hook', 'ok', 'ok'],
    ['https://8.8.8.8/hook', 'ok', 'ok'],
    ['https://[2606:4700:4700::1111]/hook', 'ok', 'ok'],
    ['http://example.com/hook', 'scheme', 'ok'],
    ['http://127.0.0.1:3000/hook', 'scheme', 'ok'],
    ['https://127.0.0.1/hook', 'blocked-address', 'ok'],
    ['https://[::1]/hook', 'blocked-address', 'ok'],
    ['https://10.0.0.1/hook', 'blocked-address', 'ok'],
    ['https://192.168.1.1/hook', 'blocked-address', 'ok'],
    ['https://169.254.169.254/latest/meta-data', 'blocked-address', 'blocked-address'],
    ['https://[fd00:ec2::254]/latest', 'blocked-address', 'blocked-address'],
    ['https://[fe80::1]/x', 'blocked-address', 'blocked-address'],
    ['https://0.0.0.0/x', 'blocked-address', 'blocked-address'],
    // WHATWG normalizes these spellings of 127.0.0.1 and 169.254.169.254 before we look at them
    ['https://2130706433/x', 'blocked-address', 'ok'],
    ['https://0x7f.0.0.1/x', 'blocked-address', 'ok'],
    ['https://0177.0.0.1/x', 'blocked-address', 'ok'],
    ['https://127.1/x', 'blocked-address', 'ok'],
    ['https://2852039166/x', 'blocked-address', 'blocked-address'],
    ['https://[::ffff:127.0.0.1]/x', 'blocked-address', 'ok'],
    ['https://[::ffff:169.254.169.254]/x', 'blocked-address', 'blocked-address'],
    ['ftp://example.com/x', 'scheme', 'scheme'],
    ['file:///etc/passwd', 'scheme', 'scheme'],
    ['gopher://example.com/', 'scheme', 'scheme'],
    ['javascript:alert(1)', 'scheme', 'scheme'],
    ['https://user:pass@example.com/x', 'credentials', 'credentials'],
    ['https://user@example.com/x', 'credentials', 'credentials'],
    ['not a url', 'invalid-url', 'invalid-url'],
    ['', 'invalid-url', 'invalid-url'],
    ['//example.com/x', 'invalid-url', 'invalid-url'],
  ];
  const verdict = (raw: string, policy: { allowInsecure: boolean }): string => {
    try {
      checkUrlSyntax(raw, policy);
      return 'ok';
    } catch (err) {
      return err instanceof SsrfError ? err.code : 'unexpected';
    }
  };
  it.each(table)('%s', (raw, inProd, inDev) => {
    expect(verdict(raw, prod)).toBe(inProd);
    expect(verdict(raw, dev)).toBe(inDev);
  });
});

describe('createSsrfGuard (DNS)', () => {
  const answers =
    (map: Record<string, string[]>): Resolver =>
    async (host) => {
      const list = map[host];
      if (!list) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };

  const resolver = answers({
    'public.test': ['93.184.216.34'],
    'internal.test': ['10.0.0.8'],
    'loopback.test': ['127.0.0.1'],
    'metadata.test': ['169.254.169.254'],
    'mixed.test': ['93.184.216.34', '10.0.0.8'],
    'v6.test': ['2606:4700:4700::1111'],
    'empty.test': [],
  });

  const code = async (guard: ReturnType<typeof createSsrfGuard>, raw: string): Promise<string> => {
    try {
      await guard.validateUrl(raw);
      return 'ok';
    } catch (err) {
      return err instanceof SsrfError ? err.code : 'unexpected';
    }
  };

  const table: Array<[string, string, string]> = [
    // url, production verdict, development verdict
    ['https://public.test/hook', 'ok', 'ok'],
    ['https://v6.test/hook', 'ok', 'ok'],
    ['https://internal.test/hook', 'blocked-address', 'ok'],
    ['https://loopback.test/hook', 'blocked-address', 'ok'],
    ['https://metadata.test/hook', 'blocked-address', 'blocked-address'],
    ['https://mixed.test/hook', 'blocked-address', 'ok'], // one forbidden answer rejects the host in production
    ['https://nope.test/hook', 'dns-failure', 'dns-failure'],
    ['https://empty.test/hook', 'dns-failure', 'dns-failure'],
    ['http://public.test/hook', 'scheme', 'ok'],
    ['https://127.0.0.1/hook', 'blocked-address', 'ok'],
  ];
  it.each(table)('%s', async (raw, inProd, inDev) => {
    expect(await code(createSsrfGuard(prod, resolver), raw)).toBe(inProd);
    expect(await code(createSsrfGuard(dev, resolver), raw)).toBe(inDev);
  });

  const lookup = (guard: ReturnType<typeof createSsrfGuard>, host: string, all: boolean) =>
    new Promise<{ err: Error | null; result: unknown }>((resolve) => {
      guard.lookup(host, { all }, (err, address, family) =>
        resolve({ err, result: all ? address : [address, family] }),
      );
    });

  it('the socket lookup refuses a forbidden address at connect time (DNS rebinding)', async () => {
    // First answer is harmless (validation passes), the second one points inside: the connect must still be refused.
    let calls = 0;
    const rebinding: Resolver = async () =>
      ++calls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    const guard = createSsrfGuard(prod, rebinding);

    await expect(guard.validateUrl('https://rebind.test/')).resolves.toBeInstanceOf(URL);
    const { err } = await lookup(guard, 'rebind.test', false);
    expect(err).toBeInstanceOf(SsrfError);
    expect((err as SsrfError).code).toBe('blocked-address');
  });

  it('the socket lookup returns checked addresses in both call shapes', async () => {
    const guard = createSsrfGuard(prod, resolver);
    expect(await lookup(guard, 'public.test', true)).toEqual({
      err: null,
      result: [{ address: '93.184.216.34', family: 4 }],
    });
    expect(await lookup(guard, 'public.test', false)).toEqual({
      err: null,
      result: ['93.184.216.34', 4],
    });
    expect((await lookup(guard, 'mixed.test', true)).err).toBeInstanceOf(SsrfError);
  });
});
