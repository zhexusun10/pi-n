// Temporary policies own only the methods they installed, never the instance
// or its prototype. Restore inherited methods by removing the shadow.
type Methods<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]?: T[K];
};

/** Restore an own data method only while this installation owns it.
 * Deleting an added shadow restores prototype lookup, including a later
 * update to the prototype. A throwing getter cannot prevent cleanup. */
export function restoreSlot(target: object, key: string, installed: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  return () => {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== installed) return;
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  };
}

export function overrideMethods<T extends object>(target: T, replacements: Methods<NoInfer<T>>) {
  const saved = Object.entries(replacements).map(([key, value]) => {
    if (typeof value !== 'function' || typeof Reflect.get(target, key) !== 'function') {
      throw new Error('Unsupported host method: ' + key);
    }
    return restoreSlot(target, key, value);
  });
  function restore() {
    for (const release of saved.splice(0).reverse()) release();
  }
  try { Object.assign(target, replacements); }
  catch (error) { restore(); throw error; }
  return restore;
}
