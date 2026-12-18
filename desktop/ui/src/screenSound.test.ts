import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
let channels: { cb: (m: unknown) => void }[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  Channel: class { constructor(public cb: (m: unknown) => void) { channels.push(this); } },
}));
vi.mock("./screenSoundWorklet.ts?worker&url", () => ({ default: "worklet.js" }));

const stopCalls = () => invoke.mock.calls.filter((c) => c[0] === "system_audio_stop").map((c) => (c[1] as { session: number }).session);
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => (resolve = r)); return { promise, resolve }; };

function fakeCtx() {
  const node = { connect() {}, disconnect() {}, port: { close() {}, postMessage() {} } };
  return {
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [{ stop: vi.fn() }] } }),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    node,
  };
}

beforeEach(() => {
  invoke.mockReset();
  channels = [];
  vi.stubGlobal("AudioWorkletNode", class { port = { close() {}, postMessage() {} }; connect() {} disconnect() {} });
});

describe("startScreenSound", () => {
  it("a stop that arrives while system_audio_start is in flight stops that session once start resolves", async () => {
    const { startScreenSound } = await import("./screenSound");
    const start = deferred<number>();
    invoke.mockImplementation((cmd: string) => (cmd === "system_audio_start" ? start.promise : Promise.resolve()));
    const ctx = fakeCtx();
    const onEnded = vi.fn();
    const p = startScreenSound(ctx as never, onEnded);
    const settled = p.then(() => "ok", (e) => e);
    await vi.waitFor(() => expect(channels.length).toBe(1));
    channels[0].cb("stopped"); // capture ended before the session id came back
    expect(stopCalls()).toEqual([]); // nothing to stop yet
    start.resolve(41);
    expect(await settled).toBe("failed");
    expect(stopCalls()).toEqual([41]);
    expect(ctx.close).toHaveBeenCalled();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it("a stale stop passes its own session id, never the newer one", async () => {
    const { startScreenSound } = await import("./screenSound");
    let next = 100;
    invoke.mockImplementation(async (cmd: string) => (cmd === "system_audio_start" ? ++next : undefined));
    const a = await startScreenSound(fakeCtx() as never, () => {});
    const b = await startScreenSound(fakeCtx() as never, () => {});
    a.stop();
    a.stop(); // twice is safe
    expect(stopCalls()).toEqual([101]);
    b.stop();
    expect(stopCalls()).toEqual([101, 102]);
  });
});
