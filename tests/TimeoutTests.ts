// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { readFileSync } from "fs";
import { join } from "path";
import { runInNewContext } from "vm";

import type { Timeout as TimeoutClass } from "../src/common/Timeout";
import { ControlledWorker, installControlledWorker, TimerProvider, TimerRequest } from "./TimeoutTestUtils";

interface WorkerResponse {
    method?: string;
    params?: { timerId: number };
    error?: unknown;
    id?: number | null;
    version?: number;
}

interface ClockTask {
    at: number;
    callback: (...args: unknown[]) => void;
    args: unknown[];
}

let Timeout: typeof TimeoutClass;
let restoreWorker: () => void;
const scriptUrl: string = "https://speech.test/SDK/Timer.js?version=A";

const externalTimers = (url: string = scriptUrl): TimerProvider =>
    Timeout.forScriptUrl(url);

const defaultTimers = (): TimerProvider => ({
    setTimeout: Timeout.setTimeout,
    clearTimeout: Timeout.clearTimeout,
});

beforeEach((): void => {
    jest.resetModules();
    restoreWorker = installControlledWorker();
    Timeout = jest.requireActual<typeof import("../src/common/Timeout")>("../src/common/Timeout").Timeout;
});

afterEach((): void => {
    jest.clearAllTimers();
    jest.useRealTimers();
    restoreWorker();
});

test("default two-argument timers share a worker and deliver each callback once", (): void => {
    const delivered: string[] = [];
    const first: number = Timeout.setTimeout((): number => delivered.push("first"), 10);
    const second: number = Timeout.setTimeout((): number => delivered.push("second"), 20);
    expect(ControlledWorker.instances).toHaveLength(1);
    const worker: ControlledWorker = ControlledWorker.instances[0];
    expect(String(worker.scriptUrl)).toMatch(/^data:text\/javascript;base64,/);
    worker.call(second);
    worker.call(first);
    expect(delivered).toEqual(["second", "first"]);
});

test("external selection is lazy and preserves the case-sensitive URL", (): void => {
    const timers: TimerProvider = externalTimers();
    expect(ControlledWorker.instances).toHaveLength(0);
    const callback = jest.fn<void, []>();
    const timerId: number = timers.setTimeout(callback, 10);
    const worker: ControlledWorker = ControlledWorker.instances[0];
    expect(worker.scriptUrl).toEqual(scriptUrl);
    worker.ready();
    worker.call(timerId);
    expect(callback).toHaveBeenCalledTimes(1);
});

test("matching external URLs share a worker without crossing callback ownership", (): void => {
    const first: TimerProvider = externalTimers();
    const second: TimerProvider = externalTimers();
    const delivered: string[] = [];
    const firstId: number = first.setTimeout((): number => delivered.push("first"), 10);
    const secondId: number = second.setTimeout((): number => delivered.push("second"), 20);
    expect(ControlledWorker.instances).toHaveLength(1);
    const worker: ControlledWorker = ControlledWorker.instances[0];
    worker.ready();
    worker.call(secondId);
    expect(delivered).toEqual(["second"]);
    worker.call(firstId);
    expect(delivered).toEqual(["second", "first"]);
});

test("different external URLs and the embedded worker remain isolated", (): void => {
    const first: TimerProvider = externalTimers();
    const second: TimerProvider = externalTimers("https://speech.test/SDK/Other.js");
    const failed = jest.fn<void, [Error]>();
    const delivered: string[] = [];
    first.setTimeout((): number => delivered.push("failed"), 10, failed);
    const secondId: number = second.setTimeout((): number => delivered.push("other"), 10);
    const defaultId: number = Timeout.setTimeout((): number => delivered.push("embedded"), 10);
    expect(ControlledWorker.instances).toHaveLength(3);
    ControlledWorker.instances[0].error("external load failed");
    ControlledWorker.instances[1].ready();
    ControlledWorker.instances[1].call(secondId);
    ControlledWorker.instances[2].call(defaultId);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual(["other", "embedded"]);
    expect(ControlledWorker.instances[1].terminated).toBe(false);
    expect(ControlledWorker.instances[2].terminated).toBe(false);
});

