import { BundleDropError, isBundleDropError } from '../errors';

describe('errors', () => {
  it('creates a structured BundleDropError with context and cause', () => {
    const cause = new Error('root failure');
    const error = new BundleDropError({
      message: 'Apply failed',
      code: 'APPLY_FAILED',
      step: 'apply',
      context: { hash: 'hash-1' },
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('BundleDropError');
    expect(error.code).toBe('APPLY_FAILED');
    expect(error.step).toBe('apply');
    expect(error.context).toEqual({ hash: 'hash-1' });
    expect(error.cause).toBe(cause);
  });

  it('detects BundleDropError objects via the type guard', () => {
    const bundleDropError = new BundleDropError({
      message: 'Resolve failed',
      code: 'RESOLVE_FAILED',
      step: 'resolve',
    });

    expect(isBundleDropError(bundleDropError)).toBe(true);
    expect(isBundleDropError(new Error('plain error'))).toBe(false);
    expect(isBundleDropError(null)).toBe(false);
    expect(isBundleDropError({ name: 'BundleDropError' })).toBe(true);
  });
});
