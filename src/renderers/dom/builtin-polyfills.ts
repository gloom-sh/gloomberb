// Built-ins the pages call that some engines they run on lack: browsers, and the web view of macOS 14.0 to 14.3 (Safari 17.0 to 17.3).
// Built onto the top of each page's bundle (builtinPolyfillScript in build-assets.ts, which lists them), so it needs no exports. A native version is left alone.

type Indexed = { length: number; [index: number]: unknown };
type Predicate = (value: unknown, index: number, list?: Indexed) => unknown;

// defineProperty, not assignment: natives are not enumerable, and `for...in` over an array must not see these.
function define(target: object, name: string, value: (this: any, ...args: any[]) => unknown): void {
  if (typeof (target as Record<string, unknown>)[name] === "function") return;
  Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

function requirePredicate(predicate: unknown): asserts predicate is Predicate {
  if (typeof predicate !== "function") throw new TypeError(`${String(predicate)} is not a function`);
}

function installShared(target: object, copy: (list: Indexed) => any): void {
  define(target, "toSorted", function (compare) {
    return copy(this).sort(compare);
  });
  define(target, "toReversed", function () {
    return copy(this).reverse();
  });
  define(target, "with", function (index, value) {
    const length = this.length;
    const integer = Math.trunc(Number(index)) || 0;
    const at = integer < 0 ? length + integer : integer;
    if (at < 0 || at >= length) throw new RangeError(`Invalid index: ${String(index)}`);
    const result = copy(this);
    result[at] = value;
    return result;
  });
  define(target, "findLast", function (predicate, thisArg) {
    requirePredicate(predicate);
    for (let index = this.length - 1; index >= 0; index--) {
      const value = this[index];
      if (predicate.call(thisArg, value, index, this)) return value;
    }
    return undefined;
  });
  define(target, "findLastIndex", function (predicate, thisArg) {
    requirePredicate(predicate);
    for (let index = this.length - 1; index >= 0; index--) {
      if (predicate.call(thisArg, this[index], index, this)) return index;
    }
    return -1;
  });
}

// The array methods: Chrome before 110, Firefox before 115.
const copyArray = (list: Indexed) => Array.from(list);
installShared(Array.prototype, copyArray);
define(Array.prototype, "toSpliced", function (...args: Parameters<unknown[]["splice"]>) {
  const result = copyArray(this);
  result.splice(...args);
  return result;
});
// The typed arrays share one prototype, and `slice` keeps the element type.
installShared(Object.getPrototypeOf(Int8Array.prototype), (list) => (list as Uint8Array).slice());

// Chrome before 117, Firefox before 119, Safari before 17.4.
define(Map, "groupBy", function (items: Iterable<unknown>, keyOf: unknown) {
  requirePredicate(keyOf);
  const groups = new Map<unknown, unknown[]>();
  let index = 0;
  for (const item of items) {
    const key: unknown = keyOf(item, index++);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
});

// Chrome before 116, Firefox before 124, Safari before 17.4.
define(AbortSignal, "any", function (signals: Iterable<AbortSignal>) {
  const sources = [...signals];
  const controller = new AbortController();
  const follow = () => {
    const aborted = sources.find((signal) => signal.aborted);
    if (!aborted) return;
    for (const signal of sources) signal.removeEventListener("abort", follow);
    controller.abort(aborted.reason);
  };
  for (const signal of sources) signal.addEventListener("abort", follow);
  follow();
  return controller.signal;
});

// Chrome before 120, Firefox before 115, Safari before 17.
define(URL, "canParse", function (url: string, base?: string) {
  try {
    return !!new URL(url, base);
  } catch {
    return false;
  }
});

// Chrome before 119, Firefox before 121, Safari before 17.4.
define(Promise, "withResolvers", function () {
  let resolve: unknown;
  let reject: unknown;
  const promise = new this((onResolve: unknown, onReject: unknown) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
});