test("relative external URLs are captured before the document base changes", (): void => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    let base: HTMLBaseElement;
    if (typeof document !== "undefined") {
        base = document.createElement("base");
        base.href = "https://speech.test/first/";
        document.head.appendChild(base);
    } else {
        Object.defineProperty(globalThis, "document", {
            configurable: true, value: { baseURI: "https://speech.test/first/" },
        });
    }
    try {
        const timers: TimerProvider = externalTimers("./Timer.js?version=A");
        if (base) {
            base.href = "https://speech.test/second/";
        } else {
            Object.defineProperty(globalThis, "document", {
                configurable: true, value: { baseURI: "https://speech.test/second/" },
            });
        }
        timers.setTimeout((): void => undefined, 10);
        expect(ControlledWorker.instances[0].scriptUrl).toEqual("https://speech.test/first/Timer.js?version=A");
        ControlledWorker.instances[0].ready();
    } finally {
        if (base) {
            base.remove();
        } else if (original) {
            Object.defineProperty(globalThis, "document", original);
        } else {
            delete globalThis.document;
        }
    }
});

test("external timers do not depend on Blob or btoa", (): void => {
    const blob = Object.getOwnPropertyDescriptor(globalThis, "Blob");
    const btoa = Object.getOwnPropertyDescriptor(globalThis, "btoa");
    Object.defineProperty(globalThis, "Blob", { configurable: true, value: undefined });
    Object.defineProperty(globalThis, "btoa", { configurable: true, value: undefined });
    try {
        const timers: TimerProvider = externalTimers();
        const callback = jest.fn<void, []>();
        const timerId: number = timers.setTimeout(callback, 10);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        worker.ready();
        worker.call(timerId);
        expect(callback).toHaveBeenCalledTimes(1);
    } finally {
        if (blob) {
            Object.defineProperty(globalThis, "Blob", blob);
        } else {
            delete globalThis.Blob;
        }
        if (btoa) {
            Object.defineProperty(globalThis, "btoa", btoa);
        } else {
            delete globalThis.btoa;
        }
    }
});

test("empty external URL retains the embedded worker", (): void => {
    const callback = jest.fn<void, []>();
    const timerId: number = externalTimers("").setTimeout(callback, 10);
    const worker: ControlledWorker = ControlledWorker.instances[0];
    expect(String(worker.scriptUrl)).toMatch(/^data:text\/javascript;base64,/);
    worker.call(timerId);
    expect(callback).toHaveBeenCalledTimes(1);
});

test("a synchronous construction failure does not poison the URL cache", (): void => {
    const timers: TimerProvider = externalTimers();
    Object.defineProperty(globalThis, "Worker", {
        configurable: true,
        value: jest.fn((): never => {
            throw new Error("Worker construction blocked");
        }),
    });
    expect((): number => timers.setTimeout((): void => undefined, 10)).toThrow("Worker construction blocked");
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: ControlledWorker });
    const callback = jest.fn<void, []>();
    const timerId: number = timers.setTimeout(callback, 10);
    ControlledWorker.instances[0].ready();
    ControlledWorker.instances[0].call(timerId);
    expect(callback).toHaveBeenCalledTimes(1);
});

