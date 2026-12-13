import { beforeEach, expect, it, vi } from "vitest";
import { contentVersion, resetContentVersionForTests } from "../../workers/content-version";

beforeEach(() => resetContentVersionForTests());

it("reads the change stamp at most once a minute and retries straight away after a failed read", async () => {
  const read = vi.fn(async () => "1793165000000");
  expect(await contentVersion(0, read)).toBe("1793165000000");
  expect(await contentVersion(59_000, read)).toBe("1793165000000");
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce("1793165090000");
  expect(await contentVersion(61_000, read)).toBe("1793165090000");
  resetContentVersionForTests();
  const failing = vi.fn(async () => { throw new Error("offline"); });
  expect(await contentVersion(0, failing)).toBeNull();
  await Promise.resolve();
  expect(await contentVersion(1_000, read)).toBe("1793165000000");
});

it("never attaches another request to a pending stamp read", async () => {
  let abort!: (reason: Error) => void;
  const read = vi.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => { abort = reject; }))
    .mockResolvedValueOnce("1793165090000");
  const owner = contentVersion(0, read);
  const follower = contentVersion(100, read);
  expect(read).toHaveBeenCalledTimes(2);
  abort(new Error("originating request disconnected"));
  expect(await owner).toBeNull();
  expect(await follower).toBe("1793165090000");
  expect(await contentVersion(59_000, read)).toBe("1793165090000");
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not overwrite a newer resolved stamp with a slower earlier read", async () => {
  let release!: (stamp: string) => void;
  const read = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce("1793165090000");
  const slow = contentVersion(0, read);
  expect(await contentVersion(100, read)).toBe("1793165090000");
  release("1793165000000");
  expect(await slow).toBe("1793165000000");
  expect(await contentVersion(200, read)).toBe("1793165090000");
});
