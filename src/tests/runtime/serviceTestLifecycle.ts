type RuntimeServiceModule = typeof import('../../runtime/service');

export function waitForRuntimeState(
  service: RuntimeServiceModule,
  predicate: () => boolean,
): Promise<void> {
  if (predicate()) return Promise.resolve();

  return new Promise(resolve => {
    const unsubscribe = service.subscribeBundleDropState(() => {
      if (!predicate()) return;
      unsubscribe();
      resolve();
    });
  });
}

export function waitForStartup(service: RuntimeServiceModule): Promise<void> {
  return waitForRuntimeState(service, () => !service.isUpdateFlowActive());
}