describe.each(["embedded", "external"] as const)("%s worker failure and cancellation", (mode: "embedded" | "external"): void => {
    const timersForMode = (): TimerProvider => mode === "external" ? externalTimers() : defaultTimers();
    const ready = (worker: ControlledWorker): void => {
        if (mode === "external") {
            worker.ready();
        }
    };

    test("worker errors reject live waits once and exclude cleared timers", (): void => {
        const timers: TimerProvider = timersForMode();
        const first = jest.fn<void, [Error]>();
        const second = jest.fn<void, [Error]>();
        const cleared = jest.fn<void, [Error]>();
        const callback = jest.fn<void, []>();
        timers.setTimeout(callback, 10, first);
        timers.setTimeout(callback, 20, second);
        const clearedId: number = timers.setTimeout(callback, 30, cleared);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        ready(worker);
        timers.clearTimeout(clearedId);
        worker.error("worker script failed");
        worker.error("duplicate failure");
        expect(first).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledTimes(1);
        expect(first.mock.calls[0][0].message).toContain("worker script failed");
        expect(cleared).not.toHaveBeenCalled();
        expect(callback).not.toHaveBeenCalled();
        expect(worker.terminated).toBe(true);
    });

    test("message decoding errors and malformed messages do not strand waits", (): void => {
        const timers: TimerProvider = timersForMode();
        const failed = jest.fn<void, [Error]>();
        timers.setTimeout((): void => undefined, 10, failed);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        ready(worker);
        expect((): void => worker.error("cannot decode message", "messageerror")).not.toThrow();
        expect(failed).toHaveBeenCalledTimes(1);

        const nextFailure = jest.fn<void, [Error]>();
        timers.setTimeout((): void => undefined, 10, nextFailure);
        const next: ControlledWorker = ControlledWorker.instances[1];
        ready(next);
        expect((): void => next.message(null)).not.toThrow();
        expect(nextFailure).toHaveBeenCalledTimes(1);
    });

    test("clearing twice suppresses a racing notification without harming another timer", (): void => {
        const timers: TimerProvider = timersForMode();
        const canceled = jest.fn<void, []>();
        const delivered = jest.fn<void, []>();
        const canceledId: number = timers.setTimeout(canceled, 10);
        const deliveredId: number = timers.setTimeout(delivered, 20);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        ready(worker);
        timers.clearTimeout(canceledId);
        timers.clearTimeout(canceledId);
        expect(worker.messages.filter((message: TimerRequest): boolean => message.method === "clear")).toHaveLength(1);
        worker.call(canceledId);
        worker.acknowledgeClear(canceledId);
        worker.call(deliveredId);
        expect(canceled).not.toHaveBeenCalled();
        expect(delivered).toHaveBeenCalledTimes(1);
    });

    test("an old failed worker cannot evict its replacement", (): void => {
        const timers: TimerProvider = timersForMode();
        const failed = jest.fn<void, [Error]>();
        timers.setTimeout((): void => undefined, 10, failed);
        const old: ControlledWorker = ControlledWorker.instances[0];
        ready(old);
        old.error("first failure");
        const callback = jest.fn<void, []>();
        const nextId: number = timers.setTimeout(callback, 10);
        const next: ControlledWorker = ControlledWorker.instances[1];
        ready(next);
        old.error("late failure");
        const anotherId: number = timers.setTimeout(callback, 20);
        expect(ControlledWorker.instances).toHaveLength(2);
        next.call(nextId);
        next.call(anotherId);
        expect(callback).toHaveBeenCalledTimes(2);
        expect(next.terminated).toBe(false);
    });

    test("an invalid timer notification rejects waits instead of throwing from the event handler", (): void => {
        const timers: TimerProvider = timersForMode();
        const failed = jest.fn<void, [Error]>();
        const callback = jest.fn<void, []>();
        timers.setTimeout(callback, 10, failed);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        ready(worker);
        expect((): void => worker.call(999999)).not.toThrow();
        expect(callback).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledTimes(1);
        expect(worker.terminated).toBe(true);
    });

    test("worker-reported protocol errors reject pending waits", (): void => {
        const timers: TimerProvider = timersForMode();
        const failed = jest.fn<void, [Error]>();
        timers.setTimeout((): void => undefined, 10, failed);
        const worker: ControlledWorker = ControlledWorker.instances[0];
        ready(worker);
        expect((): void => worker.message({ error: { message: "protocol failed" }, id: null, result: null })).not.toThrow();
        expect(failed).toHaveBeenCalledTimes(1);
        expect(failed.mock.calls[0][0].message).toContain("protocol failed");
    });

    test("a failed post rejects the wait and leaves the provider retryable", (): void => {
        const timers: TimerProvider = timersForMode();
        const failed = jest.fn<void, [Error]>();
        ControlledWorker.onPost = (): never => {
            throw new Error("post failed");
        };
        expect((): number => timers.setTimeout((): void => undefined, 10, failed)).toThrow("post failed");
        expect(failed).toHaveBeenCalledTimes(1);
        ControlledWorker.onPost = undefined;
        const callback = jest.fn<void, []>();
        const timerId: number = timers.setTimeout(callback, 10);
        const next: ControlledWorker = ControlledWorker.instances[1];
        ready(next);
        next.call(timerId);
        expect(callback).toHaveBeenCalledTimes(1);
    });
});

