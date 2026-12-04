import { describe, expect, it } from "vitest";
import { communityCacheKey, readDeviceCache, writeDeviceCache } from "./deviceCache";

function memoryStorage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
  };
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

describe("community device cache", () => {
  it("writes and reads a valid cache entry", () => {
    const storage = memoryStorage();
    const key = communityCacheKey("user-1", "communities");

    expect(writeDeviceCache(storage, key, ["one"], 1000)).toBe(true);
    expect(readDeviceCache(storage, key, isStringList, 2000)).toEqual(["one"]);
  });

  it("discards expired, malformed, and invalid data", () => {
    const storage = memoryStorage();
    const key = communityCacheKey("user-1", "communities");
    storage.setItem(key, JSON.stringify({ version: 1, cachedAt: 1, value: ["old"] }));
    expect(readDeviceCache(storage, key, isStringList, 8 * 24 * 60 * 60 * 1000)).toBeNull();
    expect(storage.getItem(key)).toBeNull();

    storage.setItem(key, JSON.stringify({ version: 1, cachedAt: 1000, value: 7 }));
    expect(readDeviceCache(storage, key, isStringList, 1000)).toBeNull();
    expect(storage.getItem(key)).toBeNull();

    storage.setItem(key, "{bad json");
    expect(readDeviceCache(storage, key, isStringList, 1000)).toBeNull();
    expect(storage.getItem(key)).toBeNull();
  });

  it("isolates cache entries between signed-in users", () => {
    expect(communityCacheKey("user-1", "communities")).not.toBe(communityCacheKey("user-2", "communities"));
  });
});
