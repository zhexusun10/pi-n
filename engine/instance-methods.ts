// Temporary policies own only the methods they installed, never the instance
// or its prototype. Restore inherited methods by removing the shadow.
type Methods<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]?: T[K];
};

export function overrideMethods<T extends object>(target: T, replacements: Methods<NoInfer<T>>) {
  const saved = Object.entries(replacements).map(([key, value]) => {
    if (typeof value !== 'function' || typeof Reflect.get(target, key) !== 'function') {
      throw new Error('Unsupported host method: ' + key);
    }
    return { key, value, original: Object.getOwnPropertyDescriptor(target, key) };
  });
  function restore() {
    for (const { key, value, original } of saved.splice(0)) {
      if (Reflect.get(target, key) !== value) continue; // A later owner took over.
      if (original) Object.defineProperty(target, key, original);
      else Reflect.deleteProperty(target, key);
    }
  }
  try { Object.assign(target, replacements); }
  catch (error) { restore(); throw error; }
  return restore;
}