test("external readiness timeout rejects waits and permits a fresh attempt", (): void => {
    jest.useFakeTimers();
    const timers: TimerProvider = externalTimers();
    const failed = jest.fn<void, [Error]>();
    timers.setTimeout((): void => undefined, 20, failed);
    jest.advanceTimersByTime(9999);
    expect(failed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(ControlledWorker.instances[0].terminated).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    const callback = jest.fn<void, []>();
    const timerId: number = timers.setTimeout(callback, 20);
    ControlledWorker.instances[1].ready();
    ControlledWorker.instances[1].call(timerId);
    expect(callback).toHaveBeenCalledTimes(1);
});

test("readiness cancels the startup deadline without imposing a timer deadline", (): void => {
    jest.useFakeTimers();
    const failed = jest.fn<void, [Error]>();
    const callback = jest.fn<void, []>();
    const timerId: number = externalTimers().setTimeout(callback, 30000, failed);
    const worker: ControlledWorker = ControlledWorker.instances[0];
    worker.ready();
    jest.advanceTimersByTime(40000);
    expect(failed).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(false);
    worker.call(timerId);
    expect(callback).toHaveBeenCalledTimes(1);
});

test("an incompatible external ready acknowledgement fails without fallback", (): void => {
    const failed = jest.fn<void, [Error]>();
    externalTimers().setTimeout((): void => undefined, 10, failed);
    ControlledWorker.instances[0].ready(2);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(ControlledWorker.instances).toHaveLength(1);
    expect(ControlledWorker.instances[0].terminated).toBe(true);
});

test("an external timer cannot succeed without a ready acknowledgement", (): void => {
    const failed = jest.fn<void, [Error]>();
    const callback = jest.fn<void, []>();
    const timerId: number = externalTimers().setTimeout(callback, 10, failed);
    ControlledWorker.instances[0].call(timerId);
    expect(callback).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
});

test("worker errors do not expose the configured script URL in failure details", (): void => {
    const failed = jest.fn<void, [Error]>();
    externalTimers().setTimeout((): void => undefined, 10, failed);
    ControlledWorker.instances[0].error(`Could not load ${scriptUrl}`);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0].message).toContain("Could not load");
    expect(failed.mock.calls[0][0].message).not.toContain(scriptUrl);
    expect(failed.mock.calls[0][0].message).not.toContain("version=A");
});

class WorkerClock {
    public now: number = 0;
    private nextId: number = 0;
    private readonly tasks: Map<number, ClockTask> = new Map();

    public setTimeout: (callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => number =
        (callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]): number => {
        const id: number = ++this.nextId;
        this.tasks.set(id, { at: this.now + Math.max(1, delay), callback, args });
        return id;
    };

    public clearTimeout: (id: number) => void = (id: number): void => {
        this.tasks.delete(id);
    };

