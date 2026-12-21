// Share a successful module across mounts, but let a new boundary retry a rejected import.
export function retryableImport<T>(name: string, load: () => Promise<T>): () => Promise<T> {
  let attempt = 0;
  let pending: Promise<T> | undefined;
  return () => {
    if (pending) return pending;
    const url = retryModuleUrl(name, attempt);
    return pending = (url ? import(/* @vite-ignore */ url) as Promise<T> : load()).catch(error => {
      pending = undefined;
      attempt++;
      throw error;
    });
  };
}

// A rejected import stays in the browser's module map. Use the same build's
// Vite preload (never a URL from an exception) and change only its fragment.
export function retryModuleUrl(name: string, attempt: number): string | undefined {
  if (!attempt || typeof document === "undefined") return;
  const prefix = new URL(/* @vite-ignore */ ".", import.meta.url).href + name + "-";
  const links = document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"], link[rel="preload"][as="script"]');
  for (const link of links) {
    if (link.href.startsWith(prefix) && /^[\w-]+\.js$/.test(link.href.slice(prefix.length))) {
      return `${link.href}#retry-${attempt}`;
    }
  }
}
