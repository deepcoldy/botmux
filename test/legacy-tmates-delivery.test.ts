import { describe, expect, it, vi } from 'vitest';
import { deliverLegacyTMatesNoticeWithFallback } from '../src/core/legacy-tmates-delivery.js';

describe('legacy TMates delivery acknowledgement', () => {
  it('acknowledges a non-empty primary message id without using the fallback', async () => {
    const fallback = vi.fn(async () => 'om_fallback');
    const acknowledge = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => 'om_primary', fallback, acknowledge, onError: vi.fn(),
    })).resolves.toBe('delivered');
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('uses the owner fallback only when the primary posts nothing', async () => {
    const acknowledge = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => '', fallback: async () => 'om_owner', acknowledge, onError: vi.fn(),
    })).resolves.toBe('delivered');
    expect(acknowledge).toHaveBeenCalledOnce();
  });

  it('keeps pending when both channels return an empty message id', async () => {
    const acknowledge = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => '', fallback: async () => '', acknowledge, onError: vi.fn(),
    })).resolves.toBe('pending');
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('tries the fallback after a primary transport failure', async () => {
    const onError = vi.fn();
    const acknowledge = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => { throw new Error('primary unavailable'); },
      fallback: async () => 'om_owner',
      acknowledge,
      onError,
    })).resolves.toBe('delivered');
    expect(onError).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledOnce();
  });

  it('keeps pending after both channels fail without rethrowing', async () => {
    const onError = vi.fn();
    const acknowledge = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => { throw new Error('primary unavailable'); },
      fallback: async () => { throw new Error('owner unavailable'); },
      acknowledge,
      onError,
    })).resolves.toBe('pending');
    expect(onError).toHaveBeenCalledTimes(2);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('does not turn an acknowledgement write failure into a delivery failure', async () => {
    const onError = vi.fn();
    await expect(deliverLegacyTMatesNoticeWithFallback({
      primary: async () => 'om_primary',
      acknowledge: () => { throw new Error('store busy'); },
      onError,
    })).resolves.toBe('delivered');
    expect(onError).toHaveBeenCalledOnce();
  });
});
