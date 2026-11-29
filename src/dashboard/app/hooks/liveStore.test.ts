import { describe, expect, test } from "bun:test";
import { createLiveStore, liveTail, type LiveStore } from "./liveStore.ts";

/** Longer than one notification frame (rAF, or the 16 ms fallback without a DOM). */
const nextFrame = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 40));

const counter = (store: LiveStore, path: string): { count: () => number } => {
  let calls = 0;
  store.subscribe(path, () => {
    calls += 1;
  });
  return { count: () => calls };
};

describe("createLiveStore", () => {
  test("a chunk for path A never notifies path B", async () => {
    const store = createLiveStore();
    const a = counter(store, "a.md");
    const b = counter(store, "b.md");
    store.apply({ path: "a.md", offset: 0, text: "hello", reset: false });
    await nextFrame();
    expect(a.count()).toBe(1);
    expect(b.count()).toBe(0);
    expect(store.version("b.md")).toBe(0);
  });

  test("200 chunks applied in one frame give one notification", async () => {
    const store = createLiveStore();
    const a = counter(store, "a.md");
    for (let index = 0; index < 200; index += 1) {
      store.apply({ path: "a.md", offset: index, text: "x", reset: false });
    }
    expect(a.count()).toBe(0);
    await nextFrame();
    expect(a.count()).toBe(1);
    expect(store.get("a.md")).toBe("x".repeat(200));
    expect(store.version("a.md")).toBe(200);
  });

  test("a reset replaces the text", () => {
    const store = createLiveStore();
    store.apply({ path: "a.md", offset: 0, text: "old ", reset: false });
    store.apply({ path: "a.md", offset: 4, text: "text", reset: false });
    store.apply({ path: "a.md", offset: 8, text: "new", reset: true });
    expect(store.get("a.md")).toBe("new");
  });

  test("a chunk at offset 0 replaces the text", () => {
    const store = createLiveStore();
    store.apply({ path: "a.md", offset: 0, text: "first stream", reset: false });
    store.apply({ path: "a.md", offset: 0, text: "again", reset: false });
    expect(store.get("a.md")).toBe("again");
  });

  test("drop removes the text and notifies", async () => {
    const store = createLiveStore();
    store.apply({ path: "a.md", offset: 0, text: "done", reset: false });
    const a = counter(store, "a.md");
    const before = store.version("a.md");
    store.drop("a.md");
    expect(store.get("a.md")).toBeUndefined();
    expect(store.version("a.md")).toBeGreaterThan(before);
    await nextFrame();
    expect(a.count()).toBe(1);
  });

  test("an unsubscribed listener hears nothing", async () => {
    const store = createLiveStore();
    let calls = 0;
    const unsubscribe = store.subscribe("a.md", () => {
      calls += 1;
    });
    store.apply({ path: "a.md", offset: 0, text: "x", reset: false });
    unsubscribe();
    await nextFrame();
    expect(calls).toBe(0);
  });

  test("a feed of 10 paths x 100 chunks never changes the store object", async () => {
    const store = createLiveStore();
    const held = store;
    const counters = Array.from({ length: 10 }, (_, index) => counter(store, `p${index}.md`));
    for (let chunk = 0; chunk < 100; chunk += 1) {
      for (let path = 0; path < 10; path += 1) {
        store.apply({ path: `p${path}.md`, offset: chunk, text: "y", reset: false });
      }
      if (chunk % 25 === 24) {
        await nextFrame();
      }
    }
    await nextFrame();
    expect(store).toBe(held);
    for (const [index, each] of counters.entries()) {
      expect(each.count()).toBe(4);
      expect(store.get(`p${index}.md`)).toBe("y".repeat(100));
    }
  });
});

describe("liveTail", () => {
  test("keeps the last 3 lines", () => {
    expect(liveTail("one\ntwo\nthree\nfour\n")).toBe("two\nthree\nfour");
    expect(liveTail("only")).toBe("only");
    expect(liveTail("")).toBe("");
  });

  test("keeps at most 400 characters", () => {
    expect(liveTail(`a\n${"z".repeat(1000)}`)).toBe("z".repeat(400));
  });
});
