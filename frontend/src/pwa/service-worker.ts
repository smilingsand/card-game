export interface ServiceWorkerContainerBoundary {
  readonly controller?: unknown;
  register(
    scriptUrl: string,
    options: { readonly updateViaCache: "none" }
  ): Promise<ServiceWorkerRegistrationBoundary>;
  addEventListener?(type: "controllerchange", listener: () => void): void;
}

export interface ServiceWorkerRegistrationBoundary {
  readonly waiting?: { postMessage(message: { readonly type: "SKIP_WAITING" }): void };
  readonly installing?: {
    readonly state: string;
    addEventListener?(type: "statechange", listener: () => void): void;
  };
  addEventListener?(type: "updatefound", listener: () => void): void;
}

function browserServiceWorkerContainer(): ServiceWorkerContainerBoundary | undefined {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return undefined;
  return navigator.serviceWorker as unknown as ServiceWorkerContainerBoundary;
}

export async function registerPwaServiceWorker({
  serviceWorkerContainer = browserServiceWorkerContainer(),
  onUpdateAvailable,
  onControllerChange
}: {
  readonly serviceWorkerContainer?: ServiceWorkerContainerBoundary;
  readonly onUpdateAvailable: (applyUpdate: () => void) => void;
  readonly onControllerChange?: () => void;
}): Promise<void> {
  if (!serviceWorkerContainer) return;
  // 首次安装后的接管没有换版本，不必刷新；只有原来的 worker 被新版取代时才通知。
  // 要在注册之前监听，否则可能漏掉首次接管，把之后的更新误当成首次。
  let controlled = Boolean(serviceWorkerContainer.controller);
  serviceWorkerContainer.addEventListener?.("controllerchange", () => {
    if (controlled) onControllerChange?.();
    controlled = true;
  });
  const registration = await serviceWorkerContainer.register("/service-worker.js", {
    updateViaCache: "none"
  });
  const announceUpdate = () => {
    if (!serviceWorkerContainer.controller || !registration.waiting) return;
    onUpdateAvailable(() => registration.waiting?.postMessage({ type: "SKIP_WAITING" }));
  };
  registration.addEventListener?.("updatefound", () => {
    const installing = registration.installing;
    if (!installing) {
      announceUpdate();
      return;
    }
    installing.addEventListener?.("statechange", () => {
      if (installing.state === "installed") announceUpdate();
    });
  });
  announceUpdate();
}
