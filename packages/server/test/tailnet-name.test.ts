/**
 * This machine's tailnet name, read from what `tailscale status --json`
 * prints. No test run asks the installed program: every server of the suite
 * is on loopback (`CW_TEST_BIND_HOST`), which no tailnet name reaches.
 */
import { describe, expect, it } from 'bun:test';
import { tailnetHostname, tailscaleHost } from '../src/public-host.ts';

const status = (DNSName?: string): string => JSON.stringify({ Self: { DNSName } });

describe('tailscaleHost', () => {
  it('is the MagicDNS name without its closing dot', () => {
    expect(tailscaleHost([status('harborlight.tail.example.')])).toBe('harborlight.tail.example');
  });

  it('takes the first status that has a name, past one that is not JSON or has none', () => {
    const statuses = ['', 'not running', '{}', status(''), status('riverbend.tail.example.')];
    expect(tailscaleHost(statuses)).toBe('riverbend.tail.example');
  });

  it('is null when no installed binary names this machine', () => {
    expect(tailscaleHost([])).toBeNull();
    expect(tailscaleHost([status()])).toBeNull();
  });

  it('is not looked up in a test run', () => {
    expect(process.env.CW_TEST_BIND_HOST).toBeTruthy();
    expect(tailscaleHost()).toBeNull();
    expect(tailnetHostname()).toBeNull();
  });
});