    public advance(milliseconds: number): void {
        const end: number = this.now + milliseconds;
        while (true) {
            const next = [...this.tasks].filter(([, task]: [number, ClockTask]): boolean => task.at <= end)
                .sort((a: [number, ClockTask], b: [number, ClockTask]): number => a[1].at - b[1].at)[0];
            if (!next) {
                break;
            }
            this.now = next[1].at;
            this.tasks.delete(next[0]);
            next[1].callback(...next[1].args);
        }
        this.now = end;
    }
}

describe.each(["embedded", "external"] as const)("%s real worker script", (mode: "embedded" | "external"): void => {
    let clock: WorkerClock;
    let messages: WorkerResponse[];
    let receive: (event: { data: unknown }) => void;
    let script: string;
    let context: Record<string, unknown>;

    beforeEach((): void => {
        if (mode === "embedded") {
            Timeout.load();
            script = Buffer.from(String(ControlledWorker.instances[0].scriptUrl).split(",")[1], "base64").toString("utf8");
        } else {
            script = readFileSync(join(__dirname, "../src/common/timeout-worker.js"), "utf8");
        }
        clock = new WorkerClock();
        messages = [];
        context = {
            performance: { now: (): number => clock.now },
            Date: { now: (): number => clock.now },
            setTimeout: clock.setTimeout,
            clearTimeout: clock.clearTimeout,
            addEventListener: (_name: string, callback: (event: { data: unknown }) => void): void => {
                receive = callback;
            },
            postMessage: (message: typeof messages[number]): number => messages.push(message),
        };
        context.self = context;
        runInNewContext(script, context);
    });

    test("compensates transit delay and fires only once after the adjusted deadline", (): void => {
        clock.now = 20;
        receive({ data: { id: null, method: "set", params: { timerId: 0.25, delay: 20, now: 10 } } });
        clock.advance(9);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(0);
        clock.advance(2);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toEqual([
            { id: null, method: "call", params: { timerId: 0.25 } },
        ]);
        clock.advance(100);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(1);
    });

    test("uses the requested delay when performance is unavailable", (): void => {
        delete context.performance;
        runInNewContext(script, context);
        clock.now = 20;
        receive({ data: { id: null, method: "set", params: { timerId: 0.5, delay: 20, now: 10 } } });
        clock.advance(20);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(0);
        clock.advance(1);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(1);
    });

    test("clear before delivery prevents a callback and acknowledges the request", (): void => {
        receive({ data: { id: null, method: "set", params: { timerId: 0.5, delay: 10, now: 0 } } });
        receive({ data: { id: 0.75, method: "clear", params: { timerId: 0.5 } } });
        clock.advance(20);
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(0);
        expect(messages.find((message: WorkerResponse): boolean => message.id === 0.75)).toEqual({ id: 0.75, error: null });
    });

    test("clear after delivery remains safe", (): void => {
        receive({ data: { id: null, method: "set", params: { timerId: 0.5, delay: 10, now: 0 } } });
        clock.advance(20);
        receive({ data: { id: 0.75, method: "clear", params: { timerId: 0.5 } } });
        expect(messages.find((message: WorkerResponse): boolean => message.id === 0.75)).toEqual({ id: 0.75, error: null });
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(1);
    });

    test("unsupported requests receive protocol errors", (): void => {
        receive({ data: { id: 0.75, method: "unsupported" } });
        const response: WorkerResponse = messages.find((message: WorkerResponse): boolean => message.id === 0.75);
        expect(typeof (response.error as { message: unknown }).message).toEqual("string");
        expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(0);
    });

    if (mode === "external") {
        test("acknowledges readiness after installing the message handler", (): void => {
            expect(messages).toContainEqual({ method: "ready", version: 1 });
            receive({ data: { id: null, method: "set", params: { timerId: 0.5, delay: 0, now: 0 } } });
            clock.advance(1);
            expect(messages.filter((message: WorkerResponse): boolean => message.method === "call")).toHaveLength(1);
        });
    }
});
